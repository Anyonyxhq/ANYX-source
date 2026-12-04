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
 * same one-time key. Without Web Locks nothing stops two tabs, so this refuses rather than risk a key signed twice.
 */
export function tabLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return Promise.reject(new Error(NO_WEB_LOCKS));
  return locks.request("anyonyx-one-time-keys", { mode: "exclusive" }, fn);
}

export const NO_WEB_LOCKS =
  "This browser cannot lock across tabs (Web Locks), so it could sign one one-time key twice. Use a current version of Chrome, Edge, Firefox or Safari.";

/**
 * Asks the browser not to clear this site's storage under pressure: it holds the one-time key counters. Best effort;
 * if storage is cleared anyway, the next signature skips ahead past any key that may have been used.
 */
export function keepStorage(): void {
  navigator.storage?.persist?.().catch(() => undefined);
}
