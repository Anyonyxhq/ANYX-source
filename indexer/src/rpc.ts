/**
 * A small JSON-RPC client for the public Elysium RPC, built around its rate limit.
 *
 * The public endpoint allows roughly 25 calls per second per IP and counts every call inside a JSON-RPC batch. It
 * answers an overrun with error -32017 (sometimes HTTP 429). This client:
 *   - spends from a token bucket that refills at `rate` calls per second (each batched call costs one token);
 *   - sends at most `maxBatch` calls per HTTP request;
 *   - retries rate-limited calls (and network errors) with backoff, and drains the bucket when it is told to slow down.
 * The relayer on the same VPS shares the IP, so the default rate stays well under the limit.
 */
import { decodeFunctionResult, encodeFunctionData, multicall3Abi, type Abi, type Address, type Hex } from "viem";

export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

export interface RpcRequest {
  method: string;
  params: unknown[];
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isRateLimit = (code: unknown, msg: unknown) => code === -32017 || code === -32005 || code === 429 || /rate limit/i.test(String(msg ?? ""));

export class Rpc {
  /** Calls sent (each call inside a batch counts once), for the cycle report. */
  calls = 0;
  rateLimitHits = 0;
  private tokens: number;
  private at = Date.now();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly url: string,
    readonly rate = 15,
    readonly maxBatch = 20,
    readonly timeoutMs = 30_000,
  ) {
    this.capacity = Math.max(rate, maxBatch);
    this.tokens = this.capacity;
  }

  /** Bucket size: at least one full batch, or a batch larger than `rate` could never be sent. */
  private readonly capacity: number;

  /** Waits until `n` tokens are available. Callers are served in order. */
  private take(n: number): Promise<void> {
    n = Math.min(n, this.capacity);
    const run = async () => {
      for (;;) {
        const now = Date.now();
        this.tokens = Math.min(this.capacity, this.tokens + ((now - this.at) / 1000) * this.rate);
        this.at = now;
        if (this.tokens >= n) {
          this.tokens -= n;
          return;
        }
        await sleep(Math.ceil(((n - this.tokens) / this.rate) * 1000) + 5);
      }
    };
    const p = this.queue.then(run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async post(body: unknown): Promise<{ status: number; json: any }> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const r = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      const text = await r.text();
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: r.status, json };
    } finally {
      clearTimeout(t);
    }
  }

  /** Sends `reqs` (any number), chunked and paced. Results come back in order. Non-retryable call errors throw. */
  async batch(reqs: RpcRequest[]): Promise<any[]> {
    const out: any[] = new Array(reqs.length);
    for (let i = 0; i < reqs.length; i += this.maxBatch) {
      const idx = reqs.slice(i, i + this.maxBatch).map((_, k) => i + k);
      let pending = idx;
      for (let attempt = 0; pending.length; attempt++) {
        if (attempt > 8) throw new RpcError(`RPC still failing after ${attempt} attempts (${reqs[pending[0]].method})`);
        if (attempt) await sleep(Math.min(20_000, 1500 * 2 ** (attempt - 1)));
        await this.take(pending.length);
        this.calls += pending.length;
        const body = pending.map((j) => ({ jsonrpc: "2.0", id: j, method: reqs[j].method, params: reqs[j].params }));
        let res: { status: number; json: any };
        try {
          res = await this.post(body);
        } catch {
          continue; // network error or timeout: retry
        }
        if (res.status === 429 || (!Array.isArray(res.json) && isRateLimit(res.json?.error?.code, res.json?.error?.message))) {
          this.rateLimitHits++;
          this.tokens = 0;
          continue;
        }
        if (res.status >= 500 || !res.json) continue;
        const arr: any[] = Array.isArray(res.json) ? res.json : [res.json];
        const byId = new Map(arr.map((x) => [x.id, x]));
        const retry: number[] = [];
        for (const j of pending) {
          const x = byId.get(j);
          if (!x) {
            retry.push(j);
          } else if (x.error) {
            if (isRateLimit(x.error.code, x.error.message)) retry.push(j);
            else throw new RpcError(`${reqs[j].method}: ${x.error.message ?? JSON.stringify(x.error)}`, x.error.code);
          } else {
            out[j] = x.result;
          }
        }
        if (retry.length && retry.length !== pending.length) this.rateLimitHits++;
        if (retry.length) this.tokens = 0;
        pending = retry;
      }
    }
    return out;
  }

  async call<T = any>(method: string, params: unknown[]): Promise<T> {
    return (await this.batch([{ method, params }]))[0] as T;
  }

  blockNumber = async () => BigInt(await this.call<string>("eth_blockNumber", []));

  ethCall = (to: Address, data: Hex, block: string = "latest") => this.call<Hex>("eth_call", [{ to, data }, block]);

  /**
   * Multicall3 aggregate3 with allowFailure on every call. One RPC call per chunk of `chunk` sub-calls.
   * Returns `undefined` for a sub-call that reverted.
   */
  async multicall(calls: { target: Address; callData: Hex }[], chunk = 150): Promise<(Hex | undefined)[]> {
    const out: (Hex | undefined)[] = [];
    for (let i = 0; i < calls.length; i += chunk) {
      const part = calls.slice(i, i + chunk);
      const data = encodeFunctionData({
        abi: multicall3Abi,
        functionName: "aggregate3",
        args: [part.map((c) => ({ target: c.target, allowFailure: true, callData: c.callData }))],
      });
      const raw = await this.ethCall(MULTICALL3, data);
      const res = decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: raw }) as readonly { success: boolean; returnData: Hex }[];
      for (const r of res) out.push(r.success ? r.returnData : undefined);
    }
    return out;
  }

  /** Multicall of one view function over many argument lists, decoded. `undefined` where the call reverted or did not decode. */
  async readMany<T>(target: Address | ((i: number) => Address), abi: Abi, functionName: string, argsList: readonly unknown[][], chunk = 150): Promise<(T | undefined)[]> {
    const calls = argsList.map((args, i) => ({
      target: typeof target === "function" ? target(i) : target,
      callData: encodeFunctionData({ abi, functionName, args } as any),
    }));
    const raw = await this.multicall(calls, chunk);
    return raw.map((d) => {
      if (!d || d === "0x") return undefined;
      try {
        return decodeFunctionResult({ abi, functionName, data: d } as any) as T;
      } catch {
        return undefined;
      }
    });
  }
}
