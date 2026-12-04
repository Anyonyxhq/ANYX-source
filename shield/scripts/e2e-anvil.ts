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
import { foundry } from "viem/chains";
import { shieldKeysFromMaster, encodeShieldAddress, decodeShieldAddress } from "../src/wallet/keys.js";
import { ShieldScanner } from "../src/wallet/scanner.js";
import { buildDeposit, buildTransfer, buildWithdraw } from "../src/wallet/send.js";
import type { PoolTransaction } from "../src/spend/pool.js";

const RPC = process.argv[2] ?? "http://127.0.0.1:8560";
// anvil's public development mnemonic: its accounts are funded on a fresh local chain and must never be used anywhere else
const DEV_MNEMONIC = "test test test test test test test test test test test junk";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "contracts", "out-shield");
const artifact = (name: string) => JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), "utf8")) as { abi: Abi; bytecode: { object: Hex } };

const pub = createPublicClient({ chain: foundry, transport: http(RPC) });
const chainId = BigInt(await pub.getChainId());
if (chainId !== 31337n) throw new Error(`refusing to run on chain ${chainId}: this script is for a local chain only`);
const wallet = (addressIndex: number) => createWalletClient({ account: mnemonicToAccount(DEV_MNEMONIC, { addressIndex }), chain: foundry, transport: http(RPC) });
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
const vHash = await deployer.deployContract({ abi: V.abi, bytecode: V.bytecode.object, args: [airs] });
const verifier = (await pub.waitForTransactionReceipt({ hash: vHash })).contractAddress!;
const pHash = await deployer.deployContract({ abi: SP.abi, bytecode: SP.bytecode.object, args: [verifier, deployer.account.address, parseEther("100"), parseEther("1000")] });
const pool = (await pub.waitForTransactionReceipt({ hash: pHash })).contractAddress!;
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

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
