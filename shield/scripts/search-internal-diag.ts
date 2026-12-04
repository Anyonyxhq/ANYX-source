/**
 * Finds the Poseidon2 internal diagonal μ for BabyBear width 16.
 *
 * Candidates are drawn deterministically from keccak (sampleConstant with the label below, attempt a), and
 * the first one that passes is printed. The condition (sufficient, from Grassi–Rechberger–Schofnegger 2020,
 * as used for Poseidon/Poseidon2 parameters): for k = 1..2t the characteristic polynomial of M_I^k is
 * irreducible of degree t. That makes M_I invertible and excludes infinitely long invariant subspace trails.
 *
 * Run: npx tsx scripts/search-internal-diag.ts
 */
import { sampleConstant, WIDTH, ROUND_LABEL } from "../src/poseidon2.js";
import { charPoly, isIrreducible, matMul, type Mat } from "../src/polyfp.js";

export function internalMatrix(mu: number[]): Mat {
  return Array.from({ length: WIDTH }, (_, i) => Array.from({ length: WIDTH }, (_, j) => (i === j ? mu[i] : 1)));
}

export function passesSubspaceCheck(mu: number[], maxPower = 2 * WIDTH): boolean {
  const m = internalMatrix(mu);
  let mk = m;
  for (let k = 1; k <= maxPower; k++) {
    if (!isIrreducible(charPoly(mk), [2])) return false; // degree 16 = 2^4, only prime divisor 2
    mk = matMul(mk, m);
  }
  return true;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1].endsWith("search-internal-diag.ts")) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const mu = Array.from({ length: WIDTH }, (_, i) => sampleConstant(`${ROUND_LABEL}/diag`, attempt, i));
    const t0 = Date.now();
    const ok = passesSubspaceCheck(mu);
    console.log(`attempt ${attempt}: ${ok ? "PASS" : "fail"} (${Date.now() - t0} ms)`);
    if (ok) {
      console.log(JSON.stringify({ attempt, mu }));
      break;
    }
  }
}
