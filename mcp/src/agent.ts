/**
 * Session-key actions with local guardrails.
 *
 * Every action goes: guardrails (local caps, allowlists, on-chain session state mirrored locally) → calldata →
 * execution simulated from the EntryPoint → preview. Then, if confirmed (or confirmation is off): re-check,
 * build the op, reserve + persist a one-time leaf, sign with the session tree, submit (relayer or handleOps),
 * wait for the UserOperationEvent.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  parseEther,
  parseUnits,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { encodeExecute, encodeBatch, type Call } from "../../sdk/src/account.js";
import { entryPointAbi, quantumHubAbi } from "../../sdk/src/abi.js";
import { EXTERNAL } from "../../sdk/src/addresses.js";
import type { Config } from "./config.js";
import { readSecretFile } from "./config.js";
import type { DeploymentFile } from "./chain.js";
import { FileKeyStore } from "./state.js";
import { SessionKey, sessionTreeFromPhrase, readSession, isSessionTarget, type OnchainSession } from "./session.js";
import {
  buildSessionOp,
  simulateExecution,
  maxGasCost,
  makeSubmitter,
  waitForOp,
  type Submitter,
  type OpResult,
} from "./ops.js";
import { ROUTER, quoteSwap, swapCalldata, approveCalldata, assertHypePair, erc20Meta } from "./montra.js";

export type Action =
  | { kind: "send"; to: Address; amountHype: string }
  | { kind: "buy"; token: Address; amountHype: string; slippageBps?: number; minOut?: bigint }
  | { kind: "sell"; token: Address; amount: string; slippageBps?: number; minOut?: bigint; amountIn?: bigint };

export class GuardrailError extends Error {
  constructor(msg: string) {
    super(`refused by guardrail: ${msg}`);
  }
}

interface Prepared {
  action: Action;
  callData: Hex;
  callGas: bigint;
  preview: Record<string, unknown>;
}

/** Expiry margin: an op must have time to land before the session's validUntil. */
const EXPIRY_MARGIN_SEC = 30;

export class Agent {
  private pending = new Map<string, { action: Action; expires: number }>();
  private queue: Promise<unknown> = Promise.resolve();
  private submitter?: Submitter;

  private constructor(
    readonly cfg: Config,
    readonly client: PublicClient,
    readonly dep: DeploymentFile,
    readonly session?: SessionKey,
  ) {}

  static async init(cfg: Config, client: PublicClient, dep: DeploymentFile, log: (s: string) => void): Promise<Agent> {
    if (!cfg.sessionPhraseFile) {
      log("no sessionPhraseFile configured: read-only mode");
      return new Agent(cfg, client, dep);
    }
    if (!cfg.account) throw new Error("sessionPhraseFile is set but account is not");
    const phrase = readSecretFile(cfg.sessionPhraseFile, "session phrase");
    const cache = new FileKeyStore(join(cfg.stateDir, "tree-cache.json"));
    const t0 = Date.now();
    const tree = sessionTreeFromPhrase(phrase, cfg.sessionHeight, cache);
    const store = new FileKeyStore(join(cfg.stateDir, "leaves.json"));
    const s = new SessionKey(tree, cfg.account, client, store, cfg.stateDir);
    log(`session key ${s.root.slice(0, 18)}… for account ${cfg.account} ready in ${Date.now() - t0} ms`);
    return new Agent(cfg, client, dep, s);
  }

  get hasSession() {
    return !!this.session;
  }

  private need(): SessionKey {
    if (!this.session) throw new Error("no session key configured (read-only mode): set sessionPhraseFile and account");
    return this.session;
  }

  private getSubmitter(): Submitter {
    return (this.submitter ??= makeSubmitter(this.cfg, this.client));
  }

