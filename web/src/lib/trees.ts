import { deriveSeeds, generateTree, importLeaves, exportLeaves, toHex, type TreeKeys } from "@sdk/qwots.js";
import type { KeyStore } from "@sdk/account.js";
import type { TreeRequest, TreeResponse } from "./treeWorker";

export const TREE_HEIGHT = 10;
export const KEYS_PER_TREE = 1 << TREE_HEIGHT;

export type Progress = (done: number, total: number) => void;

/** Same cache key the SDK's loadTree uses (public seed + height), so QuantumWallet finds what we store. */
export const treeCacheKey = (master: Uint8Array, epoch: number, height = TREE_HEIGHT) =>
  `qwots:tree:${toHex(deriveSeeds(master, epoch).pubSeed)}:${height}`;

let worker: Worker | null = null;
let seq = 0;

function getWorker(): Worker | null {
  if (worker) return worker;
  if (typeof Worker === "undefined") return null;
  try {
    worker = new Worker(new URL("./treeWorker.ts", import.meta.url), { type: "module" });
    return worker;
  } catch {
    return null;
  }
}

/** Generates tree leaves in the Web Worker (falls back to the main thread, in small slices, if workers fail). */
export function generateLeaves(master: Uint8Array, epoch: number, height: number, onProgress?: Progress): Promise<string> {
  const w = getWorker();
  if (!w) {
    return new Promise((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(exportLeaves(generateTree(master, epoch, height, { onProgress })));
        } catch (e) {
          reject(e);
        }
      }, 30),
    );
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const onMsg = (e: MessageEvent<TreeResponse>) => {
      const m = e.data;
      if (m.id !== id) return;
      if (m.type === "progress") onProgress?.(m.done, m.total);
      else {
        w.removeEventListener("message", onMsg);
        if (m.type === "done") resolve(m.leaves);
        else reject(new Error(m.message));
      }
    };
    w.addEventListener("message", onMsg);
    w.postMessage({ id, master, epoch, height } satisfies TreeRequest);
  });
}

/** Makes sure the leaves of tree #epoch are cached in `store`. Instant when already cached. */
export async function ensureTree(store: KeyStore, master: Uint8Array, epoch: number, onProgress?: Progress, height = TREE_HEIGHT) {
  const k = treeCacheKey(master, epoch, height);
  if (await store.get(k)) return;
  const leaves = await generateLeaves(master, epoch, height, onProgress);
  await store.set(k, leaves);
}

/** Builds a full tree (used for agent session trees, which the SDK does not cache). */
export async function buildTree(master: Uint8Array, epoch: number, height: number, onProgress?: Progress): Promise<TreeKeys> {
  const leaves = await generateLeaves(master, epoch, height, onProgress);
  return generateTree(master, epoch, height, { leaves: importLeaves(leaves) });
}
