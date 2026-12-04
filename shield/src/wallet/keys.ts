import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { P } from "../field.js";
import { DIGEST } from "../poseidon2.js";
import { ownerKey, packDigest, unpackDigest, type Digest } from "../spend/note.js";

/**
 * Shielded keys, derived from the account's master secret (the 24 words) under their own domain, so they are
 * independent of the account's signing keys and of its mailbox key.
 *
 *   spend key    sk  8 field elements: spends notes. Never leaves the device.
 *   owner key    pk  = H(sk ‖ 1): goes into every note the wallet owns.
 *   viewing key      ML-KEM-768 secret key: opens incoming note memos. It can see notes, not spend them.
 *   address          pk ‖ ML-KEM-768 encapsulation key: what a sender needs to pay this wallet privately.
 */

const enc = new TextEncoder();
const EK_BYTES = 1184;
const ADDRESS_PREFIX = "anyxs1";

export interface ShieldKeys {
  sk: Digest;
  pk: Digest;
  viewing: Uint8Array; // ML-KEM-768 secret key, 2400 bytes
  encapsulation: Uint8Array; // ML-KEM-768 public key, 1184 bytes
}

export interface ShieldAddress {
  pk: Digest;
  encapsulation: Uint8Array;
}

/** 8 uniform field elements from a seed, by rejection sampling 31-bit words of a keccak stream. */
function seedToDigest(seed: Uint8Array): Digest {
  const out: number[] = [];
  for (let ctr = 0; out.length < DIGEST; ctr++) {
    const block = keccak_256(concatBytes(seed, new Uint8Array([ctr >>> 24, ctr >>> 16, ctr >>> 8, ctr])));
    for (let i = 0; i + 4 <= block.length && out.length < DIGEST; i += 4) {
      const v = ((block[i] << 24) | (block[i + 1] << 16) | (block[i + 2] << 8) | block[i + 3]) >>> 1;
      if (v < P) out.push(v);
    }
  }
  return out;
}

export function shieldKeysFromMaster(master: Uint8Array): ShieldKeys {
  if (master.length < 32) throw new Error("master secret too short");
  const sk = seedToDigest(keccak_256(concatBytes(enc.encode("ANYX/shield/v1/spend"), master)));
  const kemSeed = concatBytes(
    keccak_256(concatBytes(enc.encode("ANYX/shield/v1/kem/0"), master)),
    keccak_256(concatBytes(enc.encode("ANYX/shield/v1/kem/1"), master)),
  );
  const { publicKey, secretKey } = ml_kem768.keygen(kemSeed);
  return { sk, pk: ownerKey(sk), viewing: secretKey, encapsulation: publicKey };
}

// ───────────────────────────── address encoding ─────────────────────────────

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = i + 1 >= bytes.length ? 2 : i + 2 >= bytes.length ? 3 : 4;
    for (let k = 0; k < chars; k++) s += B64[(n >>> (18 - 6 * k)) & 63];
  }
  return s;
}

function unb64url(s: string): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of s) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error("invalid character in shielded address");
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

const checksum = (body: Uint8Array) => keccak_256(concatBytes(enc.encode(ADDRESS_PREFIX), body)).subarray(0, 4);

/** "anyxs1" + base64url(pk (32 bytes) ‖ encapsulation key (1184 bytes) ‖ 4-byte keccak checksum). */
export function encodeShieldAddress(a: ShieldAddress): string {
  if (a.encapsulation.length !== EK_BYTES) throw new Error("encapsulation key must be 1184 bytes");
  const pk = new Uint8Array(32);
  let x = packDigest(a.pk);
  for (let i = 31; i >= 0; i--, x >>= 8n) pk[i] = Number(x & 0xffn);
  const body = concatBytes(pk, a.encapsulation);
  return ADDRESS_PREFIX + b64url(concatBytes(body, checksum(body)));
}

export function decodeShieldAddress(s: string): ShieldAddress {
  if (!s.startsWith(ADDRESS_PREFIX)) throw new Error("not a shielded address");
  const raw = unb64url(s.slice(ADDRESS_PREFIX.length));
  if (raw.length !== 32 + EK_BYTES + 4) throw new Error("shielded address has the wrong length");
  const body = raw.subarray(0, 32 + EK_BYTES);
  const sum = checksum(body);
  if (sum.some((b, i) => b !== raw[32 + EK_BYTES + i])) throw new Error("shielded address checksum does not match");
  let x = 0n;
  for (const b of body.subarray(0, 32)) x = (x << 8n) | BigInt(b);
  return { pk: unpackDigest(x), encapsulation: body.slice(32) };
}
