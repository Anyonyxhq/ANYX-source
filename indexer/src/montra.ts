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
      const j = await this.get<{ tokens: MontraToken[]; pages?: number }>(`/api/tokens?limit=${limit}&sort=${encodeURIComponent(sort)}&page=${page}`);
      out.push(...j.tokens);
      if (j.tokens.length < limit || (j.pages !== undefined && page >= j.pages)) break;
    }
    return out.slice(0, n);
  }

  async token(address: string): Promise<MontraToken> {
    return this.get<MontraToken>(`/api/tokens/${address}`);
  }

  /** Top holders (the API caps at 200). `pct` is of the circulating supply; the pool is reported separately. */
  async holders(token: string, limit: number): Promise<MontraHolders> {
    const j = await this.get<MontraHolders>(`/api/tokens/${token}/holders?limit=${Math.min(200, limit)}`);
    return { holders: j.holders ?? [], count: j.count ?? 0, inPoolPct: j.inPoolPct ?? 0 };
  }
}
