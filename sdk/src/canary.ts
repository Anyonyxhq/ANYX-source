/**
 * Quantum Canary: the nothing-up-my-sleeve (NUMS) secp256k1 address. Mirrors contracts/src/canary/QuantumCanary.sol.
 * x = SHA256(tag ‖ uint32 counter) for the first counter that gives a curve point; y = even square root.
 * Nobody knows the private key, so funds can only leave this address if secp256k1 is broken.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { u256 } from "./qwots.js";

export const CANARY_TAG = "QUANTUM-CANARY/secp256k1/v1";
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;

function modpow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

export function deriveCanary(tag = CANARY_TAG) {
  const tagBytes = new TextEncoder().encode(tag);
  for (let ctr = 0; ctr < 256; ctr++) {
    const c = new Uint8Array([(ctr >>> 24) & 255, (ctr >>> 16) & 255, (ctr >>> 8) & 255, ctr & 255]);
    const x = BigInt("0x" + bytesToHex(sha256(concatBytes(tagBytes, c))));
    if (x >= P) continue;
    const rhs = (((x * x) % P) * x + 7n) % P;
    let y = modpow(rhs, (P + 1n) / 4n, P);
    if ((y * y) % P !== rhs) continue;
    if (y & 1n) y = P - y;
    const address = ("0x" + bytesToHex(keccak_256(concatBytes(u256(x), u256(y))).slice(12))) as `0x${string}`;
    return { address, x, y, counter: ctr };
  }
  throw new Error("no point");
}

/** The canary on every EVM chain (same derivation, no chain id). */
export const CANARY_ADDRESS = "0xAc7d3B73Af3841dA7E70f753dc8DF6E19779bb08" as const;
