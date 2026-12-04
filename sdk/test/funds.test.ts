import { test } from "node:test";
import assert from "node:assert/strict";
import { pad, numberToHex, type Hex } from "viem";
import { fundsFor, maxPrefund, callValue, encodeExecute, encodeBatch, type UserOp } from "../src/account.js";

const pack = (hi: bigint, lo: bigint): Hex => pad(numberToHex((hi << 128n) | lo), { size: 32 });
const A = "0x00000000000000000000000000000000000000a1" as const;
const gwei = 1_000_000_000n;

const op = (callData: Hex, paymasterAndData: Hex = "0x"): UserOp => ({
  sender: A,
  nonce: 0n,
  initCode: "0x",
  callData,
  accountGasLimits: pack(900_000n, 1_500_000n),
  preVerificationGas: 150_000n,
  gasFees: pack(0n, 1n * gwei),
  paymasterAndData,
  signature: "0x",
});

test("maxPrefund = all gas limits at maxFeePerGas", () => {
  assert.equal(maxPrefund(op("0x")), 2_550_000n * gwei);
});

test("callValue reads execute and executeBatch", () => {
  assert.equal(callValue(encodeExecute(A, 7n)), 7n);
  assert.equal(callValue(encodeBatch([{ target: A, value: 3n, data: "0x" }, { target: A, value: 4n, data: "0x" }])), 7n);
  assert.equal(callValue("0xdeadbeef"), 0n);
});

test("the live failure: 0.003 balance, no deposit, first op sending 0.001", () => {
  const f = fundsFor(op(encodeExecute(A, 10n ** 15n)), 3n * 10n ** 15n, 0n, 0n);
  assert.equal(f.shortfall, 2_550_000n * gwei);
  assert.equal(f.ok, false); // 0.00255 + 0.001 > 0.003
});

test("deposit covers the prefund first", () => {
  const f = fundsFor(op(encodeExecute(A, 10n ** 15n)), 10n ** 15n + 5n, 2_550_000n * gwei, 5n);
  assert.equal(f.shortfall, 0n);
  assert.equal(f.needed, 10n ** 15n + 5n);
  assert.equal(f.ok, true);
  assert.equal(fundsFor(op(encodeExecute(A, 10n ** 15n)), 10n ** 15n + 4n, 2_550_000n * gwei, 5n).ok, false);
});

test("sponsored ops prefund nothing from the account", () => {
  const f = fundsFor(op(encodeExecute(A, 1n), "0x1234"), 1n, 0n, 0n);
  assert.equal(f.prefund, 0n);
  assert.equal(f.ok, true);
});
