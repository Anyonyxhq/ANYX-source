/**
 * Quantum Account relayer (a minimal ERC-4337 bundler for one account type).
 *
 * The relayer's key is an ordinary EC key, and that is fine: it only PAYS GAS for `EntryPoint.handleOps` and is
 * repaid by the EntryPoint from the account's own deposit (or the paymaster). It cannot move, freeze or redirect any
 * user funds, because every operation is authorized by the account's post-quantum signature. If a quantum computer
 * takes the relayer key, the attacker gets the relayer's gas money and nothing else, and users can switch relayers
 * or self-bundle.
 *
 * Env: RELAYER_PRIVATE_KEY (required), RPC_URL, PORT (8788), DEPLOYMENT (path to contracts/deployments/<id>.json),
 *      TOKEN_DEPLOYMENT (path to <id>-token.json, enables the keeper), KEEPER_INTERVAL_SEC (default 300),
 *      ALLOWED_ORIGIN (default *), RATE_PER_MIN (default 30, per client), GLOBAL_RATE_PER_MIN (default 300, all
 *      clients together: protects the RPC quota the indexer shares), SHIELD_POOL (ShieldPool address, enables
 *      /v1/shield/quote and /v1/shield/tx), LIFEBOAT_DEPLOYMENT (path to <id>-lifeboat.json, enables the Lifeboat
 *      watcher: evacuates registered wallets on Q-Day, which the Lifeboat detects by itself), LIFEBOAT_INTERVAL_SEC (default 10).
 *
 * Every bundle is simulated first, but a simulation can pass and the bundle still revert on chain, at the relayer's
 * expense. The rules below close the ways a client could arrange that on purpose:
 *  - one operation per account at a time, until its bundle is mined (no replay of a pending op, no racing ops);
 *  - nonce key 0 only (no parallel nonce lanes that each pass simulation alone);
 *  - no paymaster but this deployment's (an unknown paymaster can validate differently on chain);
 *  - preVerificationGas must cover the bundle's own overhead (the EntryPoint does not measure it);
 *  - an account or client whose bundles revert is refused for a while.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  http,
  formatEther,
  decodeErrorResult,
  BaseError,
  ContractFunctionRevertedError,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysium, EXTERNAL } from "../../sdk/src/addresses.js";
import { entryPointAbi, quantumAccountFactoryAbi, quantumLifeboatAbi } from "../../sdk/src/abi.js";
import { deserializeOp, type UserOp } from "../../sdk/src/account.js";
import { runKeeper } from "../../sdk/src/keeper.js";
import { runLifeboatWatch } from "../../sdk/src/lifeboat.js";
import { makeShieldRelay, MAX_SHIELD_BODY, StaleRootError, BusyError } from "./shield.js";

const RPC = process.env.RPC_URL ?? "https://rpc.elysium.kinetiq.xyz";
const PORT = Number(process.env.PORT ?? 8788);
const ORIGIN = process.env.ALLOWED_ORIGIN ?? "*";
const RATE = Number(process.env.RATE_PER_MIN ?? 30);
const GLOBAL_RATE = Number(process.env.GLOBAL_RATE_PER_MIN ?? 300);
const depPath = process.env.DEPLOYMENT ?? "../contracts/deployments/99901.json";
if (!existsSync(depPath)) throw new Error(`deployment file not found: ${depPath}`);
const dep = JSON.parse(readFileSync(depPath, "utf8")) as { factory: Address; paymaster: Address; feeCollector: Address; chainId: number };
const key = process.env.RELAYER_PRIVATE_KEY as Hex | undefined;
if (!key) throw new Error("RELAYER_PRIVATE_KEY is required");

const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const client = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(key);
const wallet = createWalletClient({ chain, transport: http(RPC), account });

// ───────────────────────────── guards ─────────────────────────────

/** IPv6 clients get a whole /64 each, so rotating addresses inside one allocation gains nothing. */
function clientKey(ip: string): string {
  const v6 = ip.replace(/^::ffff:/, "");
  if (!v6.includes(":")) return v6;
  return v6.split(":").slice(0, 4).join(":") + "::/64";
}

const MAX_BUCKETS = 50_000;
const buckets = new Map<string, { tokens: number; at: number }>();
const globalBucket = { tokens: GLOBAL_RATE, at: Date.now() };
function take(b: { tokens: number; at: number }, rate: number, now: number): boolean {
  b.tokens = Math.min(rate, b.tokens + ((now - b.at) / 60_000) * rate);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}
