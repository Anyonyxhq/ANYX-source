/**
 * Canary donors: QuantumCanary `Funded(from, amount, newFloor)` events (incremental, chunked eth_getLogs) plus plain
 * HYPE transfers straight to the canary address, read from the explorer's Blockscout-style API (txlist and
 * txlistinternal; internal transfers made by the canary contract itself are fund() calls, already counted from events).
 */
import { decodeEventLog, encodeEventTopics, getAddress, multicall3Abi, encodeFunctionData, type Address } from "viem";
import { quantumCanaryAbi } from "../../sdk/src/abi.js";
import { MULTICALL3, type Rpc } from "./rpc.js";
import type { CanaryFile, Donor } from "./types.js";
import { DATA_VERSION } from "./types.js";

export interface FundedLog {
  key: string; // txHash:logIndex
  from: string;
  amount: string;
  block: number;
  ts?: number;
}

export interface CanaryState {
  contract: string;
  fromBlock: number;
  lastBlock: number;
  funded: FundedLog[];
}

interface ExplorerTx {
  hash: string;
  from: string;
  to: string;
  value: string;
  isError?: string;
  timeStamp?: string;
}

async function explorerList(api: string, action: string, address: string): Promise<ExplorerTx[]> {
  const out: ExplorerTx[] = [];
  for (let page = 1; page <= 20; page++) {
    const url = `${api}?module=account&action=${action}&address=${address}&sort=asc&page=${page}&offset=1000`;
    // The explorer answers an occasional transient "NOTOK" (seen once in testing): retry a few times before giving up.
    let j: { status?: string; message?: string; result?: ExplorerTx[] | string } = {};
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((res) => setTimeout(res, 2000 * attempt));
      const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
      if (!r || !r.ok) {
        j = { message: r ? `HTTP ${r.status}` : "network error" };
        continue;
      }
      j = ((await r.json().catch(() => ({}))) ?? {}) as typeof j;
      if (Array.isArray(j.result) || /no .*found/i.test(j.message ?? "")) break;
    }
    if (!Array.isArray(j.result)) {
      if (/no .*found/i.test(j.message ?? "")) break;
      throw new Error(`explorer ${action}: ${j.message ?? "bad response"}`);
    }
    out.push(...j.result);
    if (j.result.length < 1000) break;
  }
  return out;
}

