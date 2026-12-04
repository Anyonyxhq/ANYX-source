import { randomDigest, type Note } from "../spend/note.js";
import type { InputWitness } from "../spend/air.js";
import { NATIVE_TOKEN, dummyInput, provePoolTransaction, toUnits, type PoolTransaction } from "../spend/pool.js";
import { sealNote } from "./memo.js";
import type { ShieldAddress } from "./keys.js";
import type { OwnedNote, ShieldScanner } from "./scanner.js";

/**
 * Builds and proves ShieldPool transactions for one wallet. The scanner must be in step with the pool's current
 * root (ShieldScanner.inSync), because each proof is valid only on that root.
 *
 *   deposit   msg.value → a note to yourself (or to another shielded address)
 *   transfer  up to two of your notes → a note to the recipient + change to yourself; the relayer fee leaves the pool
 *   withdraw  up to two of your notes → HYPE to a public address + change to yourself
 *
 * Every output carries a memo, change and zero notes included, so all transactions look alike on chain.
 */

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const UNIT_WEI = 10n ** 9n;

export interface Relay {
  relayer: string;
  fee: bigint; // wei
}

const noteTo = (to: ShieldAddress, value: bigint): Note => ({ pk: to.pk, rho: randomDigest(), value, token: NATIVE_TOKEN });

/** Picks one note that covers `need` units, else the two largest if together they do. */
export function selectNotes(unspent: OwnedNote[], need: bigint): OwnedNote[] {
  const sorted = [...unspent].sort((a, b) => (b.note.value > a.note.value ? 1 : -1));
  const single = [...sorted].reverse().find((o) => o.note.value >= need);
  if (single) return [single];
  if (sorted.length >= 2 && sorted[0].note.value + sorted[1].note.value >= need) return [sorted[0], sorted[1]];
  const total = sorted.reduce((s, o) => s + o.note.value, 0n);
  if (total >= need) throw new Error("this amount needs more than two notes: merge your notes first (send to your own shielded address)");
  throw new Error("not enough shielded balance");
}

function inputsFor(scanner: ShieldScanner, notes: OwnedNote[]): [InputWitness, InputWitness] {
  const real = notes.map((o): InputWitness => ({ real: true, sk: scanner.keys.sk, note: o.note, path: scanner.tree.path(o.index) }));
  while (real.length < 2) real.push(dummyInput());
  return [real[0], real[1]];
}

const self = (s: ShieldScanner): ShieldAddress => ({ pk: s.keys.pk, encapsulation: s.keys.encapsulation });

async function finish(
  scanner: ShieldScanner,
  inputs: [InputWitness, InputWitness],
  outs: [{ to: ShieldAddress; note: Note }, { to: ShieldAddress; note: Note }],
  amounts: { deposit: bigint; withdrawal: bigint },
  recipient: string,
  relay: Relay,
): Promise<PoolTransaction> {
  const memo1 = await sealNote(outs[0].to, outs[0].note, scanner.ctx);
  const memo2 = await sealNote(outs[1].to, outs[1].note, scanner.ctx);
  return provePoolTransaction(scanner.tree, inputs, [{ note: outs[0].note }, { note: outs[1].note }], amounts, {
    chainId: scanner.ctx.chainId,
    pool: scanner.ctx.pool,
    recipient,
    relayer: relay.relayer,
    fee: relay.fee,
    memo1,
    memo2,
  });
}

/** Deposit `amount` wei (sent as msg.value by whoever submits) into a note for `to` (default: yourself). */
export async function buildDeposit(scanner: ShieldScanner, amount: bigint, to?: ShieldAddress): Promise<PoolTransaction> {
  const units = toUnits(amount);
  if (units === 0n) throw new Error("deposit must be more than zero");
  const me = self(scanner);
  const owner = to ?? me;
  return finish(scanner, [dummyInput(), dummyInput()], [{ to: owner, note: noteTo(owner, units) }, { to: me, note: noteTo(me, 0n) }], { deposit: amount, withdrawal: 0n }, ZERO_ADDRESS, { relayer: ZERO_ADDRESS, fee: 0n });
}

/** Pay `amount` wei privately to a shielded address. The fee goes to the relayer that submits it. */
export async function buildTransfer(scanner: ShieldScanner, to: ShieldAddress, amount: bigint, relay: Relay): Promise<PoolTransaction> {
  const units = toUnits(amount);
  const fee = toUnits(relay.fee);
  if (units === 0n) throw new Error("amount must be more than zero");
  const notes = selectNotes(scanner.unspent(), units + fee);
  const total = notes.reduce((s, o) => s + o.note.value, 0n);
  const me = self(scanner);
  return finish(scanner, inputsFor(scanner, notes), [{ to, note: noteTo(to, units) }, { to: me, note: noteTo(me, total - units - fee) }], { deposit: 0n, withdrawal: 0n }, ZERO_ADDRESS, relay);
}

/** Withdraw `amount` wei to the public address `recipient`. */
export async function buildWithdraw(scanner: ShieldScanner, recipient: string, amount: bigint, relay: Relay): Promise<PoolTransaction> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(recipient) || BigInt(recipient) === 0n) throw new Error("withdrawals need a recipient address");
  const units = toUnits(amount);
  const fee = toUnits(relay.fee);
  if (units === 0n) throw new Error("amount must be more than zero");
  const notes = selectNotes(scanner.unspent(), units + fee);
  const total = notes.reduce((s, o) => s + o.note.value, 0n);
  const me = self(scanner);
  return finish(scanner, inputsFor(scanner, notes), [{ to: me, note: noteTo(me, total - units - fee) }, { to: me, note: noteTo(me, 0n) }], { deposit: 0n, withdrawal: amount }, recipient, relay);
}

export const weiToUnits = (wei: bigint) => wei / UNIT_WEI;
