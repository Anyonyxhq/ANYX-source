/**
 * End-to-end run of the shielded pool on a local chain: real contracts, real proofs, wallets that learn everything
 * from the pool's events.
 *
 *   anvil --port 8560 &                    (any empty local chain; never a public one)
 *   cd contracts && FOUNDRY_PROFILE=shield forge build
 *   cd shield && npx tsx scripts/e2e-anvil.ts [rpc]
 *
 *   1  Alice deposits 1 HYPE from a plain address
 *   2  Alice pays Bob 0.4 HYPE privately; a relayer submits it and earns 0.001 HYPE
 *   3  Bob, who only has his 24 words, finds the note by scanning and withdraws 0.3 HYPE to a fresh address
 *   4  a transaction proven on an old root is refused, then succeeds when proven again
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, http, parseEther, formatEther, type Hex, type Address, type Abi } from "viem";
import { privateKeyToAccount, generatePrivateKey, mnemonicToAccount } from "viem/accounts";
import { defineChain } from "viem";
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { shieldKeysFromMaster, encodeShieldAddress, decodeShieldAddress } from "../src/wallet/keys.js";
import { ShieldScanner } from "../src/wallet/scanner.js";
import { buildDeposit, buildTransfer, buildWithdraw } from "../src/wallet/send.js";
import type { PoolTransaction } from "../src/spend/pool.js";
import { sendViaRelayer, submitToRelayer, relayerQuote } from "../src/wallet/relay.js";

const RPC = process.argv[2] ?? "http://127.0.0.1:8560";
// anvil's public development mnemonic: its accounts are funded on a fresh local chain and must never be used anywhere else
const DEV_MNEMONIC = "test test test test test test test test test test test junk";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "contracts", "out-shield");
const artifact = (name: string) => JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), "utf8")) as { abi: Abi; bytecode: { object: Hex } };

if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(RPC)) throw new Error(`refusing ${RPC}: this script runs only against a local chain`);
const id = Number(await createPublicClient({ transport: http(RPC) }).getChainId());
const chain = defineChain({ id, name: "local", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const chainId = BigInt(id);
const wallet = (addressIndex: number) => createWalletClient({ account: mnemonicToAccount(DEV_MNEMONIC, { addressIndex }), chain, transport: http(RPC) });
const deployer = wallet(0);
const alicePayer = wallet(1);
const relayer = wallet(2);

let passed = 0;
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  ok ? passed++ : failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

// ───────────── deploy ─────────────
const V = artifact("SpendVerifier");
const SP = artifact("ShieldPool");
// each evaluator is its own deployment (the verifier pins them by code hash), then the verifier, then the pool
const airs: Address[] = [];
for (let i = 0; ; i++) {
  let art;
  try {
    art = artifact(`SpendAirEval${i}`);
  } catch {
    break;
  }
  const h = await deployer.deployContract({ abi: art.abi, bytecode: art.bytecode.object, args: [] });
  airs.push((await pub.waitForTransactionReceipt({ hash: h })).contractAddress!);
}
// the pool creates its verifier from the evaluators; the verifier refuses any that are not this circuit's code
const pHash = await deployer.deployContract({ abi: SP.abi, bytecode: SP.bytecode.object, args: [airs, deployer.account.address, parseEther("100"), parseEther("1000")] });
const pool = (await pub.waitForTransactionReceipt({ hash: pHash })).contractAddress!;
const verifier = (await pub.readContract({ address: pool, abi: SP.abi, functionName: "verifier" })) as Address;
void V;
console.log(`verifier ${verifier}\npool     ${pool}`);
const ctx = { chainId, pool };

// ───────────── wallets: each knows only its own master secret ─────────────
const alice = new ShieldScanner(shieldKeysFromMaster(new Uint8Array(randomBytes(64))), ctx);
const bob = new ShieldScanner(shieldKeysFromMaster(new Uint8Array(randomBytes(64))), ctx);
const bobAddress = encodeShieldAddress({ pk: bob.keys.pk, encapsulation: bob.keys.encapsulation });

const read = (fn: string) => pub.readContract({ address: pool, abi: SP.abi, functionName: fn }) as Promise<unknown>;

async function sync(s: ShieldScanner): Promise<void> {
  const cms = await pub.getContractEvents({ address: pool, abi: SP.abi, eventName: "Commitment", fromBlock: 0n });
  await s.addCommitments(cms.map((l) => { const a = l.args as { index: bigint; commitment: Hex; memo: Hex }; return { index: Number(a.index), commitment: a.commitment, memo: Buffer.from(a.memo.slice(2), "hex") }; }));
  const nfs = await pub.getContractEvents({ address: pool, abi: SP.abi, eventName: "Nullified", fromBlock: 0n });
  s.addNullifiers(nfs.map((l) => (l.args as { nullifier: Hex }).nullifier));
  if (!s.inSync((await read("root")) as Hex)) throw new Error("scanner mirror does not match the pool root");
}

const asArgs = (t: PoolTransaction) => [
  {
    root: t.root as Hex,
    nullifiers: t.nullifiers as [Hex, Hex],
    commitments: t.commitments as [Hex, Hex],
    newRoot: t.newRoot as Hex,
    withdrawal: t.withdrawal,
    recipient: t.recipient as Address,
    relayer: t.relayer as Address,
    fee: t.fee,
    memo1: t.memo1 as Hex,
    memo2: t.memo2 as Hex,
  },
  t.proof as Hex,
] as const;

async function submit(by: ReturnType<typeof wallet>, t: PoolTransaction): Promise<{ ok: boolean; gas: bigint; cost: bigint; error?: string }> {
  try {
    const hash = await by.writeContract({ address: pool, abi: SP.abi, functionName: "transact", args: asArgs(t), value: t.deposit, gas: 15_000_000n });
    const r = await pub.waitForTransactionReceipt({ hash });
    return { ok: r.status === "success", gas: r.gasUsed, cost: r.gasUsed * r.effectiveGasPrice };
  } catch (e) {
    return { ok: false, gas: 0n, cost: 0n, error: (e as Error).message.split("\n")[0] };
  }
}

const timed = async <T>(f: () => Promise<T>) => { const t0 = performance.now(); const v = await f(); return { v, s: ((performance.now() - t0) / 1000).toFixed(1) }; };
const units = (u: bigint) => formatEther(u * 10n ** 9n);

// 1. deposit
await sync(alice);
const d = await timed(() => buildDeposit(alice, parseEther("1")));
const r1 = await submit(alicePayer, d.v);
await sync(alice);
check("deposit 1 HYPE", r1.ok && alice.balance() === 10n ** 9n, `prove ${d.s} s, gas ${r1.gas}, Alice shielded ${units(alice.balance())} HYPE${r1.error ? " " + r1.error : ""}`);

// 2. private transfer to Bob's shielded address, submitted by the relayer
const fee = parseEther("0.001");
const relayerBefore = await pub.getBalance({ address: relayer.account.address });
const tr = await timed(() => buildTransfer(alice, decodeShieldAddress(bobAddress), parseEther("0.4"), { relayer: relayer.account.address, fee }));
const r2 = await submit(relayer, tr.v);
await sync(alice);
await sync(bob);
const relayerAfter = await pub.getBalance({ address: relayer.account.address });
check("private transfer 0.4 HYPE to Bob", r2.ok, `prove ${tr.s} s, gas ${r2.gas}`);
check("Alice keeps 0.599 HYPE change", alice.balance() === parseEther("0.599") / 10n ** 9n, `${units(alice.balance())} HYPE`);
check("Bob finds the note by scanning", bob.balance() === parseEther("0.4") / 10n ** 9n, `${units(bob.balance())} HYPE`);
check("the pool pays the relayer its fee", relayerAfter - relayerBefore + r2.cost === fee, `fee ${formatEther(fee)} HYPE, gas it paid ${formatEther(r2.cost)} HYPE`);

// 3. Bob withdraws to a fresh public address
const fresh = privateKeyToAccount(generatePrivateKey()).address;
const w = await timed(() => buildWithdraw(bob, fresh, parseEther("0.3"), { relayer: relayer.account.address, fee }));
const r3 = await submit(relayer, w.v);
await sync(bob);
const got = await pub.getBalance({ address: fresh });
check("Bob withdraws 0.3 HYPE to a fresh address", r3.ok && got === parseEther("0.3"), `prove ${w.s} s, gas ${r3.gas}, received ${formatEther(got)} HYPE`);
check("Bob keeps 0.099 HYPE change", bob.balance() === parseEther("0.099") / 10n ** 9n, `${units(bob.balance())} HYPE`);
check("the pool holds exactly the unspent notes", (await pub.getBalance({ address: pool })) === parseEther("0.698"), formatEther(await pub.getBalance({ address: pool })));

// 4. a proof on an old root is refused; proving again on the new root works
await sync(alice);
const stale = await buildTransfer(alice, decodeShieldAddress(bobAddress), parseEther("0.1"), { relayer: relayer.account.address, fee });
const other = await buildDeposit(bob, parseEther("0.05"));
const r4 = await submit(deployer, other);
check("someone else's transaction lands first", r4.ok);
const r5 = await submit(relayer, stale);
check("the stale proof is refused", !r5.ok, r5.error ?? "");
await sync(alice);
const again = await buildTransfer(alice, decodeShieldAddress(bobAddress), parseEther("0.1"), { relayer: relayer.account.address, fee });
const r6 = await submit(relayer, again);
await sync(bob);
check("proven again on the new root, it lands", r6.ok && bob.balance() === parseEther("0.249") / 10n ** 9n, `Bob ${units(bob.balance())} HYPE`);

// ───────────── 5. through the real relayer server ─────────────
const relayerAccount = mnemonicToAccount(DEV_MNEMONIC, { addressIndex: 3 });
const relayerKey = ("0x" + Buffer.from(relayerAccount.getHdKey().privateKey!).toString("hex")) as Hex;
const tmp = mkdtempSync(join(tmpdir(), "anyx-shield-"));
const depFile = join(tmp, "deployment.json");
writeFileSync(depFile, JSON.stringify({ chainId: id, factory: "0x0000000000000000000000000000000000000000", feeCollector: "0x0000000000000000000000000000000000000000" }));
const RELAYER_URL = "http://127.0.0.1:8791";
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const proc = spawn(process.execPath, [join(repo, "sdk", "node_modules", "tsx", "dist", "cli.mjs"), join(repo, "relayer", "src", "server.ts")], {
  env: { ...process.env, RELAYER_PRIVATE_KEY: relayerKey, RPC_URL: RPC, PORT: "8791", DEPLOYMENT: depFile, SHIELD_POOL: pool, RATE_PER_MIN: "600" },
  stdio: ["ignore", "pipe", "pipe"],
});
let relayerLog = "";
proc.stdout.on("data", (d) => (relayerLog += d));
proc.stderr.on("data", (d) => (relayerLog += d));
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${RELAYER_URL}/v1/health`)).ok) break;
    } catch {}
    if (i > 60) throw new Error("relayer did not start:\n" + relayerLog);
    await new Promise((r) => setTimeout(r, 500));
  }
  const health = (await (await fetch(`${RELAYER_URL}/v1/health`)).json()) as { shieldPool: string };
  check("relayer serves this pool", health.shieldPool?.toLowerCase() === pool.toLowerCase());
  const q = await relayerQuote(RELAYER_URL);
  check("relayer quotes a fee that covers gas", q.fee > 0n && q.fee % 10n ** 9n === 0n, `${formatEther(q.fee)} HYPE`);

  const viaRelayer = (s: ShieldScanner, build: (relay: { relayer: string; fee: bigint }) => Promise<PoolTransaction>) =>
    sendViaRelayer({ url: RELAYER_URL, pool, scanner: s, sync: () => sync(s), build, maxFee: parseEther("0.05") });

  // a plain private transfer through the relayer; the relayer must not lose money on it
  const relBefore = await pub.getBalance({ address: relayerAccount.address });
  await sync(alice);
  const aliceBefore = alice.balance();
  const s1 = await viaRelayer(bob, (relay) => buildTransfer(bob, { pk: alice.keys.pk, encapsulation: alice.keys.encapsulation }, parseEther("0.05"), relay));
  await sync(alice);
  const relAfter = await pub.getBalance({ address: relayerAccount.address });
  check("Bob pays Alice 0.05 HYPE through the relayer", alice.balance() - aliceBefore === parseEther("0.05") / 10n ** 9n, `tx ${(s1.txHash ?? "").slice(0, 12)}…`);
  check("the relayer does not lose money", relAfter >= relBefore, `net ${formatEther(relAfter - relBefore)} HYPE`);

  // refusals, and the queue keeps working after them
  await sync(alice);
  const cheap = await buildTransfer(alice, { pk: bob.keys.pk, encapsulation: bob.keys.encapsulation }, parseEther("0.01"), { relayer: relayerAccount.address, fee: 10n ** 9n });
  const refusedCheap = await submitToRelayer(RELAYER_URL, cheap).then(() => "", (e: Error) => e.message);
  check("a fee far below the quote is refused before simulation", /below the quote/.test(refusedCheap), refusedCheap.slice(0, 90));
  // a fee that clears the quick check (gas price × 10.5M) but not this transaction's gas limit at that price
  const { gasPrice } = (await (await fetch(`${RELAYER_URL}/v1/shield/quote`)).json()) as { gasPrice: string };
  const near = ((BigInt(gasPrice) * 10_600_000n + 10n ** 9n - 1n) / 10n ** 9n) * 10n ** 9n;
  const short = await buildTransfer(alice, { pk: bob.keys.pk, encapsulation: bob.keys.encapsulation }, parseEther("0.01"), { relayer: relayerAccount.address, fee: near });
  const refusedShort = await submitToRelayer(RELAYER_URL, short).then(() => "", (e: Error) => e.message);
  check("a fee below the transaction's whole gas limit is refused", /does not cover the gas/.test(refusedShort), refusedShort.slice(0, 110));
  const other = await buildTransfer(alice, { pk: bob.keys.pk, encapsulation: bob.keys.encapsulation }, parseEther("0.01"), { relayer: deployer.account.address, fee: q.fee });
  const refusedOther = await submitToRelayer(RELAYER_URL, other).then(() => "", (e: Error) => e.message);
  check("a transaction naming another relayer is refused", /must name this relayer/.test(refusedOther));
  const dep = await buildDeposit(alice, parseEther("0.01"));
  const refusedDep = await submitToRelayer(RELAYER_URL, dep).then(() => "", (e: Error) => e.message);
  check("a deposit is not relayed", /deposits are sent by the depositor/.test(refusedDep));

  // two wallets at once: one lands, the other is told its root is stale, proves again and lands too
  await Promise.all([sync(alice), sync(bob)]);
  const aBefore = alice.balance();
  const bBefore = bob.balance();
  const [ra, rb] = await Promise.all([
    viaRelayer(alice, (relay) => buildTransfer(alice, { pk: bob.keys.pk, encapsulation: bob.keys.encapsulation }, parseEther("0.02"), relay)),
    viaRelayer(bob, (relay) => buildTransfer(bob, { pk: alice.keys.pk, encapsulation: alice.keys.encapsulation }, parseEther("0.03"), relay)),
  ]);
  await Promise.all([sync(alice), sync(bob)]);
  check("two transfers at once both land", ra.attempts + rb.attempts >= 3, `attempts ${ra.attempts} + ${rb.attempts}`);
  const u = (wei: bigint) => wei / 10n ** 9n;
  check("Alice: −0.02 − fee + 0.03, exactly", alice.balance() === aBefore - u(parseEther("0.02") + ra.fee) + u(parseEther("0.03")), `${units(aBefore)} → ${units(alice.balance())} HYPE`);
  check("Bob: −0.03 − fee + 0.02, exactly", bob.balance() === bBefore - u(parseEther("0.03") + rb.fee) + u(parseEther("0.02")), `${units(bBefore)} → ${units(bob.balance())} HYPE`);

  // the wallet refuses a relayer that asks more than the user's limit, before proving anything
  const tooDear = await sendViaRelayer({ url: RELAYER_URL, pool, scanner: alice, sync: () => sync(alice), build: (relay) => buildTransfer(alice, { pk: bob.keys.pk, encapsulation: bob.keys.encapsulation }, parseEther("0.01"), relay), maxFee: 1n }).then(() => "", (e: Error) => e.message);
  check("a fee above the user's limit is refused by the wallet", /above your limit/.test(tooDear));

  // the attack from the review: withdraw to a recipient that refuses HYPE. The transaction must still land, the
  // relayer must be paid, and the amount is owed to the recipient instead of reverting everything.
  const refuser = privateKeyToAccount(generatePrivateKey()).address;
  await pub.request({ method: "anvil_setCode" as any, params: [refuser, "0x5f5ffd"] as any }); // PUSH0 PUSH0 REVERT
  const relBefore2 = await pub.getBalance({ address: relayerAccount.address });
  const rr = await viaRelayer(bob, (relay) => buildWithdraw(bob, refuser, parseEther("0.02"), relay));
  const owedNow = (await pub.readContract({ address: pool, abi: SP.abi, functionName: "owed", args: [refuser] })) as bigint;
  const relAfter2 = await pub.getBalance({ address: relayerAccount.address });
  check("a recipient that refuses HYPE cannot fail the transaction", rr.txHash !== null && owedNow === parseEther("0.02"), `owed ${formatEther(owedNow)} HYPE`);
  check("and the relayer is still paid, net of gas", relAfter2 >= relBefore2, `net ${formatEther(relAfter2 - relBefore2)} HYPE`);

  // a withdrawal through the relayer
  const dest = privateKeyToAccount(generatePrivateKey()).address;
  await viaRelayer(alice, (relay) => buildWithdraw(alice, dest, parseEther("0.1"), relay));
  check("Alice withdraws 0.1 HYPE through the relayer", (await pub.getBalance({ address: dest })) === parseEther("0.1"));
  await Promise.all([sync(alice), sync(bob)]);
  const poolBal = await pub.getBalance({ address: pool });
  const notes = (alice.balance() + bob.balance()) * 10n ** 9n;
  const shielded = (await pub.readContract({ address: pool, abi: SP.abi, functionName: "shielded" })) as bigint;
  check("the pool holds exactly the unspent notes plus what is owed", poolBal === notes + owedNow && shielded === notes, `pool ${formatEther(poolBal)} = notes ${formatEther(notes)} + owed ${formatEther(owedNow)} HYPE`);
} finally {
  proc.kill();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) console.log("relayer log:\n" + relayerLog.split("\n").slice(-15).join("\n"));
process.exit(failed ? 1 : 0);
