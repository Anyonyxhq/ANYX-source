/**
 * "Q-Secured" badge: does a Montra pool pay its creator fees only to post-quantum recipients?
 *
 * Source of truth is the hook, not the API: LaunchHook.poolConfig(poolId) returns a 23-word PoolConfig whose last
 * field is `recipient` (Montra docs, "Contract reference", PoolConfig). Per the docs, that recipient is one of:
 *   - a wallet (any address the creator named),
 *   - a FeeSplitter clone (2–4 slots; `recipients()` and `shares()` of 10,000),
 *   - the token itself (fees streamed to its holders; `HOLDERS = address(1)` in a slot also names the token).
 * A recipient (or every splitter slot) that is our FeeCollector or a Quantum Account makes the pool Q-Secured.
 *
 * A splitter counts only if its code is exactly an EIP-1167 clone of Montra's FeeSplitter implementation. Any
 * contract can answer recipients() and shares(), so a creator's own contract could claim our FeeCollector as a
 * recipient, earn the badge and send the fees elsewhere; a genuine clone pays the recipients it reports. Unknown
 * contracts are never called either, so none can burn the gas of a whole multicall chunk.
 * Everything is read with Multicall3: about four RPC calls for a few hundred pools.
 */
import { getAddress, parseAbi, type Address, type Hex } from "viem";
import { quantumHubAbi } from "../../sdk/src/abi.js";
import type { Rpc } from "./rpc.js";
import type { MontraToken } from "./montra.js";
import type { BadgeFile, BadgeRow, FeeRoute, SlotKind } from "./types.js";
import { DATA_VERSION } from "./types.js";

const hookAbi = parseAbi(["function poolConfig(bytes32 poolId) view returns (bytes32[23])"]);
const splitterAbi = parseAbi(["function recipients() view returns (address[])", "function shares() view returns (uint16[])"]);
const HOLDERS_SLOT = "0x0000000000000000000000000000000000000001";
/**
 * Montra's FeeSplitter implementation: on 2026-12-05 every FeeSplitter clone among the top 300 pools (17 of them)
 * pointed at it, and its code has recipients() and shares(). Override with MONTRA_SPLITTER_IMPL if Montra moves.
 */
export const MONTRA_SPLITTER_IMPL = getAddress(process.env.MONTRA_SPLITTER_IMPL || "0x02590b55416e03fe7a3413b4e8a6bbd7e9326a6b");
const cloneOf = (code: string | undefined): string | undefined =>
  /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code ?? "")?.[1]?.toLowerCase();

