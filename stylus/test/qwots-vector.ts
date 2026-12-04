// Produces one QWOTS (v1) signature with the real SDK code (sdk/src/qwots.ts, read-only import) so the
// QWOTS verify can be measured on the same dev node as the Stylus verifiers.
//   npx --prefix ../sdk tsx stylus/test/qwots-vector.ts   -> stylus/test/qwots-vector.json
import { writeFileSync } from "node:fs";
import { keccak_256 } from "../../sdk/node_modules/@noble/hashes/sha3.js";
import { generateTree, rootOf, signBody, toHex } from "../../sdk/src/qwots.ts";

const master = keccak_256(new TextEncoder().encode("spike-qwots-master")); // test-only
const t = generateTree(master, 0, 10);
const leaf = 7;
const message = keccak_256(new TextEncoder().encode("userOpHash-0"));
const body = signBody(t, leaf, message);
writeFileSync(new URL("./qwots-vector.json", import.meta.url), JSON.stringify({
  pubSeed: toHex(t.pubSeed), root: toHex(rootOf(t)), leaf, message: toHex(message), body: toHex(body), bodyBytes: body.length,
}, null, 1));
console.log("QWOTS body bytes:", body.length);
