// On-chain correctness + gas harness for the Stylus ML-DSA verifier. DEV NODE ONLY.
//
//   RPC=http://127.0.0.1:18547 V44=0x... V65=0x... node stylus/test/run-onchain.mjs
//
// 1. eth_call every ML-DSA vector in vectors.json against the matching verifier; compare with `expect`.
// 2. Sends real txs with the PUBLIC nitro dev-node key and reads the receipts (gasUsed, gasUsedForL1):
//    a. EOA -> Stylus verifier directly;
//    b. Solidity MLDSAHarness.measure (gas used by the inner STATICCALL, from an event);
//    c. MLDSAAccountSketch.validateA (pk from SSTORE2) and validateB (pk in calldata + hash check).
// Refuses to run on Elysium mainnet (chain 99901) or any chain other than the nitro dev chain (412346).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const viemPath = pathToFileURL(join(here, "..", "..", "sdk", "node_modules", "viem", "_esm", "index.js")).href;
const viemAcc = pathToFileURL(join(here, "..", "..", "sdk", "node_modules", "viem", "_esm", "accounts", "index.js")).href;
const { createPublicClient, createWalletClient, http, encodeFunctionData, decodeEventLog, defineChain } = await import(viemPath);
const { privateKeyToAccount } = await import(viemAcc);

const RPC = process.env.RPC ?? "http://127.0.0.1:18547";
const DEV_KEY = "0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659"; // public nitro --dev key
const V = { "ml-dsa-44": process.env.V44, "ml-dsa-65": process.env.V65, "fn-dsa-512": process.env.VF };

const rpc = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
};
const chainId = Number(await rpc("eth_chainId", []));
if (chainId !== 412346) throw new Error(`refusing to run on chain ${chainId}: dev node (412346) only`);
const chain = defineChain({ id: chainId, name: "nitro-dev", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(DEV_KEY) });

const verifierAbi = [{ type: "function", name: "verify", stateMutability: "view", inputs: [{ name: "pk", type: "bytes" }, { name: "msg_", type: "bytes" }, { name: "ctx", type: "bytes" }, { name: "sig", type: "bytes" }], outputs: [{ type: "bool" }] }];
const art = (f, c) => JSON.parse(readFileSync(join(here, "..", "harness", "out", f, `${c}.json`), "utf8"));
const H = art("MLDSAHarness.sol", "MLDSAHarness");
const A = art("MLDSAHarness.sol", "MLDSAAccountSketch");

const vectors = [
  ...JSON.parse(readFileSync(join(here, "vectors.json"), "utf8")).vectors.filter((v) => v.scheme.startsWith("ml-dsa")),
  ...JSON.parse(readFileSync(join(here, "falcon-vectors.json"), "utf8")).vectors, // fn-dsa 0.4 (cargo test in falcon-verifier)
  // NIST ACVP sigVer, external/pure (written by `ACVP_JSON=... cargo test --test acvp` in mldsa-verifier)
  ...["acvp-ml-dsa-44.json", "acvp-ml-dsa-65.json"].flatMap((f) => { try { return JSON.parse(readFileSync(join(here, f), "utf8")).vectors; } catch { return []; } }),
];
const SCHEMES = ["ml-dsa-44", "ml-dsa-65", "fn-dsa-512"];
const calldataGas = (hex) => { let g = 0; for (let i = 2; i < hex.length; i += 2) g += hex.slice(i, i + 2) === "00" ? 4 : 16; return g; };
const results = { chainId, rpc: RPC, verifiers: V, correctness: {}, gas: {} };

// ---- 1. correctness via eth_call -------------------------------------------------------------------
for (const scheme of SCHEMES) {
  if (!V[scheme]) continue;
  let pass = 0, fail = 0; const failures = [];
  for (const v of vectors.filter((x) => x.scheme === scheme)) {
    const data = encodeFunctionData({ abi: verifierAbi, functionName: "verify", args: [v.pk, v.msg, v.ctx, v.sig] });
    let got;
    try { got = BigInt(await rpc("eth_call", [{ to: V[scheme], data }, "latest"])) === 1n; } catch (e) { got = `revert: ${e.message.slice(0, 80)}`; }
    if (got === v.expect) pass++; else { fail++; failures.push({ note: v.note, expect: v.expect, got }); }
  }
  const acvp = vectors.filter((x) => x.scheme === scheme && x.note.startsWith("ACVP")).length;
  results.correctness[scheme] = { pass, fail, acvpCases: acvp, failures };
  console.log(`${scheme}: eth_call ${pass} pass, ${fail} fail (of which ${acvp} NIST ACVP cases)`);
}

// ---- 2. gas ------------------------------------------------------------------------------------------
async function send(tx) {
  const est = BigInt(await rpc("eth_estimateGas", [{ from: wallet.account.address, to: tx.to, data: tx.data }]));
  const hash = await wallet.sendTransaction({ ...tx, gas: (est * 3n) / 2n });
  await pub.waitForTransactionReceipt({ hash });
  const r = await rpc("eth_getTransactionReceipt", [hash]);
  return { hash, status: r.status, gasUsed: Number(r.gasUsed), gasUsedForL1: Number(r.gasUsedForL1 ?? 0), logs: r.logs };
}
const evGas = (abi, logs) => logs.map((l) => { try { return decodeEventLog({ abi, data: l.data, topics: l.topics }); } catch { return null; } }).filter(Boolean)[0]?.args;
async function deploy(a, args) {
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  return r.contractAddress;
}
// Calldata-only baseline: same bytes sent to an address without code. That covers intrinsic and calldata gas (L2 + L1 part).
const SINK = "0x000000000000000000000000000000000000dEaD";

