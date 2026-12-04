/**
 * Encrypted recovery-phrase vault in localStorage.
 * AES-256-GCM with a key from PBKDF2-SHA256 (600,000 iterations, 16-byte random salt), all through WebCrypto.
 */
const VAULT_KEY = "qe/vault/v1";
export const PBKDF2_ITERATIONS = 600_000;

interface VaultBlob {
  v: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string;
  iv: string;
  ct: string;
  createdAt: number;
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const enc = new TextEncoder();

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number) {
  const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export function hasVault(): boolean {
  return localStorage.getItem(VAULT_KEY) !== null;
}

export function vaultCreatedAt(): number | null {
  const raw = localStorage.getItem(VAULT_KEY);
  if (!raw) return null;
  try {
    return (JSON.parse(raw) as VaultBlob).createdAt;
  } catch {
    return null;
  }
}

export async function saveVault(phrase: string, passphrase: string): Promise<void> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(phrase)));
  const blob: VaultBlob = {
    v: 1,
    kdf: "PBKDF2-SHA256",
    iterations: PBKDF2_ITERATIONS,
    salt: b64(salt),
    iv: b64(iv),
    ct: b64(ct),
    createdAt: Date.now(),
  };
  localStorage.setItem(VAULT_KEY, JSON.stringify(blob));
}

export async function openVault(passphrase: string): Promise<string> {
  const raw = localStorage.getItem(VAULT_KEY);
  if (!raw) throw new Error("No account is saved in this browser.");
  const blob = JSON.parse(raw) as VaultBlob;
  // Every vault this app wrote uses PBKDF2_ITERATIONS. A lower count can only come from a tampered blob, which would
  // make the passphrase cheap to guess from a copy of the blob, so it is refused (as is an absurd count).
  if (!Number.isInteger(blob.iterations) || blob.iterations < PBKDF2_ITERATIONS || blob.iterations > 10_000_000) {
    throw new Error("The saved account in this browser is damaged or was changed. Restore it from your 24 words.");
  }
  const key = await deriveKey(passphrase, unb64(blob.salt), blob.iterations);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(blob.iv) as BufferSource }, key, unb64(blob.ct) as BufferSource);
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error("That passphrase does not unlock this account. Check it and try again.");
  }
}

export function removeVault(): void {
  localStorage.removeItem(VAULT_KEY);
}
