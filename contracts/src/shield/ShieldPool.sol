// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SpendVerifier} from "./SpendVerifier.sol";

/// @title ShieldPool: a post-quantum shielded pool for native HYPE
/// @notice Notes, ownership, nullifiers and the note tree are Poseidon2 hashes, and every transaction carries a
///         hash-based STARK (SpendVerifier). Nothing here rests on elliptic curves, pairings or a trusted setup.
///
///         One call, `transact`, covers deposits, private transfers and withdrawals. Each spends two notes (real or
///         dummy) and creates two. The proof shows that:
///           - each real input note is in the tree under `root` and the caller knows its spend key;
///           - the nullifiers belong to those notes, so each note can be spent only once;
///           - the outputs are well formed, every amount is range-checked, and value is conserved exactly:
///             inputs + deposit = outputs + withdrawal + fee;
///           - the two outputs land in leaves `nextIndex` and `nextIndex + 1`, and the new tree root is `newRoot`.
///         The pool therefore never hashes a note: it stores only the current root and the next free index.
///
///         Consequence of proving the tree update: a proof is valid only against the exact current root. Two
///         transactions built on the same root cannot both land; the second must be proven again on the new root.
///
///         The contract checks what the circuit cannot know: it computes the deposit from msg.value and the
///         withdrawal limbs itself, keeps the nullifier set, and binds the chain, this pool, the recipient, the
///         relayer, the fee and both encrypted memos into the proof (`extra`). A relayer can therefore submit a
///         transaction but cannot change where the funds go, what it is paid, or the memos the recipient needs.
///
///         The pool creates its own verifier, from the evaluators it is given: the verifier pins each evaluator by
///         code hash and the pool's code pins the verifier, so no deployer can attach a verifier that accepts
///         anything.
///
///         Payouts never make a verified transaction fail. If the recipient (or relayer) does not accept HYPE, or
///         uses more than PAYOUT_GAS, the amount is credited to `owed` and claimed later. Otherwise a recipient that
///         behaves in simulation and reverts on chain would make a relayer pay a full verification for nothing.
///
///         Safety rails for an unaudited launch: a deposit cap per transaction and a cap on the value held in notes
///         (counted by the pool itself, so HYPE forced into the contract cannot block deposits). The guardian can
///         only change those caps. It cannot move funds, block withdrawals or change the tree.
contract ShieldPool is ReentrancyGuardTransient {
    /// Note values are counted in units of 1 gwei.
    uint256 public constant UNIT = 1 gwei;
    uint256 internal constant LIMB_BITS = 28;
    uint256 internal constant LIMB = 1 << LIMB_BITS;
    /// A note holds at most 2^56 − 1 units (about 7.2e7 HYPE).
    uint256 public constant MAX_UNITS = (1 << (2 * LIMB_BITS)) - 1;
    uint256 public constant DEPTH = 24;
    uint256 public constant CAPACITY = 1 << DEPTH;
    /// Asset id of native HYPE inside notes.
    uint256 public constant TOKEN = 0;
    /// Root of the empty tree of depth 24: zeros[0] = 0^8, zeros[l + 1] = H(zeros[l] ‖ zeros[l]). Fixed here and
    /// never taken from the deployer, because a planted starting root could hold notes nobody paid for.
    bytes32 public constant EMPTY_ROOT = 0x4c62a9b0656e953121d40ba33ee5f186314dcc335c43ca2b043d81d44d932ed9;
    /// Encrypted note memos (an ML-KEM-768 ciphertext plus a small payload) are capped to keep logs bounded.
    uint256 public constant MAX_MEMO = 2048;
    /// Gas forwarded with a payout. Enough for plain accounts and simple smart accounts; anything else is owed.
    uint256 public constant PAYOUT_GAS = 100_000;

    SpendVerifier public immutable verifier;

    /// Current root of the note tree. Element i of the 8-element Poseidon2 digest sits in bits 255 − 32i … 224 − 32i.
    bytes32 public root;
    /// Next free leaf. Every transaction appends a pair, so it is always even.
    uint256 public nextIndex;
    mapping(bytes32 nullifier => bool) public nullified;

    address public guardian;
    /// Largest deposit in one transaction, in wei.
    uint256 public depositCap;
    /// Largest value in notes a deposit may leave behind, in wei.
    uint256 public tvlCap;
    /// Value held in notes, in wei: deposits minus withdrawals and fees. Not the contract balance, which also holds
    /// unclaimed payouts and anything forced into the contract.
    uint256 public shielded;
    /// Payouts that could not be delivered, claimable by their recipient.
    mapping(address => uint256) public owed;

    struct Transaction {
        bytes32 root;
        bytes32[2] nullifiers;
        bytes32[2] commitments;
        bytes32 newRoot;
        /// wei sent to `recipient`, a multiple of UNIT
        uint256 withdrawal;
        address recipient;
        /// paid `fee` wei (a multiple of UNIT) from the pool, for submitting the transaction
        address relayer;
        uint256 fee;
        /// encrypted note openings for the owners of the two outputs
        bytes memo1;
        bytes memo2;
    }

    event Commitment(uint256 indexed index, bytes32 commitment, bytes memo);
    event Nullified(bytes32 indexed nullifier);
    event Transacted(
        bytes32 indexed newRoot,
        uint256 deposit,
        uint256 withdrawal,
        address indexed recipient,
        address indexed relayer,
        uint256 fee
    );
    event Caps(uint256 depositCap, uint256 tvlCap);
    event GuardianChanged(address guardian);
    event Owed(address indexed to, uint256 amount);
    event Claimed(address indexed by, address indexed to, uint256 amount);

    error BadProof();
    error StaleRoot();
    error DuplicateNullifier();
    error AlreadySpent(bytes32 nullifier);
    error TreeFull();
    error NotUnits();
    error TooLarge();
    error MemoTooLarge();
    error NoRecipient();
    error DepositCap();
    error TvlCap();
    error NotGuardian();
    error TransferFailed();
    error NothingOwed();

    /// @param airs the constraint evaluators; the verifier made here refuses any that are not this circuit's code
    constructor(address[8] memory airs, address guardian_, uint256 depositCap_, uint256 tvlCap_) {
        verifier = new SpendVerifier(airs);
        root = EMPTY_ROOT;
        guardian = guardian_;
        depositCap = depositCap_;
        tvlCap = tvlCap_;
        emit GuardianChanged(guardian_);
        emit Caps(depositCap_, tvlCap_);
    }

    /// @notice Deposit (msg.value), transfer privately, and/or withdraw, with one spend proof.
    function transact(Transaction calldata t, bytes calldata proof) external payable nonReentrant {
        if (t.root != root) revert StaleRoot();
        uint256 index = nextIndex;
        if (index + 2 > CAPACITY) revert TreeFull();
        if (t.nullifiers[0] == t.nullifiers[1]) revert DuplicateNullifier();
        if (t.memo1.length > MAX_MEMO || t.memo2.length > MAX_MEMO) revert MemoTooLarge();
        if (t.withdrawal != 0 && t.recipient == address(0)) revert NoRecipient();

        // cheap checks first, so a doomed transaction fails before the 8M-gas verification
        for (uint256 k = 0; k < 2; k++) {
            if (nullified[t.nullifiers[k]]) revert AlreadySpent(t.nullifiers[k]);
        }
        uint256 pin = units(msg.value);
        uint256 pout = units(t.withdrawal + t.fee);
        // value conservation in the proof means the notes always cover what leaves; the order keeps this exact
        uint256 inNotes = shielded + msg.value - t.withdrawal - t.fee;
        if (msg.value != 0) {
            if (msg.value > depositCap) revert DepositCap();
            if (inNotes > tvlCap) revert TvlCap();
        }

        // the verifier reverts on a bad proof; the return value is required as well
        if (!verifier.verify(proof, publicInputs(t, index, pin, pout), extraOf(t))) revert BadProof();

        for (uint256 k = 0; k < 2; k++) {
            nullified[t.nullifiers[k]] = true;
            emit Nullified(t.nullifiers[k]);
        }
        shielded = inNotes;
        root = t.newRoot;
        nextIndex = index + 2;
        emit Commitment(index, t.commitments[0], t.memo1);
        emit Commitment(index + 1, t.commitments[1], t.memo2);
        emit Transacted(t.newRoot, msg.value, t.withdrawal, t.recipient, t.relayer, t.fee);

        if (t.withdrawal != 0) payOrOwe(t.recipient, t.withdrawal);
        if (t.fee != 0) payOrOwe(t.relayer, t.fee);
    }

    /// @notice Claim payouts that could not be delivered, to any address.
    function claim(address to) external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        emit Claimed(msg.sender, to, amount);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice The 32 bytes bound into the proof's transcript. Wallets compute the same value before proving.
    function extraOf(Transaction calldata t) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                block.chainid,
                address(this),
                t.recipient,
                t.relayer,
                t.fee,
                keccak256(t.memo1),
                keccak256(t.memo2)
            )
        );
    }

    // ───────────────────────────── guardian: caps only ─────────────────────────────

    function setCaps(uint256 depositCap_, uint256 tvlCap_) external {
        if (msg.sender != guardian) revert NotGuardian();
        depositCap = depositCap_;
        tvlCap = tvlCap_;
        emit Caps(depositCap_, tvlCap_);
    }

    /// @notice Hand the caps to another address, or to address(0) to fix them for good.
    function setGuardian(address guardian_) external {
        if (msg.sender != guardian) revert NotGuardian();
        guardian = guardian_;
        emit GuardianChanged(guardian_);
    }

    // ───────────────────────────── internals ─────────────────────────────

    function units(uint256 amountWei) internal pure returns (uint256 u) {
        if (amountWei % UNIT != 0) revert NotUnits();
        u = amountWei / UNIT;
        if (u > MAX_UNITS) revert TooLarge();
    }

    /// Public inputs in the circuit's order: root, nf1, nf2, out1, out2, pin lo/hi, pout lo/hi, token, newRoot, idx.
    function publicInputs(Transaction calldata t, uint256 index, uint256 pin, uint256 pout)
        internal
        pure
        returns (uint256[] memory pubs)
    {
        pubs = new uint256[](54);
        unpack(pubs, 0, t.root);
        unpack(pubs, 8, t.nullifiers[0]);
        unpack(pubs, 16, t.nullifiers[1]);
        unpack(pubs, 24, t.commitments[0]);
        unpack(pubs, 32, t.commitments[1]);
        pubs[40] = pin & (LIMB - 1);
        pubs[41] = pin >> LIMB_BITS;
        pubs[42] = pout & (LIMB - 1);
        pubs[43] = pout >> LIMB_BITS;
        pubs[44] = TOKEN;
        unpack(pubs, 45, t.newRoot);
        pubs[53] = index;
    }

    /// Splits a packed digest into its 8 elements. Elements ≥ P are passed through and rejected by the verifier, so
    /// every digest has exactly one accepted encoding and the nullifier set cannot be bypassed by re-encoding.
    function unpack(uint256[] memory pubs, uint256 at, bytes32 d) internal pure {
        uint256 x = uint256(d);
        for (uint256 i = 0; i < 8; i++) {
            pubs[at + i] = (x >> (224 - 32 * i)) & 0xffffffff;
        }
    }

    /// Sends with a gas cap and without copying return data, so a recipient can neither fail the transaction nor
    /// make it expensive; an undelivered amount is owed instead.
    function payOrOwe(address to, uint256 amount) internal {
        bool ok;
        assembly ("memory-safe") {
            ok := call(PAYOUT_GAS, to, amount, 0, 0, 0, 0)
        }
        if (!ok) {
            owed[to] += amount;
            emit Owed(to, amount);
        }
    }
}
