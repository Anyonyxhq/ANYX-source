/// <reference lib="webworker" />
/**
 * Generates a QWOTS key tree off the main thread (about 1M keccak calls for 1024 keys) and returns only the
 * leaves, which are public. The caller caches them in the KeyStore; the SDK rebuilds the tree from that cache.
 */
import { generateTree, exportLeaves } from "@sdk/qwots.js";

export interface TreeRequest {
  id: number;
  master: Uint8Array;
  epoch: number;
  height: number;
}
export type TreeResponse =
  | { id: number; type: "progress"; done: number; total: number }
  | { id: number; type: "done"; leaves: string }
  | { id: number; type: "error"; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<TreeRequest>) => {
  const { id, master, epoch, height } = e.data;
  try {
    const t = generateTree(master, epoch, height, {
      onProgress: (done, total) => ctx.postMessage({ id, type: "progress", done, total } satisfies TreeResponse),
    });
    ctx.postMessage({ id, type: "done", leaves: exportLeaves(t) } satisfies TreeResponse);
  } catch (err) {
    ctx.postMessage({ id, type: "error", message: String(err) } satisfies TreeResponse);
  }
};
