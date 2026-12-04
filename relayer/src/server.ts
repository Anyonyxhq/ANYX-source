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
 *      ALLOWED_ORIGIN (default *), RATE_PER_MIN (default 30), SHIELD_POOL (ShieldPool address, enables
 *      /v1/shield/quote and /v1/shield/tx).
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
import { entryPointAbi, quantumAccountFactoryAbi } from "../../sdk/src/abi.js";
import { deserializeOp, type UserOp } from "../../sdk/src/account.js";
import { runKeeper } from "../../sdk/src/keeper.js";
import { makeShieldRelay, MAX_SHIELD_BODY, StaleRootError, BusyError } from "./shield.js";

const RPC = process.env.RPC_URL ?? "https://rpc.elysium.kinetiq.xyz";
const PORT = Number(process.env.PORT ?? 8788);
const ORIGIN = process.env.ALLOWED_ORIGIN ?? "*";
const RATE = Number(process.env.RATE_PER_MIN ?? 30);
const depPath = process.env.DEPLOYMENT ?? "../contracts/deployments/99901.json";
if (!existsSync(depPath)) throw new Error(`deployment file not found: ${depPath}`);
const dep = JSON.parse(readFileSync(depPath, "utf8")) as { factory: Address; feeCollector: Address; chainId: number };
const key = process.env.RELAYER_PRIVATE_KEY as Hex | undefined;
if (!key) throw new Error("RELAYER_PRIVATE_KEY is required");

const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const client = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(key);
const wallet = createWalletClient({ chain, transport: http(RPC), account });

// ───────────────────────────── guards ─────────────────────────────

const buckets = new Map<string, { tokens: number; at: number }>();
function allow(ip: string): boolean {
  const now = Date.now();
  const b = buckets.get(ip) ?? { tokens: RATE, at: now };
  b.tokens = Math.min(RATE, b.tokens + ((now - b.at) / 60_000) * RATE);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  buckets.set(ip, b);
  return true;
}

const inFlight = new Set<string>();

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

async function relay(op: UserOp): Promise<{ txHash: Hex }> {
  if (!(await isOurAccount(op))) throw new Error("not a Quantum Account from this deployment");
  if (op.signature.length < 2 + 2 * (5 + 2144 + 32)) throw new Error("signature too short");
  const id = `${op.sender}:${op.nonce}`;
  if (inFlight.has(id)) throw new Error("this operation is already being relayed");
  inFlight.add(id);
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
        });
        break;
      } catch (e) {
        if (isRevert(e) || i >= SIM_RETRY_MS.length) throw e;
        console.warn(`relay ${id}: simulate attempt ${i + 1} failed (${reason(e)}), retrying`);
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
    return { txHash };
  } finally {
    inFlight.delete(id);
  }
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
    if (req.method === "GET" && req.url === "/v1/health") {
      const [bal, chainId] = await Promise.all([client.getBalance({ address: account.address }), client.getChainId()]);
      return send(res, 200, {
        ok: true,
        chainId,
        relayer: account.address,
        balance: formatEther(bal),
        factory: dep.factory,
        shieldPool: shieldPool ?? null,
        note: "This key only pays gas. It has no authority over any Quantum Account.",
      });
    }
    if (req.method === "POST" && req.url === "/v1/userop") {
      if (!allow(ip)) return send(res, 429, { error: "rate limited" });
      const { op } = JSON.parse(await readBody(req));
      const result = await relay(deserializeOp(op));
      return send(res, 200, result);
    }
    if (shield && req.method === "GET" && req.url === "/v1/shield/quote") {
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
  console.log(`relayer ${account.address} on :${PORT} → ${RPC} (factory ${dep.factory}${shieldPool ? `, shield pool ${shieldPool}` : ""})`);
});

// ───────────────────────────── optional keeper ─────────────────────────────

const tokPath = process.env.TOKEN_DEPLOYMENT;
if (tokPath && existsSync(tokPath)) {
  const tok = JSON.parse(readFileSync(tokPath, "utf8")) as { poolId: Hex };
  const every = Number(process.env.KEEPER_INTERVAL_SEC ?? 300) * 1000;
  const tick = async () => {
    try {
      const log = await runKeeper(client as any, wallet as any, dep.feeCollector, tok.poolId);
      log.forEach((l) => console.log("[keeper]", l));
    } catch (e) {
      console.error("[keeper]", reason(e));
    }
  };
  setInterval(tick, every);
  void tick();
  console.log(`keeper every ${every / 1000}s`);
}
