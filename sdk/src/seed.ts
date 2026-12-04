/**
 * 24-word recovery phrase → 32-byte master secret for QWOTS trees and ML-KEM keys.
 * master = keccak256("QWOTS/master" ‖ BIP-39 seed). The phrase never leaves the device.
 * Note: this is a BIP-39 *mnemonic* only. There is no BIP-32/secp256k1 derivation, so no elliptic-curve key exists.
 */
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";

export const newMnemonic = (): string => generateMnemonic(wordlist, 256);
export const isValidMnemonic = (m: string): boolean => validateMnemonic(m.trim().toLowerCase(), wordlist);

export function masterFromMnemonic(mnemonic: string, passphrase = ""): Uint8Array {
  const m = mnemonic.trim().toLowerCase().split(/\s+/).join(" ");
  if (!validateMnemonic(m, wordlist)) throw new Error("invalid recovery phrase");
  const seed = mnemonicToSeedSync(m, passphrase);
  return keccak_256(concatBytes(new TextEncoder().encode("QWOTS/master"), seed));
}

/**
 * Independent master for a session (agent) tree: same phrase, different label.
 * Anyone who has the phrase can rebuild every session tree, so if the phrase leaks, move the account to a NEW
 * phrase (guardian recovery, or `rotateKey` to a tree from a fresh phrase). Rotating or recovering bumps the
 * account's epoch, which revokes every session added before it; add new sessions from the new phrase.
 */
export function sessionMaster(master: Uint8Array, label: string): Uint8Array {
  return keccak_256(concatBytes(new TextEncoder().encode("QWOTS/session/" + label), master));
}
