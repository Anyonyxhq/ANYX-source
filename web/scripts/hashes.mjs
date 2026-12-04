// Writes dist/SHA256SUMS: the SHA-256 of every file the site serves, in `sha256sum` format. Anyone can fetch the
// files and compare, and a copy published elsewhere (a release, a post) makes a swapped file on the server visible.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const OUT = "SHA256SUMS";

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const lines = walk(dist)
  .map((p) => relative(dist, p).split("\\").join("/"))
  .filter((p) => p !== OUT)
  .sort()
  .map((p) => `${createHash("sha256").update(readFileSync(join(dist, p))).digest("hex")}  ${p}`);
writeFileSync(join(dist, OUT), lines.join("\n") + "\n");
console.log(`${OUT}: ${lines.length} files`);