function allow(ip: string): boolean {
  const now = Date.now();
  if (buckets.size >= MAX_BUCKETS) {
    // a full bucket holds no information: drop those (a minute idle refills any bucket)
    for (const [k, b] of buckets) if (now - b.at > 60_000) buckets.delete(k);
    if (buckets.size >= MAX_BUCKETS) return false;
  }
  const key = clientKey(ip);
  const b = buckets.get(key) ?? { tokens: RATE, at: now };
  buckets.set(key, b);
  return take(b, RATE, now) && take(globalBucket, GLOBAL_RATE, now);
}

/** Bundles that passed simulation and reverted on chain, per account and per client. Three in an hour: refused. */
const STRIKE_LIMIT = 3;
const STRIKE_WINDOW_MS = 60 * 60_000;
const strikes = new Map<string, number[]>();
function struck(k: string): boolean {
  const now = Date.now();
  const list = (strikes.get(k) ?? []).filter((t) => now - t < STRIKE_WINDOW_MS);
  if (list.length) strikes.set(k, list);
  else strikes.delete(k);
  return list.length >= STRIKE_LIMIT;
}
function strike(k: string) {
  strikes.set(k, [...(strikes.get(k) ?? []), Date.now()]);
}

/** Accounts with a bundle on its way, until it is mined (or the wait gives up). */
const busy = new Map<string, Promise<void>>();
const MINED_WAIT_MS = 180_000;

/**
 * One transaction at a time keeps the relayer's own nonce simple. A failed job must not stall the queue: each job
 * runs after the previous one settles, whether it succeeded or not.
 */
let tail: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = tail.then(job, job);
  tail = run.catch(() => undefined);
  return run;
}

const shieldPool = process.env.SHIELD_POOL as Address | undefined;
if (shieldPool && !/^0x[0-9a-fA-F]{40}$/.test(shieldPool)) throw new Error("SHIELD_POOL must be an address");
const shield = shieldPool ? makeShieldRelay({ pool: shieldPool, client: client as any, wallet: wallet as any, sendQueue: enqueue }) : undefined;

async function isOurAccount(op: UserOp): Promise<boolean> {
  if (op.initCode !== "0x") return op.initCode.slice(0, 42).toLowerCase() === dep.factory.toLowerCase();
  return (await client.readContract({
    address: dep.factory,
    abi: quantumAccountFactoryAbi,
    functionName: "isAccount",
    args: [op.sender],
  })) as boolean;
}

function reason(e: unknown): string {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (rev?.data) return `${rev.data.errorName}(${(rev.data.args ?? []).map(String).join(", ")})`;
    const raw = (e.walk((x: any) => typeof x?.data === "string") as any)?.data as Hex | undefined;
    if (raw) {
      try {
        const d = decodeErrorResult({ abi: entryPointAbi, data: raw });
        return `${d.errorName}(${(d.args ?? []).map(String).join(", ")})`;
      } catch {}
    }
    return isRevert(e) ? e.shortMessage : `RPC error: ${e.shortMessage}`;
  }
  return String(e);
}

const SIM_RETRY_MS = [1000, 3000];

/** True when the call itself reverted (final), as opposed to the RPC failing to answer (worth a retry). */
function isRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  if (e.walk((x) => x instanceof ContractFunctionRevertedError && !!(x as ContractFunctionRevertedError).data)) return true;
  return !!e.walk((x: any) => typeof x?.data === "string" && x.data.length > 2) || /execution reverted/i.test(e.message);
}

// ───────────────────────────── handlers ─────────────────────────────

/** Gas of the op's calldata inside handleOps (EIP-2028 pricing) plus a share of the transaction's base cost. */
function overheadGas(op: UserOp): bigint {
  const fields = [op.initCode, op.callData, op.paymasterAndData, op.signature];
  let g = 21_000n + 32n * 16n * 9n; // base cost and the fixed-size fields
  for (const f of fields) {
    for (let i = 2; i < f.length; i += 2) g += f.slice(i, i + 2) === "00" ? 4n : 16n;
  }
  return g + 10_000n; // ABI offsets and the EntryPoint's loop around one op
}

function checkShape(op: UserOp) {
  if (op.signature.length < 2 + 2 * (5 + 2144 + 32)) throw new Error("signature too short");
  if (op.nonce >> 64n !== 0n) throw new Error("only nonce key 0 is relayed");
  const pm = op.paymasterAndData;
  if (pm !== "0x" && pm.slice(0, 42).toLowerCase() !== dep.paymaster.toLowerCase()) throw new Error("only this deployment's paymaster is relayed");
  const need = overheadGas(op);
  if (op.preVerificationGas < need) throw new Error(`preVerificationGas ${op.preVerificationGas} is below this bundle's overhead (${need})`);
}

