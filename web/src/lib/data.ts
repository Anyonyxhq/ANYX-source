/**
 * Reads the indexer's static JSON (/data/*.json, see indexer/src/types.ts). A missing file is not an error: the
 * indexer may not have run yet, or this host (e.g. a plain static mirror) does not run one. Pages show a quiet
 * "not published yet" state for `null`.
 */
import { DATA_URL } from "../config";
import { useAsync } from "./hooks";
import { clean } from "./clean";
import type { BadgeFile, CanaryFile, ExposureFile, HistoryFile, StatusFile } from "../../../indexer/src/types";

export type { BadgeFile, BadgeRow, CanaryFile, Donor, ExposureFile, FeeRoute, HistoryFile, HistoryPoint, SlotKind, StatusFile, TokenExposureRow } from "../../../indexer/src/types";

interface Files {
  exposure: ExposureFile;
  history: HistoryFile;
  qsecured: BadgeFile;
  canary: CanaryFile;
  status: StatusFile;
}

export async function fetchData<K extends keyof Files>(name: K): Promise<Files[K] | null> {
  const r = await fetch(`${DATA_URL}/${name}.json`, { cache: "no-cache" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Index data unavailable (HTTP ${r.status})`);
  const type = r.headers.get("content-type") ?? "";
  // An SPA fallback (index.html for an unknown path) means the data location is not configured on this host.
  if (!type.includes("json")) return null;
  const data = (await r.json()) as Files[K];
  // Shown lists skip crude launchpad names; the indexer's totals stay as computed.
  if (data && "tokens" in data && Array.isArray(data.tokens)) (data as { tokens: unknown[] }).tokens = clean(data.tokens as { symbol?: string; name?: string }[]);
  return data;
}

/** Refreshes every 5 minutes; the indexer writes every 30. */
export function useData<K extends keyof Files>(name: K) {
  return useAsync(() => fetchData(name), [name], { interval: 300_000 });
}

/** Age of an ISO timestamp in hours. */
export const ageHours = (iso: string | undefined) => (iso ? (Date.now() - Date.parse(iso)) / 3_600_000 : Infinity);

export function fmtAgo(iso: string | undefined): string {
  if (!iso) return "never";
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
