/**
 * Quantum Elysium data indexer. Every INTERVAL_MIN minutes it writes static JSON for the web app into OUT_DIR
 * (served by nginx at /data/*.json):
 *
 *   exposure.json  Exposure Index over the top Montra tokens: supply behind exposed keys, unrevealed keys, contracts,
 *                  Quantum Accounts, the pool; per-token leaderboard rows and market-cap-weighted totals
 *   history.json   one totals point per cycle (capped at HISTORY_MAX)
 *   qsecured.json  per-token "Q-Secured" badge: are the pool's creator-fee recipients post-quantum?
 *   canary.json    canary bounty, floor and the donors leaderboard
 *   status.json    when the last cycle ran, how long it took, which sections failed
 *
 * Aggregate data only: no file lists individual holder addresses. Working state (address cache, canary log cursor)
 * goes to STATE_DIR, which is not served.
 *
 * Env (all optional):
 *   RPC_URL (public Elysium RPC), RPC_RATE (15 calls/s; the public RPC allows about 25 and the relayer shares the IP),
 *   RPC_BATCH (20), MONTRA_API, EXPLORER_API (https://elysium.kinetiq.xyz/api; "" to skip direct canary transfers),
 *   OUT_DIR (./out), STATE_DIR (./state), INTERVAL_MIN (30), INDEX_TOKENS (50), HOLDERS_PER_TOKEN (100, max 200),
 *   INDEX_SORT (volume), BADGE_TOKENS (300), HISTORY_MAX (2000), DEPLOYMENT (../contracts/deployments/99901.json),
 *   TOKEN_DEPLOYMENT (optional <id>-token.json: our token is always badge-checked), CANARY_FROM_BLOCK (16279934).
 * Flags: --once (one cycle, then exit).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAddress, isAddress, type Address } from "viem";
import { EXTERNAL } from "../../sdk/src/addresses.js";
import { CANARY_ADDRESS } from "../../sdk/src/canary.js";
import { Rpc } from "./rpc.js";
import { Montra, type MontraToken } from "./montra.js";
import { buildExposure, pruneCache, type AddrCache } from "./exposure.js";
import { buildBadges } from "./badges.js";
import { buildCanary, type CanaryState } from "./canary.js";
import { DATA_VERSION, type BadgeFile, type HistoryFile, type StatusFile } from "./types.js";

const env = process.env;
const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

const RPC_URL = env.RPC_URL || "https://rpc.elysium.kinetiq.xyz";
const OUT_DIR = resolve(env.OUT_DIR || "./out");
const STATE_DIR = resolve(env.STATE_DIR || "./state");
const INTERVAL_MIN = num(env.INTERVAL_MIN, 30);
const INDEX_TOKENS = num(env.INDEX_TOKENS, 50);
const HOLDERS_PER_TOKEN = Math.min(200, num(env.HOLDERS_PER_TOKEN, 100));
const INDEX_SORT = env.INDEX_SORT || "volume";
const BADGE_TOKENS = Math.max(INDEX_TOKENS, num(env.BADGE_TOKENS, 300));
const HISTORY_MAX = num(env.HISTORY_MAX, 2000);
const EXPLORER_API = env.EXPLORER_API ?? "https://elysium.kinetiq.xyz/api";
const CANARY_FROM_BLOCK = num(env.CANARY_FROM_BLOCK, 16279934);
const ONCE = process.argv.includes("--once");

const depPath = env.DEPLOYMENT || "../contracts/deployments/99901.json";
const readJson = <T>(p: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    return undefined;
  }
};
const dep = readJson<{ hub?: string; canary?: string; canaryAddress?: string; feeCollector?: string }>(depPath) ?? {};
const addr = (v: string | undefined): Address | undefined => (v && isAddress(v) ? getAddress(v) : undefined);
const HUB = addr(dep.hub);
const CANARY = addr(dep.canary);
const CANARY_ADDR = addr(dep.canaryAddress) ?? getAddress(CANARY_ADDRESS);
const FEE_COLLECTOR = addr(dep.feeCollector);
const tokenDep = env.TOKEN_DEPLOYMENT ? readJson<{ token?: string }>(env.TOKEN_DEPLOYMENT) : undefined;
const OUR_TOKEN = addr(tokenDep?.token);

const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);

mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(STATE_DIR, { recursive: true });

/** Write to a temp file in the same directory, then rename: readers never see a half-written file. */
function writeAtomic(dir: string, name: string, data: unknown) {
  const p = join(dir, name);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, p);
}

