import type { KeyStore } from "@sdk/account.js";

/**
 * localStorage-backed KeyStore for the SDK. It holds two kinds of values, neither of them secret:
 *  - cached Merkle-tree leaves (public one-time key hashes), so later unlocks are instant;
 *  - one-time-key high-water marks, which MUST persist: they stop this browser from ever reusing a key.
 * The recovery phrase is never written here (see vault.ts).
 */
const PREFIX = "qe/ks/";

export class LocalKeyStore implements KeyStore {
  get(key: string): string | null {
    return localStorage.getItem(PREFIX + key);
  }
  set(key: string, value: string): void {
    try {
      localStorage.setItem(PREFIX + key, value);
    } catch (e) {
      throw new Error(
        "Browser storage is full, so the one-time key counter could not be saved. Free some site storage and try again. " +
          String(e),
      );
    }
  }
}

export const keyStore = new LocalKeyStore();

/**
 * Runs `fn` while holding a lock shared by every tab of this site (Web Locks API), so two tabs can never reserve the
 * same one-time key. Browsers without Web Locks fall back to running directly (one tab is still safe).
 */
export function tabLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  return locks ? locks.request("anyonyx-one-time-keys", { mode: "exclusive" }, fn) : fn();
}