  /** Serializes all signing actions: one op at a time per session. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const r = this.queue.then(f, f);
    this.queue = r.catch(() => {});
    return r;
  }

  private localCap(): bigint | undefined {
    return this.cfg.limits.maxValuePerCallHype !== undefined ? parseEther(this.cfg.limits.maxValuePerCallHype) : undefined;
  }

  async status() {
    const s = this.need();
    const [ses, block, keysLeft, bal, tier] = await Promise.all([
      readSession(this.client, s.account, s.root),
      this.client.getBlock(),
      s.keysLeft(),
      this.client.getBalance({ address: s.account }),
      this.client.readContract({ address: this.dep.hub, abi: quantumHubAbi, functionName: "tierOf", args: [s.account] }),
    ]);
    const now = Number(block.timestamp);
    const remaining = ses.maxTotalValue > ses.spentValue ? ses.maxTotalValue - ses.spentValue : 0n;
    const local = this.localCap();
    const effCap = local !== undefined && local < ses.maxValuePerCall ? local : ses.maxValuePerCall;
    const checkTargets = [ROUTER, ...(this.cfg.limits.allowedTokens ?? []), ...(this.cfg.limits.allowedRecipients ?? [])];
    const targets: Record<string, boolean> = {};
    for (const t of checkTargets) targets[t] = await isSessionTarget(this.client, s.account, s.root, t);
    return {
      account: s.account,
      sessionRoot: s.root,
      registered: ses.pubSeed !== "0x0000000000000000000000000000000000000000000000000000000000000000",
      active: ses.active,
      validUntil: ses.validUntil,
      validUntilIso: ses.validUntil ? new Date(ses.validUntil * 1000).toISOString() : "never (0)",
      chainTime: now,
      expired: ses.validUntil !== 0 && now > ses.validUntil,
      secondsLeft: ses.validUntil ? Math.max(0, ses.validUntil - now) : null,
      onchain: {
        maxValuePerCallHype: formatEther(ses.maxValuePerCall),
        maxTotalValueHype: formatEther(ses.maxTotalValue),
        spentHype: formatEther(ses.spentValue),
        remainingHype: formatEther(remaining),
      },
      local: {
        maxValuePerCallHype: local !== undefined ? formatEther(local) : null,
        effectivePerCallCapHype: formatEther(effCap),
        allowedTokens: this.cfg.limits.allowedTokens ?? "any whitelisted on-chain",
        allowedRecipients: this.cfg.limits.allowedRecipients ?? "any whitelisted on-chain",
        slippageBps: { default: this.cfg.limits.defaultSlippageBps, max: this.cfg.limits.maxSlippageBps },
        confirm: this.cfg.limits.confirm,
      },
      whitelistedTargets: targets,
      oneTimeKeysLeft: keysLeft,
      accountBalanceHype: formatEther(bal),
      accountTier: Number(tier),
      submit: this.cfg.submit,
      note: "Gas is paid from the account's HYPE. The session's lifetime budget counts each op's maximum gas cost as well as its value; the per-call cap counts value only.",
    };
  }

  // ───────────────────────────── guardrails + preview ─────────────────────────────

  private async prepare(action: Action): Promise<Prepared> {
    const s = this.need();
    const L = this.cfg.limits;
    const code = await this.client.getCode({ address: s.account });
    if (!code || code === "0x") throw new GuardrailError("the account is not deployed");
    const [ses, block] = await Promise.all([readSession(this.client, s.account, s.root), this.client.getBlock()]);
    const now = Number(block.timestamp);
    this.checkSession(ses, now);

    const remaining = ses.maxTotalValue - ses.spentValue;
    const local = this.localCap();
    const cap = local !== undefined && local < ses.maxValuePerCall ? local : ses.maxValuePerCall;
    const deadline = BigInt(now + 600);
    const calls: (Call & { what: string })[] = [];
    const preview: Record<string, unknown> = { action: action.kind, account: s.account };
    let value = 0n;

    if (action.kind === "send") {
      const to = getAddress(action.to);
      if (to === s.account) throw new GuardrailError("cannot send to the account itself");
      if (L.allowedRecipients && !L.allowedRecipients.includes(to)) throw new GuardrailError(`recipient ${to} is not in allowedRecipients`);
      value = parseEther(action.amountHype);
      if (value <= 0n) throw new GuardrailError("amount must be > 0");
      calls.push({ target: to, value, data: "0x", what: `send ${formatEther(value)} HYPE to ${to}` });
      Object.assign(preview, { to, amountHype: formatEther(value) });
    } else {
      const token = getAddress(action.token);
      if (L.allowedTokens && !L.allowedTokens.includes(token)) throw new GuardrailError(`token ${token} is not in allowedTokens`);
      const slip = action.slippageBps ?? L.defaultSlippageBps;
      if (!(slip >= 0 && slip <= L.maxSlippageBps)) throw new GuardrailError(`slippage ${slip} bps exceeds the max ${L.maxSlippageBps} bps`);
      const apiInfo = await assertHypePair(this.client, token);
      const meta = await erc20Meta(this.client, token);
      Object.assign(preview, { token, symbol: meta.symbol, montraListed: !!apiInfo && !apiInfo.apiError, slippageBps: slip });

      if (action.kind === "buy") {
        value = parseEther(action.amountHype);
        if (value <= 0n) throw new GuardrailError("amount must be > 0");
        // Check the caps before quoting, so a refused call costs nothing.
        this.checkValue(value, cap, ses, remaining);
        let quote: bigint;
        try {
          quote = await quoteSwap(this.client, token, "buy", value);
        } catch (e) {
          throw new GuardrailError(`no quote for ${token} (no standard HYPE pool?): ${(e as Error).message.split("\n")[0]}`);
        }
        const minOut = action.minOut ?? (quote * BigInt(10_000 - slip)) / 10_000n;
        if (quote < minOut) throw new GuardrailError(`price moved: quote ${formatUnits(quote, meta.decimals)} < locked minOut ${formatUnits(minOut, meta.decimals)}`);
        action.minOut = minOut;
        calls.push({
          target: ROUTER,
          value,
          data: swapCalldata(token, "buy", value, minOut, s.account, deadline),
          what: `Montra swapExactIn: ${formatEther(value)} HYPE → ≥ ${formatUnits(minOut, meta.decimals)} ${meta.symbol}`,
        });
        Object.assign(preview, {
          amountInHype: formatEther(value),
          expectedOut: formatUnits(quote, meta.decimals),
          minOut: formatUnits(minOut, meta.decimals),
        });
      } else {
        const bal = await this.client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [s.account] });
        const amountIn = action.amountIn ?? (action.amount === "all" ? bal : parseUnits(action.amount, meta.decimals));
        if (amountIn <= 0n) throw new GuardrailError("amount must be > 0 (is the token balance empty?)");
        if (amountIn > bal) throw new GuardrailError(`amount ${formatUnits(amountIn, meta.decimals)} exceeds the balance ${formatUnits(bal, meta.decimals)}`);
        action.amountIn = amountIn;
        let quote: bigint;
        try {
          quote = await quoteSwap(this.client, token, "sell", amountIn, s.account);
        } catch (e) {
          throw new GuardrailError(`no quote for ${token}: ${(e as Error).message.split("\n")[0]}`);
        }
        const minOut = action.minOut ?? (quote * BigInt(10_000 - slip)) / 10_000n;
        if (quote < minOut) throw new GuardrailError(`price moved: quote ${formatEther(quote)} HYPE < locked minOut ${formatEther(minOut)} HYPE`);
        action.minOut = minOut;
        // Exact approval (no standing allowance left behind), then the swap; output goes to the account.
        calls.push({ target: token, value: 0n, data: approveCalldata(ROUTER, amountIn), what: `approve router for ${formatUnits(amountIn, meta.decimals)} ${meta.symbol}` });
        calls.push({
          target: ROUTER,
          value: 0n,
          data: swapCalldata(token, "sell", amountIn, minOut, s.account, deadline),
          what: `Montra swapExactIn: ${formatUnits(amountIn, meta.decimals)} ${meta.symbol} → ≥ ${formatEther(minOut)} HYPE`,
        });
        Object.assign(preview, {
          amountIn: formatUnits(amountIn, meta.decimals),
          expectedOutHype: formatEther(quote),
          minOutHype: formatEther(minOut),
        });
      }
    }

    this.checkValue(value, cap, ses, remaining);
    // Mirror the on-chain target whitelist so a refused op never burns a one-time key.
    for (const c of calls) {
      if (!(await isSessionTarget(this.client, s.account, s.root, c.target))) {
        throw new GuardrailError(
          `${c.target} is not a whitelisted target of this session (the owner must include it in addSession targets)`,
        );
      }
    }

    const callData = calls.length === 1 ? encodeExecute(calls[0].target, calls[0].value, calls[0].data) : encodeBatch(calls.map(({ what, ...c }) => c));
    const sim = await simulateExecution(this.client, s.account, callData);
    if (!sim.ok) throw new GuardrailError(`the call would revert: ${sim.error}`);

    const draft = await buildSessionOp(this.client, s.account, callData, sim.gas);
    const gasMax = maxGasCost(draft);
    // the account charges the op's maximum gas cost to the lifetime budget too: refuse here, before a key is spent
    if (value + gasMax > remaining) {
      throw new GuardrailError(`value ${formatEther(value)} + max gas ${formatEther(gasMax)} HYPE exceeds the remaining session budget ${formatEther(remaining)} HYPE`);
    }
    const [bal, deposit] = await Promise.all([
      this.client.getBalance({ address: s.account }),
      this.client.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [s.account] }) as Promise<bigint>,
    ]);
    if (bal + deposit < value + gasMax) {
      throw new GuardrailError(`account balance ${formatEther(bal)} HYPE cannot cover ${formatEther(value)} + max gas ${formatEther(gasMax)}`);
    }

    Object.assign(preview, {
      calls: calls.map((c) => ({ target: c.target, valueHype: formatEther(c.value), description: c.what })),
      sessionBudget: {
        perCallCapHype: formatEther(cap),
        remainingBeforeHype: formatEther(remaining),
        remainingAfterHype: formatEther(remaining - value),
        validUntil: ses.validUntil,
        secondsLeft: ses.validUntil ? ses.validUntil - now : null,
      },
      gas: { estimatedCallGas: sim.gas.toString(), maxCostHype: formatEther(gasMax), paidBy: "account balance; counted in the session's lifetime budget" },
      simulation: "ok",
    });
    return { action, callData, callGas: sim.gas, preview };
  }

  private checkSession(ses: OnchainSession, now: number) {
    if (!ses.active) throw new GuardrailError("this session is not active on-chain (never added, revoked, or the owner rotated keys / was recovered)");
    if (ses.validUntil === 0) return;
    if (now > ses.validUntil) throw new GuardrailError(`the session expired at ${new Date(ses.validUntil * 1000).toISOString()}`);
    if (now + EXPIRY_MARGIN_SEC > ses.validUntil) throw new GuardrailError(`the session expires in ${ses.validUntil - now}s, too soon to send`);
  }

  private checkValue(value: bigint, cap: bigint, ses: OnchainSession, remaining: bigint) {
    if (value > cap) {
      throw new GuardrailError(
        `value ${formatEther(value)} HYPE exceeds the per-call cap ${formatEther(cap)} HYPE (on-chain ${formatEther(ses.maxValuePerCall)})`,
      );
    }
    if (value > remaining) throw new GuardrailError(`value ${formatEther(value)} HYPE exceeds the remaining session budget ${formatEther(remaining)} HYPE`);
  }

  // ───────────────────────────── request / confirm / execute ─────────────────────────────

  /** dryRun → preview only. Otherwise preview + confirmation id (confirm "required") or immediate execution. */
  async request(action: Action, dryRun = false) {
    return this.serial(async () => {
      const p = await this.prepare(action);
      if (dryRun) return { mode: "dry-run", preview: p.preview };
      if (this.cfg.limits.confirm === "required") {
        const id = randomUUID();
        const expires = Date.now() + this.cfg.limits.confirmTtlSec * 1000;
        this.pending.set(id, { action: p.action, expires });
        return {
          mode: "preview",
          confirmationId: id,
          expiresAt: new Date(expires).toISOString(),
          preview: p.preview,
          next: "Call confirm_action with this confirmationId to sign and send exactly this (min output is locked).",
        };
      }
      return this.execute(p);
    });
  }

