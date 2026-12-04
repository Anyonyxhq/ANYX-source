// Generates ML-DSA-44 / ML-DSA-65 (FIPS 204) and Falcon-512 test vectors with @noble/post-quantum
// (the copy already installed in sdk/node_modules) for the Stylus verifier spike.
//
//   node stylus/test/gen-vectors.mjs            -> writes stylus/test/vectors.json
//
// Every vector is { scheme, pk, msg, ctx, sig, expect } (hex). Valid vectors are cross-checked with
// noble's own verify before they are written; tampered vectors must be rejected by noble too.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const nm = join(here, "..", "..", "sdk", "node_modules");
const imp = (p) => import(pathToFileURL(join(nm, p)).href);
const { ml_dsa44, ml_dsa65 } = await imp("@noble/post-quantum/ml-dsa.js");
const { falcon512 } = await imp("@noble/post-quantum/falcon.js");
const { keccak_256 } = await imp("@noble/hashes/sha3.js");

const enc = new TextEncoder();
const hex = (b) => "0x" + Buffer.from(b).toString("hex");
const u256 = (n) => { const b = new Uint8Array(32); new DataView(b.buffer).setBigUint64(24, BigInt(n)); return b; };
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };

/** Proposed SDK derivation (domain-separated from QWOTS/sk, QWOTS/pub, QWOTS/kem/*):
 *  xi = keccak256("QWOTS/mldsa44/v1" ‖ master ‖ uint256 epoch);  (pk, sk) = ML-DSA-44.KeyGen_internal(xi) */
export function mldsaSeed(master, epoch, tag = "QWOTS/mldsa44/v1") {
  return keccak_256(cat(enc.encode(tag), master, u256(epoch)));
}

const flip = (b, i, bit = 1) => { const c = b.slice(); c[i] ^= bit; return c; };
const out = [];

function mldsaVectors(name, alg, tag, nKeys) {
  const L = alg.lengths;
  for (let k = 0; k < nKeys; k++) {
    const master = keccak_256(enc.encode(`spike-master-${k}`)); // test-only master secret, NOT a real seed
    const { publicKey: pk, secretKey: sk } = alg.keygen(mldsaSeed(master, 0, tag));
    const msgs = [
      keccak_256(enc.encode(`userOpHash-${k}`)), // 32-byte userOpHash, the real use case
      new Uint8Array(0),
      enc.encode("The quick brown fox jumps over the lazy dog " + "x".repeat(k * 37)),
    ];
    for (const [mi, msg] of msgs.entries()) {
      for (const ctx of [new Uint8Array(0), enc.encode("QWOTS/account/v2")]) {
        const sig = alg.sign(msg, sk, { context: ctx, extraEntropy: false });
        if (!alg.verify(sig, msg, pk, { context: ctx })) throw new Error("noble self-check failed");
        const base = { scheme: name, pk: hex(pk), msg: hex(msg), ctx: hex(ctx) };
        out.push({ ...base, sig: hex(sig), expect: true, note: `key${k} msg${mi} ctx${ctx.length}` });
        if (mi !== 0) continue;
        // Tampered variants (each must be rejected).
        const bad = [
          ["c_tilde bit", { sig: flip(sig, 0) }],
          ["z bit", { sig: flip(sig, L.signature >> 1, 0x10) }],
          ["hint byte", { sig: flip(sig, L.signature - 1, 0x01) }],
          ["hint last-index byte", { sig: flip(sig, L.signature - 2, 0x80) }],
          ["msg bit", { msg: flip(msg, 31) }],
          ["ctx changed", { ctx: ctx.length ? new Uint8Array(0) : enc.encode("x") }],
          ["pk t1 bit", { pk: flip(pk, 100) }],
          ["pk rho bit", { pk: flip(pk, 0) }],
          ["sig truncated", { sig: sig.slice(0, sig.length - 1) }],
          ["sig all-zero", { sig: new Uint8Array(sig.length) }],
        ];
        for (const [what, ch] of bad) {
          const v = { pk, msg, ctx, sig, ...ch };
          let nobleOk = false;
          try { nobleOk = alg.verify(v.sig, v.msg, v.pk, { context: v.ctx }); } catch { nobleOk = false; }
          if (nobleOk) throw new Error(`noble accepted tampered vector: ${what}`);
          out.push({ scheme: name, pk: hex(v.pk), msg: hex(v.msg), ctx: hex(v.ctx), sig: hex(v.sig), expect: false, note: `key${k} ${what}` });
        }
      }
    }
  }
}

mldsaVectors("ml-dsa-44", ml_dsa44, "QWOTS/mldsa44/v1", 3);
mldsaVectors("ml-dsa-65", ml_dsa65, "QWOTS/mldsa65/v1", 2);

// Falcon-512 (FN-DSA draft): a few vectors for the size comparison / future verifier.
for (let k = 0; k < 2; k++) {
  const seed = cat(keccak_256(enc.encode(`spike-falcon-${k}`)), keccak_256(enc.encode(`spike-falcon2-${k}`))).slice(0, 48);
  const { publicKey: pk, secretKey: sk } = falcon512.keygen(seed);
  const msg = keccak_256(enc.encode(`userOpHash-${k}`));
  const sig = falcon512.sign(msg, sk);
  if (!falcon512.verify(sig, msg, pk)) throw new Error("falcon self-check failed");
  out.push({ scheme: "falcon-512", pk: hex(pk), msg: hex(msg), ctx: "0x", sig: hex(sig), expect: true, note: `key${k}` });
  out.push({ scheme: "falcon-512", pk: hex(pk), msg: hex(flip(msg, 0)), ctx: "0x", sig: hex(sig), expect: false, note: `key${k} msg bit` });
}

const sizes = {
  "ml-dsa-44": { pk: ml_dsa44.lengths.publicKey, sig: ml_dsa44.lengths.signature },
  "ml-dsa-65": { pk: ml_dsa65.lengths.publicKey, sig: ml_dsa65.lengths.signature },
  "falcon-512": { pk: falcon512.lengths.publicKey, sigMax: falcon512.lengths.signature,
    sigObserved: out.filter((v) => v.scheme === "falcon-512" && v.expect).map((v) => (v.sig.length - 2) / 2) },
};
writeFileSync(join(here, "vectors.json"), JSON.stringify({ generator: "@noble/post-quantum 0.7.1", sizes, vectors: out }, null, 1));
console.log(JSON.stringify(sizes), "vectors:", out.length, "valid:", out.filter((v) => v.expect).length);