async function cycle(): Promise<void> {
  const t0 = Date.now();
  const rpc = new Rpc(RPC_URL, num(env.RPC_RATE, 15), num(env.RPC_BATCH, 20));
  const montra = new Montra(env.MONTRA_API || EXTERNAL.montra.api);
  const sections: StatusFile["sections"] = {
    exposure: { ok: false, ms: 0 },
    badges: { ok: false, ms: 0 },
    canary: { ok: false, ms: 0 },
  };
  const run = async (name: keyof StatusFile["sections"], fn: () => Promise<void>) => {
    const s = Date.now();
    try {
      await fn();
      sections[name] = { ok: true, ms: Date.now() - s };
    } catch (e) {
      sections[name] = { ok: false, ms: Date.now() - s, error: String((e as Error)?.message ?? e).slice(0, 300) };
      log(`${name} failed: ${sections[name].error}`);
    }
  };

  let top: MontraToken[] = [];
  let badges: BadgeFile | undefined;

  await run("badges", async () => {
    top = await montra.topTokens(BADGE_TOKENS, "volume");
    const list = [...top];
    if (OUR_TOKEN && !list.some((t) => t.address.toLowerCase() === OUR_TOKEN.toLowerCase())) {
      try {
        list.push(await montra.token(OUR_TOKEN));
      } catch (e) {
        log(`our token ${OUR_TOKEN}: ${String(e)}`);
      }
    }
    badges = await buildBadges({ rpc, hook: EXTERNAL.montra.hook, hub: HUB, feeCollector: FEE_COLLECTOR, tokens: list, log });
    writeAtomic(OUT_DIR, "qsecured.json", badges);
    log(`badges: ${badges.checked} pools, ${badges.counts.qSecured} Q-Secured, routes ${JSON.stringify(badges.counts.byRoute)}`);
  });

  await run("exposure", async () => {
    const index = INDEX_SORT === "volume" && top.length ? top.slice(0, INDEX_TOKENS) : await montra.topTokens(INDEX_TOKENS, INDEX_SORT);
    const cachePath = join(STATE_DIR, "addresses.json");
    const cache = readJson<{ v: number; entries: AddrCache }>(cachePath)?.entries ?? {};
    const qSecured = new Set((badges?.tokens ?? []).filter((b) => b.qSecured).map((b) => b.address));
    const file = await buildExposure({ rpc, montra, hub: HUB, tokens: index, holdersPerToken: HOLDERS_PER_TOKEN, sort: INDEX_SORT, cache, qSecured, log });
    pruneCache(cache, Math.floor(Date.now() / 1000));
    writeAtomic(STATE_DIR, "addresses.json", { v: 1, entries: cache });
    writeAtomic(OUT_DIR, "exposure.json", file);

    const histPath = join(OUT_DIR, "history.json");
    const hist = readJson<HistoryFile>(histPath);
    const points = hist?.version === DATA_VERSION ? hist.points : [];
    const T = file.totals;
    points.push({
      t: Math.floor(Date.now() / 1000),
      tokens: T.tokens,
      marketCapUsd: T.marketCapUsd,
      exposedUsd: T.exposedUsd,
      exposedPct: T.exposedPct,
      hiddenPct: T.hiddenPct,
      contractPct: T.contractPct,
      quantumPct: T.quantumPct,
      poolPct: T.poolPct,
      unscannedPct: T.unscannedPct,
      addresses: T.addresses,
      addressesExposed: T.addressesExposed,
      ...(badges ? { qSecured: badges.counts.qSecured } : {}),
    });
    const capped = points.slice(-HISTORY_MAX);
    writeAtomic(OUT_DIR, "history.json", { version: DATA_VERSION, generatedAt: new Date().toISOString(), max: HISTORY_MAX, points: capped } satisfies HistoryFile);
    log(
      `exposure: ${T.tokens} tokens, ${T.addresses} addresses, ${T.exposedPct}% of market cap behind exposed keys ($${T.exposedUsd.toLocaleString("en-US")} of $${T.marketCapUsd.toLocaleString("en-US")})`,
    );
  });

  await run("canary", async () => {
    if (!CANARY) throw new Error(`no canary contract in ${depPath}`);
    const statePath = join(STATE_DIR, "canary.json");
    const { file, state } = await buildCanary({
      rpc,
      contract: CANARY,
      address: CANARY_ADDR,
      explorerApi: EXPLORER_API || undefined,
      state: readJson<CanaryState>(statePath),
      fromBlock: CANARY_FROM_BLOCK,
      log,
    });
    writeAtomic(STATE_DIR, "canary.json", state);
    writeAtomic(OUT_DIR, "canary.json", file);
    log(`canary: bounty ${file.bountyWei} wei, floor ${file.floorWei} wei, ${file.totals.donors} donors (${file.directSource})`);
  });

  const durationMs = Date.now() - t0;
  const status: StatusFile = {
    version: DATA_VERSION,
    generatedAt: new Date().toISOString(),
    durationMs,
    intervalMin: INTERVAL_MIN,
    nextRunAt: new Date(t0 + INTERVAL_MIN * 60_000).toISOString(),
    rpcCalls: rpc.calls,
    rateLimitHits: rpc.rateLimitHits,
    montraRequests: montra.requests,
    sections,
  };
  writeAtomic(OUT_DIR, "status.json", status);
  log(`cycle done in ${(durationMs / 1000).toFixed(1)} s: ${rpc.calls} RPC calls, ${rpc.rateLimitHits} rate-limit retries, ${montra.requests} Montra requests`);
}

let stopping = false;
let timer: ReturnType<typeof setTimeout> | undefined;
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    log(`${sig}: exiting`);
    process.exit(0);
  });

async function loop() {
  log(`indexer: out ${OUT_DIR}, state ${STATE_DIR}, every ${INTERVAL_MIN} min, ${INDEX_TOKENS} tokens × ${HOLDERS_PER_TOKEN} holders, hub ${HUB ?? "none"}`);
  if (!existsSync(depPath)) log(`warning: ${depPath} not found: no Quantum Account flags, no FeeCollector badge, no canary contract`);
  for (;;) {
    const start = Date.now();
    try {
      await cycle();
    } catch (e) {
      log(`cycle crashed: ${String(e)}`);
    }
    if (ONCE || stopping) return;
    const wait = Math.max(5_000, start + INTERVAL_MIN * 60_000 - Date.now());
    await new Promise<void>((r) => (timer = setTimeout(r, wait)));
  }
}

loop().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