async function relay(op: UserOp, ip: string): Promise<{ txHash: Hex }> {
  checkShape(op);
  const sender = op.sender.toLowerCase();
  if (struck(sender) || struck(clientKey(ip))) throw new Error("recent bundles from here reverted on chain: try again in an hour");
  if (!(await isOurAccount(op))) throw new Error("not a Quantum Account from this deployment");
  // An earlier op of this account is still on its way: wait for it (briefly) instead of failing the user, so the
  // simulation below runs on the state after it. A replay of that op then fails simulation, at no cost.
  const before = busy.get(sender);
  if (before) await Promise.race([before, new Promise((r) => setTimeout(r, 30_000))]);
  if (busy.has(sender)) throw new Error("this account already has an operation on its way: wait for it to land");
  let done!: () => void;
  busy.set(sender, new Promise<void>((r) => (done = r)));
  let sent = false;
  try {
    // The account (or paymaster) reimburses the relayer at the op's own gas price. An op priced below the network
    // would make the relayer pay the difference, so it is refused, and the bundle is sent at no more than the op pays.
    const opMaxFee = BigInt(op.gasFees) & ((1n << 128n) - 1n);
    const gasPrice = await client.getGasPrice();
    if (opMaxFee < gasPrice) throw new Error(`maxFeePerGas ${opMaxFee} below network gas price ${gasPrice}`);
    // Simulate first: a reverting handleOps would cost the relayer gas for nothing. A revert is final; an RPC
    // hiccup (no revert data) is retried with backoff, so a user's one-time key is not wasted on a network blip.
    for (let i = 0; ; i++) {
      try {
        await client.simulateContract({
          account,
          address: EXTERNAL.entryPoint,
          abi: entryPointAbi,
          functionName: "handleOps",
          args: [[op], account.address],
          blockTag: "pending",
        });
        break;
      } catch (e) {
        if (isRevert(e) || i >= SIM_RETRY_MS.length) throw e;
        console.warn(`relay ${op.sender}: simulate attempt ${i + 1} failed (${reason(e)}), retrying`);
        await new Promise((r) => setTimeout(r, SIM_RETRY_MS[i]));
      }
    }
    const txHash = await enqueue(() =>
      wallet.writeContract({
        address: EXTERNAL.entryPoint,
        abi: entryPointAbi,
        functionName: "handleOps",
        args: [[op], account.address],
        maxFeePerGas: opMaxFee,
        maxPriorityFeePerGas: 0n,
      }),
    );
    sent = true;
    // the account stays busy until the bundle is mined; a revert counts against the account and the client
    client
      .waitForTransactionReceipt({ hash: txHash, timeout: MINED_WAIT_MS, pollingInterval: 1_000 })
      .then((rc) => {
        if (rc.status !== "success") {
          strike(sender);
          strike(clientKey(ip));
          console.warn(`relay ${op.sender}: bundle ${txHash} reverted on chain (client ${clientKey(ip)})`);
        }
      })
      .catch(() => console.warn(`relay ${op.sender}: bundle ${txHash} not mined within ${MINED_WAIT_MS / 1000}s`))
      .finally(() => {
        busy.delete(sender);
        done();
      });
    return { txHash };
  } finally {
    if (!sent) {
      busy.delete(sender);
      done();
    }
  }
}