export async function buildBadges(o: {
  rpc: Rpc;
  hook: Address;
  hub?: Address;
  feeCollector?: Address;
  tokens: MontraToken[];
  log: (s: string) => void;
}): Promise<BadgeFile> {
  const { rpc } = o;
  const fc = o.feeCollector?.toLowerCase();
  const tokens = o.tokens.filter((t) => /^0x[0-9a-fA-F]{64}$/.test(t.poolId ?? ""));

  // 1. The recipient of every pool, from the hook. The return is 23 static words; decode it as bytes32[23].
  const cfgs = await rpc.readMany<readonly Hex[]>(o.hook, hookAbi, "poolConfig", tokens.map((t) => [t.poolId]), 100);
  const recipientOf = (i: number): string | undefined => {
    const w = cfgs[i]?.[22];
    return w ? ("0x" + w.slice(26)).toLowerCase() : undefined;
  };

  // 2. Which recipients are splitters: genuine clones (checked by code) whose slots decode and add up to 100%.
  const recips = tokens.map((_, i) => recipientOf(i));
  const candidates = [...new Set(recips.filter((r): r is string => !!r && r !== fc))];
  const codes = await rpc.batch(candidates.map((a) => ({ method: "eth_getCode", params: [a, "latest"] })));
  const impl = MONTRA_SPLITTER_IMPL.toLowerCase().slice(2);
  const clones = candidates.filter((_, i) => cloneOf(codes[i]) === impl);
  const [lists, shares] = await Promise.all([
    rpc.readMany<readonly Address[]>((i) => clones[i] as Address, splitterAbi, "recipients", clones.map(() => [])),
    rpc.readMany<readonly number[]>((i) => clones[i] as Address, splitterAbi, "shares", clones.map(() => [])),
  ]);
  const splitter = new Map<string, { recipients: string[]; shares: number[] }>();
  clones.forEach((a, i) => {
    const r = lists[i],
      s = shares[i];
    const whole = !!s && s.reduce((t, x) => t + Number(x), 0) === 10_000;
    if (r && s && r.length >= 2 && r.length === s.length && whole) splitter.set(a, { recipients: r.map((x) => x.toLowerCase()), shares: s.map(Number) });
  });

  // 3. Quantum Account flags for every top-level recipient and splitter slot.
  const toCheck = [...new Set([...candidates.filter((a) => !splitter.has(a)), ...[...splitter.values()].flatMap((s) => s.recipients)])].filter(
    (a) => a !== fc && a !== HOLDERS_SLOT,
  );
  const isQA = new Map<string, boolean>();
  if (o.hub && toCheck.length) {
    const flags = await rpc.readMany<boolean>(o.hub, quantumHubAbi as any, "isQuantumAccount", toCheck.map((a) => [a]));
    toCheck.forEach((a, i) => isQA.set(a, flags[i] === true));
  }

  const kindOf = (a: string, token: string): SlotKind =>
    a === fc ? "feeCollector" : a === token || a === HOLDERS_SLOT ? "holders" : isQA.get(a) ? "quantumAccount" : "wallet";
  const pq = (k: SlotKind) => k === "feeCollector" || k === "quantumAccount";

  let apiMismatches = 0;
  const rows: BadgeRow[] = [];
  tokens.forEach((t, i) => {
    const rec = recips[i];
    if (!rec) {
      o.log(`badge ${t.symbol}: poolConfig unreadable, skipped`);
      return;
    }
    if (t.recipient && t.recipient.toLowerCase() !== rec) apiMismatches++;
    const token = t.address.toLowerCase();
    const base = { address: token, symbol: t.symbol, name: t.name, marketCapUsd: t.marketCapUsd ?? 0, volume24hUsd: t.volume24hUsd ?? 0 };
    const sp = splitter.get(rec);
    if (sp) {
      const slots = sp.recipients.map((a, k) => ({ kind: kindOf(a, token), sharePct: sp.shares[k] / 100 }));
      const pqSharePct = slots.filter((s) => pq(s.kind)).reduce((s, x) => s + x.sharePct, 0);
      rows.push({ ...base, route: "splitter", slots, pqSharePct, qSecured: slots.every((s) => pq(s.kind)) });
      return;
    }
    const kind = kindOf(rec, token);
    const route: FeeRoute = kind;
    const secured = pq(kind);
    rows.push({ ...base, route, pqSharePct: secured ? 100 : 0, qSecured: secured, ...(secured ? { pqRecipient: getAddress(rec) } : {}) });
  });

  const byRoute: Record<FeeRoute, number> = { feeCollector: 0, quantumAccount: 0, splitter: 0, holders: 0, wallet: 0 };
  for (const r of rows) byRoute[r.route]++;
  return {
    version: DATA_VERSION,
    generatedAt: new Date().toISOString(),
    method:
      "LaunchHook.poolConfig(poolId).recipient read on-chain; FeeSplitter slots via recipients()/shares() of EIP-1167 clones of Montra's FeeSplitter only; Quantum Accounts via hub.isQuantumAccount.",
    hook: getAddress(o.hook),
    feeCollector: o.feeCollector ? getAddress(o.feeCollector) : "",
    checked: rows.length,
    counts: { qSecured: rows.filter((r) => r.qSecured).length, partial: rows.filter((r) => !r.qSecured && r.pqSharePct > 0).length, byRoute },
    apiMismatches,
    tokens: rows,
  };
}