export async function buildCanary(o: {
  rpc: Rpc;
  contract: Address;
  address: Address;
  explorerApi?: string;
  state: CanaryState | undefined;
  fromBlock: number;
  log: (s: string) => void;
}): Promise<{ file: CanaryFile; state: CanaryState }> {
  const { rpc } = o;
  let state = o.state;
  if (!state || state.contract.toLowerCase() !== o.contract.toLowerCase() || state.fromBlock !== o.fromBlock) {
    state = { contract: o.contract, fromBlock: o.fromBlock, lastBlock: o.fromBlock - 1, funded: [] };
  }

  // Live state: floor, isQDay, triggered and the canary balance in one Multicall3 call.
  const call = (fn: "floor" | "isQDay" | "triggered") => ({ target: o.contract, callData: encodeFunctionData({ abi: quantumCanaryAbi, functionName: fn }) });
  const [floorRaw, qdayRaw, trigRaw, balRaw] = await rpc.multicall([
    call("floor"),
    call("isQDay"),
    call("triggered"),
    { target: MULTICALL3, callData: encodeFunctionData({ abi: multicall3Abi, functionName: "getEthBalance", args: [o.address] }) },
  ]);
  if (!floorRaw || !qdayRaw || !trigRaw || !balRaw) throw new Error("canary state read failed");
  const head = Number(await rpc.blockNumber());

  // Funded events since the last scanned block. Chunk size halves on any error (range or size limits).
  const topic = encodeEventTopics({ abi: quantumCanaryAbi, eventName: "Funded" })[0];
  let from = state.lastBlock + 1;
  let span = 2_000_000;
  while (from <= head) {
    const to = Math.min(head, from + span - 1);
    let logs: any[];
    try {
      logs = await rpc.call<any[]>("eth_getLogs", [{ address: o.contract, topics: [topic], fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16) }]);
    } catch (e) {
      if (span <= 1000) throw e;
      span = Math.floor(span / 2);
      continue;
    }
    for (const l of logs) {
      const key = `${l.transactionHash}:${parseInt(l.logIndex, 16)}`;
      if (state.funded.some((f) => f.key === key)) continue;
      const ev = decodeEventLog({ abi: quantumCanaryAbi, data: l.data, topics: l.topics }) as { args: { from: Address; amount: bigint } };
      state.funded.push({
        key,
        from: ev.args.from.toLowerCase(),
        amount: ev.args.amount.toString(),
        block: parseInt(l.blockNumber, 16),
        ts: l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : undefined,
      });
    }
    state.lastBlock = to;
    from = to + 1;
  }

  // Direct transfers to the canary address (best effort).
  const direct: { from: string; amount: bigint; ts?: number }[] = [];
  let directSource: CanaryFile["directSource"] = "unavailable";
  if (o.explorerApi) {
    try {
      const contract = o.contract.toLowerCase();
      const target = o.address.toLowerCase();
      const [ext, int] = await Promise.all([explorerList(o.explorerApi, "txlist", o.address), explorerList(o.explorerApi, "txlistinternal", o.address)]);
      for (const t of [...ext, ...int]) {
        if (t.to?.toLowerCase() !== target || t.isError === "1" || !t.value || t.value === "0") continue;
        if (t.from.toLowerCase() === contract) continue; // fund(): counted from Funded events
        direct.push({ from: t.from.toLowerCase(), amount: BigInt(t.value), ts: t.timeStamp ? Number(t.timeStamp) : undefined });
      }
      directSource = "explorer";
    } catch (e) {
      o.log(`canary direct transfers: ${String(e)}`);
    }
  }

  const donors = new Map<string, { via: bigint; direct: bigint; count: number; lastAt?: number }>();
  const add = (a: string, amt: bigint, kind: "via" | "direct", ts?: number) => {
    const d = donors.get(a) ?? { via: 0n, direct: 0n, count: 0 };
    d[kind] += amt;
    d.count++;
    if (ts && (!d.lastAt || ts > d.lastAt)) d.lastAt = ts;
    donors.set(a, d);
  };
  for (const f of state.funded) add(f.from, BigInt(f.amount), "via", f.ts);
  for (const d of direct) add(d.from, d.amount, "direct", d.ts);

  const list: Donor[] = [...donors.entries()]
    .map(([a, d]) => ({
      address: getAddress(a),
      totalWei: (d.via + d.direct).toString(),
      viaContractWei: d.via.toString(),
      directWei: d.direct.toString(),
      count: d.count,
      ...(d.lastAt ? { lastAt: d.lastAt } : {}),
    }))
    .sort((x, y) => (BigInt(y.totalWei) > BigInt(x.totalWei) ? 1 : BigInt(y.totalWei) < BigInt(x.totalWei) ? -1 : 0));

  const fundedWei = state.funded.reduce((s, f) => s + BigInt(f.amount), 0n);
  const directWei = direct.reduce((s, d) => s + d.amount, 0n);
  const word = (h: string) => BigInt(h.slice(0, 66));
  const file: CanaryFile = {
    version: DATA_VERSION,
    generatedAt: new Date().toISOString(),
    contract: getAddress(o.contract),
    address: getAddress(o.address),
    bountyWei: word(balRaw).toString(),
    floorWei: word(floorRaw).toString(),
    isQDay: word(qdayRaw) !== 0n,
    triggered: word(trigRaw) !== 0n,
    fromBlock: state.fromBlock,
    toBlock: state.lastBlock,
    directSource,
    totals: { donors: list.length, fundedWei: fundedWei.toString(), directWei: directWei.toString(), gifts: state.funded.length + direct.length },
    donors: list,
  };
  return { file, state };
}
