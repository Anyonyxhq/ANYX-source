/**
 * Public API of the shielded pool package: what a wallet, a relayer or a UI needs. The proof system, the circuit
 * and the Solidity generator stay internal (src/stark, src/spend/air.ts, src/solidity).
 */
export { shieldKeysFromMaster, encodeShieldAddress, decodeShieldAddress, type ShieldKeys, type ShieldAddress } from "./wallet/keys.js";
export { sealNote, openNote, MEMO_BYTES, type MemoContext } from "./wallet/memo.js";
export { ShieldScanner, type CommitmentEvent, type OwnedNote } from "./wallet/scanner.js";
export { buildDeposit, buildTransfer, buildWithdraw, selectNotes, type Relay } from "./wallet/send.js";
export { relayerQuote, submitToRelayer, sendViaRelayer, StaleRootError, type RelayerQuote, type RelayedResult } from "./wallet/relay.js";
export { POOL_DEPTH, NATIVE_TOKEN, poolExtra, toUnits, digestHex, poolSetup, type PoolTransaction, type PoolBinding } from "./spend/pool.js";
export { UNIT_WEI, MAX_VALUE, type Note } from "./spend/note.js";