  async confirm(id: string) {
    return this.serial(async () => {
      const entry = this.pending.get(id);
      if (!entry) throw new Error("unknown or already used confirmationId");
      this.pending.delete(id); // single use
      if (Date.now() > entry.expires) throw new Error("confirmationId expired: request the action again");
      const p = await this.prepare(entry.action); // every guardrail is re-checked against fresh chain state
      return this.execute(p);
    });
  }

  private async execute(p: Prepared) {
    const s = this.need();
    const op = await buildSessionOp(this.client, s.account, p.callData, p.callGas);
    const signed = await s.sign(op); // reserves + persists the leaf first
    const sub = this.getSubmitter();
    let txHash: Hex;
    try {
      txHash = await sub.submit(signed.op);
    } catch (e) {
      return {
        mode: "executed",
        ok: false,
        error: (e as Error).message,
        leafBurned: signed.leaf,
        userOpHash: signed.userOpHash,
        preview: p.preview,
      };
    }
    const result: OpResult = await waitForOp(this.client, txHash, signed.userOpHash);
    const ses = await readSession(this.client, s.account, s.root);
    return {
      mode: "executed",
      ok: result.success,
      submittedVia: sub.mode,
      ...result,
      actualGasCostHype: formatEther(BigInt(result.actualGasCostWei)),
      leaf: signed.leaf,
      sessionRemainingHype: formatEther(ses.maxTotalValue - ses.spentValue),
      preview: p.preview,
    };
  }
}

export const jsonText = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);

