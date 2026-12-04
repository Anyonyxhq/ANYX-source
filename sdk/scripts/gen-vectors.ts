/** Writes contracts/test/vectors/qwots.json: TS-generated keys and signatures that the Solidity verifier must accept. */
import { writeFileSync, mkdirSync } from "node:fs";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { generateTree, rootOf, signBody, toHex } from "../src/qwots.js";

const enc = new TextEncoder();
const out: any = { trees: [] };

function vectorTree(name: string, epoch: number, height: number, leaves: number[]) {
  const master = keccak_256(enc.encode(name));
  const t0 = Date.now();
  const t = generateTree(master, epoch, height);
  const ms = Date.now() - t0;
  const sigs = leaves.map((leaf) => {
    const message = keccak_256(enc.encode(`vector-${name}-${leaf}`));
    return { leaf, message: toHex(message), body: toHex(signBody(t, leaf, message)) };
  });
  console.log(`${name} h=${height}: ${ms} ms`);
  return { name, epoch, height, pubSeed: toHex(t.pubSeed), root: toHex(rootOf(t)), sigs };
}

out.trees.push(vectorTree("alice", 0, 4, [0, 7, 15]));
out.trees.push(vectorTree("vector-master", 0, 10, [0, 513, 1023]));
mkdirSync("../contracts/test/vectors", { recursive: true });
writeFileSync("../contracts/test/vectors/qwots.json", JSON.stringify(out, null, 2));
console.log("wrote contracts/test/vectors/qwots.json");
