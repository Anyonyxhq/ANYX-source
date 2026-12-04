import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { P } from "../field.js";
import { DIGEST } from "../poseidon2.js";
import { commitment, MAX_VALUE, type Digest, type Note } from "../spend/note.js";
import { NATIVE_TOKEN, digestHex } from "../spend/pool.js";
import type { ShieldAddress, ShieldKeys } from "./keys.js";

/**
 * Note memos: how the owner of a new note learns its opening. Each output of a pool transaction carries one, sealed
 * to the recipient's ML-KEM-768 key, and the pool emits it next to the commitment.
 *
 *   memo      = kemCiphertext (1088) ‖ iv (12) ‖ AES-256-GCM(opening) (61)  → 1161 bytes
 *   opening   = version (1) ‖ rho (8 × u32) ‖ value (u64) ‖ token (u32)     → 45 bytes
 *   aad       = keccak256("ANYX/shield/memo/v1" ‖ chainId ‖ pool ‖ commitment)
 *   AES key   = keccak256("ANYX/shield/memo/key" ‖ ML-KEM shared secret)
 *
 * The recipient accepts a memo only if the opening, with its own owner key, recomputes the commitment it sits next
 * to. A memo is not proven by the circuit: a sender who sends garbage only loses what it sent. Memos for change and
 * dummy outputs are sealed to the sender itself, so every output looks the same on chain.
 */

const enc = new TextEncoder();
const VERSION = 1;
const KEM_CT = 1088;
const IV = 12;
const OPENING = 1 + 4 * DIGEST + 8 + 4;
export const MEMO_BYTES = KEM_CT + IV + OPENING + 16;

export interface MemoContext {
  chainId: bigint;
  pool: string; // address
}

function u256(x: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
}

function aad(ctx: MemoContext, cm: Digest): Uint8Array {
  return keccak_256(concatBytes(enc.encode("ANYX/shield/memo/v1"), u256(ctx.chainId), u256(BigInt(ctx.pool)), u256(BigInt(digestHex(cm)))));
}

async function aesKey(shared: Uint8Array, usage: KeyUsage) {
  const raw = keccak_256(concatBytes(enc.encode("ANYX/shield/memo/key"), shared));
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, [usage]);
}

function encodeOpening(n: Note): Uint8Array {
  const out = new Uint8Array(OPENING);
  const v = new DataView(out.buffer);
  out[0] = VERSION;
  n.rho.forEach((x, i) => v.setUint32(1 + 4 * i, x));
  v.setBigUint64(1 + 4 * DIGEST, n.value);
  v.setUint32(1 + 4 * DIGEST + 8, n.token);
  return out;
}

function decodeOpening(b: Uint8Array): { rho: Digest; value: bigint; token: number } | undefined {
  if (b.length !== OPENING || b[0] !== VERSION) return undefined;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const rho = Array.from({ length: DIGEST }, (_, i) => v.getUint32(1 + 4 * i));
  const value = v.getBigUint64(1 + 4 * DIGEST);
  const token = v.getUint32(1 + 4 * DIGEST + 8);
  // Hashing reduces its inputs mod p, so a non-canonical opening (token = p, rho ≥ p) can still match a real
  // commitment while the circuit refuses to spend it. Only canonical openings of the pool's token are notes.
  if (value > MAX_VALUE || token !== NATIVE_TOKEN || rho.some((x) => x >= P)) return undefined;
  return { rho, value, token };
}

/** Seals the opening of `note` (owned by `to`) for the pool transaction that creates it. */
export async function sealNote(to: ShieldAddress, note: Note, ctx: MemoContext): Promise<Uint8Array> {
  if (note.pk.some((x, i) => x !== to.pk[i])) throw new Error("the note is not owned by this address");
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(to.encapsulation);
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(ctx, commitment(note)) as BufferSource }, await aesKey(sharedSecret, "encrypt"), encodeOpening(note) as BufferSource),
  );
  return concatBytes(cipherText, iv, ct);
}

/**
 * Opens a memo found next to commitment `cm`. Returns the note if it belongs to `keys` and matches `cm` exactly,
 * otherwise undefined (most memos belong to someone else).
 */
export async function openNote(keys: ShieldKeys, memo: Uint8Array, cm: Digest, ctx: MemoContext): Promise<Note | undefined> {
  if (memo.length !== MEMO_BYTES) return undefined;
  // ML-KEM decapsulation never fails (implicit rejection); a memo for someone else fails at AES-GCM instead.
  const shared = ml_kem768.decapsulate(memo.subarray(0, KEM_CT), keys.viewing);
  let pt: Uint8Array;
  try {
    pt = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: memo.subarray(KEM_CT, KEM_CT + IV) as BufferSource, additionalData: aad(ctx, cm) as BufferSource },
        await aesKey(shared, "decrypt"),
        memo.subarray(KEM_CT + IV) as BufferSource,
      ),
    );
  } catch {
    return undefined;
  }
  const o = decodeOpening(pt);
  if (!o) return undefined;
  const note: Note = { pk: keys.pk, rho: o.rho, value: o.value, token: o.token };
  const again = commitment(note);
  return again.every((x, i) => x === cm[i]) ? note : undefined;
}