/** The health answer costs two RPC calls, so it is cached: a flood of health checks never reaches the RPC. */
let health: { at: number; body: Promise<Record<string, unknown>> } | undefined;
function healthBody() {
  if (!health || Date.now() - health.at > 10_000) {
    const body = Promise.all([client.getBalance({ address: account.address }), client.getChainId()]).then(([bal, chainId]) => ({
      ok: true,
      chainId,
      relayer: account.address,
      balance: formatEther(bal),
      factory: dep.factory,
      shieldPool: shieldPool ?? null,
      note: "This key only pays gas. It has no authority over any Quantum Account.",
    }));
    health = { at: Date.now(), body };
    body.catch(() => (health = undefined));
  }
  return health.body;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": ORIGIN,
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
  });
  res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(async (req, res) => {
  // Behind one reverse proxy (Traefik on the VPS) the real client is the LAST hop it appended; earlier entries are
  // whatever the client sent and could be forged to dodge the rate limit.
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",").pop()?.trim() || req.socket.remoteAddress || "?";
  try {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (req.method === "GET" && req.url === "/v1/health") return send(res, 200, await healthBody());
    if (req.method === "POST" && req.url === "/v1/userop") {
      if (!allow(ip)) return send(res, 429, { error: "rate limited" });
      const { op } = JSON.parse(await readBody(req));
      const result = await relay(deserializeOp(op), ip);
      return send(res, 200, result);
    }
    if (shield && req.method === "GET" && req.url === "/v1/shield/quote") {
      if (!allow(ip)) return send(res, 429, { error: "rate limited" });
      return send(res, 200, await shield.quote());
    }
    if (shield && req.method === "POST" && req.url === "/v1/shield/tx") {
      if (!allow(ip)) return send(res, 429, { error: "rate limited" });
      const result = await shield.relay(JSON.parse(await readBody(req, MAX_SHIELD_BODY)));
      return send(res, 200, result);
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof StaleRootError) return send(res, 409, { error: e.message, stale: true });
    if (e instanceof BusyError) return send(res, 503, { error: e.message });
    const why = reason(e);
    console.warn(`${req.method} ${req.url} from ${ip}: ${why}`);
    send(res, 400, { error: why });
  }
});

server.listen(PORT, () => {
  // the host only: a private RPC URL can carry an API key
  console.log(`relayer ${account.address} on :${PORT} → ${new URL(RPC).host} (factory ${dep.factory}${shieldPool ? `, shield pool ${shieldPool}` : ""})`);
});

// ───────────────────────────── optional keeper ─────────────────────────────

const tokPath = process.env.TOKEN_DEPLOYMENT;
if (tokPath && existsSync(tokPath)) {
  const tok = JSON.parse(readFileSync(tokPath, "utf8")) as { poolId: Hex };
  const every = Number(process.env.KEEPER_INTERVAL_SEC ?? 300) * 1000;
  // anyone can top up the collector by 1 wei to make "distribute" worth sending, or let fees trickle in: the keeper
  // only acts on amounts worth its gas
  const CLAIM_EVERY_MS = 6 * 60 * 60_000;
  const MIN_DISTRIBUTE = 10n ** 16n; // 0.01 HYPE
  let lastClaim = 0;
  const tick = async () => {
    try {
      // the keeper's sends take the relayer's nonce too, so they go through the same queue as relays
      const queued = { ...wallet, writeContract: (a: any) => enqueue(() => wallet.writeContract(a)) };
      const claim = Date.now() - lastClaim >= CLAIM_EVERY_MS;
      const log = await runKeeper(client as any, queued as any, dep.feeCollector, tok.poolId, { claim, minDistribute: MIN_DISTRIBUTE });
      if (claim) lastClaim = Date.now();
      log.forEach((l) => console.log("[keeper]", l));
    } catch (e) {
      console.error("[keeper]", reason(e));
    }
  };
  setInterval(tick, every);
  void tick();
  console.log(`keeper every ${every / 1000}s`);
}

// ───────────────────────────── optional Lifeboat watcher ─────────────────────────────

const lifeboatPath = process.env.LIFEBOAT_DEPLOYMENT;
if (lifeboatPath && existsSync(lifeboatPath)) {
  const lb = JSON.parse(readFileSync(lifeboatPath, "utf8")) as { lifeboat: Address; canary: Address };
  // Short: on Q-Day every block counts. Before it, a round is two or three cheap reads.
  const every = Number(process.env.LIFEBOAT_INTERVAL_SEC ?? 10) * 1000;
  // After a full evacuation round, only come back now and then for balances that arrive later.
  const AFTER_QDAY_EVERY_MS = 10 * 60_000;
  let lastFullRound = 0;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const qday = (await client.readContract({
        address: lb.lifeboat,
        abi: quantumLifeboatAbi,
        functionName: "isQDay",
      })) as boolean;
      if (qday && Date.now() - lastFullRound < AFTER_QDAY_EVERY_MS) return;
      const queued = { ...wallet, writeContract: (a: any) => enqueue(() => wallet.writeContract(a)) };
      const log = await runLifeboatWatch(client as any, queued as any, lb.lifeboat, lb.canary);
      if (qday) lastFullRound = Date.now();
      log.forEach((l) => console.log("[lifeboat]", l));
    } catch (e) {
      console.error("[lifeboat]", reason(e));
    } finally {
      running = false;
    }
  };
  setInterval(tick, every);
  void tick();
  console.log(`lifeboat watcher every ${every / 1000}s (${lb.lifeboat})`);
}