for (const scheme of SCHEMES) {
  if (!V[scheme]) continue;
  const g = (results.gas[scheme] = {});
  const fal = scheme.startsWith("fn-dsa");
  // 32-byte userOpHash-like message with ctx "QWOTS/account/v2"
  const valid = vectors.find((x) => x.scheme === scheme && x.expect && (fal ? x.note === "key0 valid" : x.note.endsWith("msg0 ctx16")));
  const bad = vectors.find((x) => x.scheme === scheme && !x.expect && (fal ? x.note === "key0 sig bit" : x.note.includes("c_tilde bit") && x.ctx.length > 2));
  const zero = fal ? null : vectors.find((x) => x.scheme === scheme && !x.expect && x.note.includes("sig all-zero") && x.ctx.length > 2);
  const call = (v) => encodeFunctionData({ abi: verifierAbi, functionName: "verify", args: [v.pk, v.msg, v.ctx, v.sig] });

  g.pkBytes = (valid.pk.length - 2) / 2; g.sigBytes = (valid.sig.length - 2) / 2;
  g.calldataBytes = (call(valid).length - 2) / 2; g.calldataGas16_4 = calldataGas(call(valid));
  g.baselineSameCalldataToEOA = await send({ to: SINK, data: call(valid) });
  g.directValid = await send({ to: V[scheme], data: call(valid) });
  g.directTamperedCtilde = await send({ to: V[scheme], data: call(bad) });
  if (zero) g.directAllZeroSig = await send({ to: V[scheme], data: call(zero) });
  g.estimateGasDirect = Number(await rpc("eth_estimateGas", [{ to: V[scheme], data: call(valid), from: wallet.account.address }]));

  const harness = await deploy(H, [V[scheme]]);
  const m = await send({ to: harness, data: encodeFunctionData({ abi: H.abi, functionName: "measure", args: [valid.pk, valid.msg, valid.ctx, valid.sig] }) });
  g.solidityMeasure = { ...m, innerStaticcallGas: Number(evGas(H.abi, m.logs).gasUsed), ok: evGas(H.abi, m.logs).ok };
  // Warm second call in the same tx is not possible from outside; measure again for stability.
  const m2 = await send({ to: harness, data: encodeFunctionData({ abi: H.abi, functionName: "measure", args: [valid.pk, valid.msg, valid.ctx, valid.sig] }) });
  g.solidityMeasure2 = { gasUsed: m2.gasUsed, innerStaticcallGas: Number(evGas(H.abi, m2.logs).gasUsed) };

  const acct = await deploy(A, [V[scheme], valid.pk]);
  const a = await send({ to: acct, data: encodeFunctionData({ abi: A.abi, functionName: "validateA", args: [valid.msg, valid.sig] }) });
  const pkSig = valid.pk + valid.sig.slice(2);
  const b = await send({ to: acct, data: encodeFunctionData({ abi: A.abi, functionName: "validateB", args: [valid.msg, pkSig] }) });
  const aBad = await send({ to: acct, data: encodeFunctionData({ abi: A.abi, functionName: "validateA", args: [valid.msg, bad.sig] }) });
  g.accountSketch = {
    validateA: { gasUsed: a.gasUsed, gasUsedForL1: a.gasUsedForL1, innerGas: Number(evGas(A.abi, a.logs).gasUsed), ok: evGas(A.abi, a.logs).ok },
    validateB: { gasUsed: b.gasUsed, gasUsedForL1: b.gasUsedForL1, innerGas: Number(evGas(A.abi, b.logs).gasUsed), ok: evGas(A.abi, b.logs).ok },
    validateA_tampered: { gasUsed: aBad.gasUsed, innerGas: Number(evGas(A.abi, aBad.logs).gasUsed), ok: evGas(A.abi, aBad.logs).ok },
  };
  for (const k of ["baselineSameCalldataToEOA", "directValid", "directTamperedCtilde", "directAllZeroSig", "solidityMeasure"]) delete g[k]?.logs;
  console.log(scheme, JSON.stringify(g, null, 1));
}

// ---- 3. today's QWOTS verify on the same node (baseline) ---------------------------------------------
try {
  const q = JSON.parse(readFileSync(join(here, "qwots-vector.json"), "utf8")); // from qwots-vector.ts (real SDK signer)
  const Q = art("QWOTSHarness.sol", "QWOTSHarness");
  const qh = await deploy(Q, []);
  const r = await send({ to: qh, data: encodeFunctionData({ abi: Q.abi, functionName: "measure", args: [q.pubSeed, q.root, q.message, BigInt(q.leaf), q.body] }) });
  const ev = evGas(Q.abi, r.logs);
  results.gas.qwots = { bodyBytes: q.bodyBytes, txGasUsed: r.gasUsed, innerVerifyGas: Number(ev.gasUsed), ok: ev.ok };
  console.log("qwots", JSON.stringify(results.gas.qwots));
} catch (e) { console.log("qwots baseline skipped:", e.message.slice(0, 120)); }

writeFileSync(join(here, "onchain-results.json"), JSON.stringify(results, null, 1));
console.log("wrote stylus/test/onchain-results.json");
