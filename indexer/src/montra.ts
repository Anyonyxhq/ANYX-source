/** Montra public API (api.montramarkets.xyz): token lists and holder lists, paced so we stay a polite client. */

export interface MontraToken {
  address: string;
  name: string;
  symbol: string;
  poolId: `0x${string}`;
  creator: string;
  quote: { address: string; symbol: string };
  marketCapUsd?: number;
  volume24hUsd?: number;
  holders?: number;
  recipient?: string;
  recipientKind?: string;
}

export interface MontraHolders {
  holders: { address: string; balance: string; pct: number }[];
  count: number;
  inPoolPct: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const str = (v: unknown, max = 64): string => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The API is another party's: everything it returns is checked before use. A token without a well-formed address
 * is dropped (the address goes into request paths and onto the site); text fields become bounded strings.
 */
function cleanToken(raw: any): MontraToken | undefined {
  if (!raw || typeof raw !== "object" || !ADDRESS.test(raw.address)) return undefined;
  return {
    address: raw.address,
    name: str(raw.name),
    symbol: str(raw.symbol, 32),
    poolId: /^0x[0-9a-fA-F]{64}$/.test(raw.poolId) ? raw.poolId : ("0x" as `0x${string}`),
    creator: ADDRESS.test(raw.creator) ? raw.creator : "",
    quote: { address: ADDRESS.test(raw.quote?.address) ? raw.quote.address : "", symbol: str(raw.quote?.symbol, 32) },
    marketCapUsd: num(raw.marketCapUsd),
    volume24hUsd: num(raw.volume24hUsd),
    holders: num(raw.holders),
    recipient: ADDRESS.test(raw.recipient) ? raw.recipient : undefined,
    recipientKind: typeof raw.recipientKind === "string" ? str(raw.recipientKind) : undefined,
  };
}

export class Montra {
  requests = 0;
  private last = 0;

  constructor(
    readonly api: string,
    /** Minimum gap between requests. */
    readonly gapMs = 250,
  ) {}

  private async get<T>(path: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const wait = this.last + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.last = Date.now();
      this.requests++;
      try {
        const r = await fetch(`${this.api}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
        if (r.ok) return (await r.json()) as T;
        // 4xx other than 429 will not get better on retry.
        if (r.status !== 429 && r.status < 500) throw new Error(`Montra API ${r.status} for ${path}`);
        if (attempt >= 4) throw new Error(`Montra API ${r.status} for ${path}`);
      } catch (e) {
        if (attempt >= 4 || /Montra API 4/.test(String(e))) throw e;
      }
      await sleep(1000 * 2 ** attempt);
    }
  }

  /** The top `n` tokens by `sort` (the API caps a page at 100). */
  async topTokens(n: number, sort: string): Promise<MontraToken[]> {
    const out: MontraToken[] = [];
    for (let page = 1; out.length < n; page++) {
      const limit = Math.min(100, n - out.length);
      const j = await this.get<{ tokens: unknown[]; pages?: number }>(`/api/tokens?limit=${limit}&sort=${encodeURIComponent(sort)}&page=${page}`);
      const list = Array.isArray(j?.tokens) ? j.tokens : [];
      for (const raw of list) {
        const t = cleanToken(raw);
        if (t) out.push(t);
      }
      if (list.length < limit || (typeof j.pages === "number" && page >= j.pages)) break;
    }
    return out.slice(0, n);
  }

  async token(address: string): Promise<MontraToken> {
    if (!ADDRESS.test(address)) throw new Error(`not a token address: ${address}`);
    const t = cleanToken(await this.get<unknown>(`/api/tokens/${address}`));
    if (!t) throw new Error(`Montra API returned no valid token for ${address}`);
    return t;
  }

  /** Top holders (the API caps at 200). `pct` is of the circulating supply; the pool is reported separately. */
  async holders(token: string, limit: number): Promise<MontraHolders> {
    if (!ADDRESS.test(token)) throw new Error(`not a token address: ${token}`);
    const j = await this.get<any>(`/api/tokens/${token}/holders?limit=${Math.min(200, limit)}`);
    const holders = (Array.isArray(j?.holders) ? j.holders : [])
      .filter((h: any) => ADDRESS.test(h?.address))
      .map((h: any) => ({ address: h.address as string, balance: str(String(h.balance ?? "0"), 80), pct: num(h.pct) ?? 0 }));
    return { holders, count: num(j?.count) ?? 0, inPoolPct: num(j?.inPoolPct) ?? 0 };
  }
}
