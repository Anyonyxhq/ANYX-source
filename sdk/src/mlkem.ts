/**
 * Post-quantum sealed messages: ML-KEM-768 (FIPS 203) + AES-256-GCM. Used with QuantumMailbox.
 * The encapsulation key (1184 bytes) is published on-chain; the decapsulation key is derived from the master
 * secret and never leaves the device.
 */
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";

const enc = new TextEncoder();

export function kemKeysFromMaster(master: Uint8Array) {
  const seed = concatBytes(
    keccak_256(concatBytes(enc.encode("QWOTS/kem/0"), master)),
    keccak_256(concatBytes(enc.encode("QWOTS/kem/1"), master)),
  );
  return ml_kem768.keygen(seed); // { publicKey: 1184 B, secretKey: 2400 B }
}

async function aesKey(shared: Uint8Array, usage: KeyUsage) {
  return crypto.subtle.importKey("raw", shared as BufferSource, "AES-GCM", false, [usage]);
}

/** Seals `plaintext` to `recipientKey`. `aad` should bind sender and recipient addresses. */
export async function seal(recipientKey: Uint8Array, plaintext: Uint8Array, aad: Uint8Array) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(recipientKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad as BufferSource },
      await aesKey(sharedSecret, "encrypt"),
      plaintext as BufferSource,
    ),
  );
  return { kemCiphertext: cipherText, payload: concatBytes(iv, ct) };
}

export async function open(secretKey: Uint8Array, kemCiphertext: Uint8Array, payload: Uint8Array, aad: Uint8Array) {
  const shared = ml_kem768.decapsulate(kemCiphertext, secretKey);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: payload.subarray(0, 12) as BufferSource, additionalData: aad as BufferSource },
    await aesKey(shared, "decrypt"),
    payload.subarray(12) as BufferSource,
  );
  return new Uint8Array(pt);
}
