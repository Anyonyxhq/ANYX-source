// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IAccount, IEntryPoint, PackedUserOperation} from "../interfaces/IERC4337.sol";
import {QWOTS} from "../pq/QWOTS.sol";
import {QuantumHub} from "../hub/QuantumHub.sol";

/// @title QuantumAccount — an ERC-4337 smart account with zero elliptic-curve keys
/// @notice The ONLY way to authorize anything from this account is a hash-based post-quantum signature (QWOTS):
///         a one-time WOTS+ key under a Merkle root of up to 2^20 keys. There is no ECDSA owner, no ECDSA fallback
///         and no EIP-7702 delegation. Gas is paid from the account's own HYPE (or by the QuantumPaymaster for
///         tier-3 stakers), so the user never needs a secp256k1 key at all. The bundler or relayer that sends the
///         transaction only pays gas. Its key has no power over the funds.
///
///         Features: execute/batch (trade any Montra token straight from the account), key rotation,
///         tier-gated agent session keys (separate PQ trees with target/value/expiry limits), and guardian
///         recovery with a delay, where only quantum guardians count after Q-Day.
///
/// Signature encoding (packed):
///   [0]       kind: 0 = master key, 1 = session key
///   [1..4]    leaf index (uint32, big-endian)
///   [5..36]   session root (kind 1 only)
///   next 2144 bytes: 67 WOTS chain values
///   rest:     Merkle path, 32 bytes per level, leaf level first (tree height = rest / 32)
contract QuantumAccount is IAccount {
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    struct Session {
        bytes32 pubSeed;
        uint48 validUntil;
        uint128 maxValuePerCall;
        bool active;
        uint128 maxTotalValue; // lifetime HYPE budget of the session
        uint128 spentValue;
    }

    struct Recovery {
        bytes32 root;
        bytes32 pubSeed;
        uint64 readyAt; // 0 until the threshold is reached
        uint64 id;
    }

    uint256 internal constant SIG_VALIDATION_FAILED = 1;
    uint256 public constant RECOVERY_DELAY = 3 days;
    /// @notice A recovery proposal that has not reached the threshold cannot be replaced for this long, so one
    ///         guardian cannot wipe the others' proposal before they have had time to approve it.
    uint256 public constant PROPOSAL_LOCK = 1 days;
    uint256 public constant MAX_GUARDIANS = 7;
    /// Gas forwarded with the fee: enough for the FeeCollector's receive, too little to do anything costly.
    uint256 internal constant FEE_SEND_GAS = 50_000;

    IEntryPoint public immutable entryPoint;
    QuantumHub public immutable hub;
    address public immutable factory;

    bytes32 public root;
    bytes32 public pubSeed;
    uint256 public epoch; // bumps on every key rotation; clients derive tree #epoch from the seed

    mapping(bytes32 treeRoot => mapping(uint256 word => uint256 bits)) public usedBitmap;
    mapping(bytes32 sessionRoot => Session) public sessions;
    mapping(bytes32 sessionRoot => mapping(address target => bool)) public sessionTarget;
    /// @notice The account `epoch` a session was added in. A session only signs while it equals the current
    ///         epoch, so `rotateKey` and `executeRecovery` revoke every session at once (a leaked phrase or a new
    ///         owner must not leave the old owner's agent keys alive).
    mapping(bytes32 sessionRoot => uint256) public sessionEpoch;

    address[] internal _guardians;
    mapping(address => bool) public isGuardian;
    uint8 public guardianThreshold;
    Recovery public recovery;
    mapping(uint64 recoveryId => mapping(address guardian => bool)) public recoveryApproved;
    uint64 internal _recoveryNonce;
    uint64 public recoveryProposedAt;
    /// Every session root this account ever added. A root is added once: a revoked session can never come back
    /// (with its spent budget reset and its old targets still allowed).
    mapping(bytes32 sessionRoot => bool) public sessionUsed;

    event Initialized(bytes32 root, bytes32 pubSeed);
    event KeyRotated(uint256 epoch, bytes32 root, bytes32 pubSeed);
    event LeafUsed(bytes32 indexed treeRoot, uint256 leaf);
    event SessionAdded(
        bytes32 indexed sessionRoot, uint48 validUntil, uint128 maxValuePerCall, uint128 maxTotalValue, address[] targets
    );
    event SessionRevoked(bytes32 indexed sessionRoot);
    event FeePaid(address indexed collector, uint256 amount);
    event FeeSkipped(address indexed collector, uint256 amount);
    event GuardiansSet(address[] guardians, uint8 threshold);
    event RecoveryProposed(uint64 indexed id, address indexed by, bytes32 root);
    event RecoveryApproved(uint64 indexed id, address indexed by, uint256 approvals);
    event RecoveryCancelled(uint64 indexed id);
    event RecoveryExecuted(uint64 indexed id, bytes32 root);

    error NotEntryPoint();
    error NotSelf();
    error NotFactory();
    error AlreadyInitialized();
    error FeeUnpaid();
    error TierTooLow(uint8 have, uint8 need);
    error SessionExists();
    error BadExpiry();
    error BadGuardians();
    error NotGuardian();
    error NoRecovery();
    error RecoveryNotReady();
    error AlreadyApproved();
    error RecoveryPending();
    error CallFailed(uint256 index, bytes reason);

    constructor(IEntryPoint entryPoint_, QuantumHub hub_, address factory_) {
        entryPoint = entryPoint_;
        hub = hub_;
        factory = factory_;
    }

    modifier onlyEntryPoint() {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        _;
    }

    modifier onlySelf() {
        if (msg.sender != address(this)) revert NotSelf();
        _;
    }

    function initialize(bytes32 root_, bytes32 pubSeed_) external {
        if (msg.sender != factory) revert NotFactory();
        if (root != bytes32(0)) revert AlreadyInitialized();
        root = root_;
        pubSeed = pubSeed_;
        emit Initialized(root_, pubSeed_);
    }

    receive() external payable {}

    // ───────────────────────────── ERC-4337 validation ─────────────────────────────

    function validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash, uint256 missingAccountFunds)
        external
        onlyEntryPoint
        returns (uint256 validationData)
    {
        validationData = _validateSignature(userOp, userOpHash);
        if (missingAccountFunds > 0) {
            (bool ok,) = payable(msg.sender).call{value: missingAccountFunds}("");
            (ok); // the EntryPoint enforces the prefund
        }
    }

    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash) internal returns (uint256) {
        bytes calldata s = userOp.signature;
        if (s.length < 5 + QWOTS.SIG_BYTES + 32) return SIG_VALIDATION_FAILED;
        // The signer of an op chooses its gas limits and fees, and the bundler (who may be that signer) is paid
        // at that price: from this account, or from a paymaster's deposit (for the QuantumPaymaster, the owner's
        // daily gasless budget). For a session key either is value it controls, so the op's maximum gas cost
        // counts against the session budget like call value does, sponsored or not. Owner ops ignore it.
        uint256 gasCost = _maxGasCost(userOp);
        (bool ok, bytes32 treeRoot, bytes32 seed, uint256 off, uint48 validUntil) =
            _resolveTree(s, userOp.callData, gasCost);
        if (!ok) return SIG_VALIDATION_FAILED;
        if (!_verifyAndBurn(treeRoot, seed, uint32(bytes4(s[1:5])), userOpHash, s[off:])) {
            return SIG_VALIDATION_FAILED;
        }
        if (off == 37) _chargeSession(treeRoot, userOp.callData, gasCost);
        return uint256(validUntil) << 160;
    }

    /// @dev The most the EntryPoint can charge for the op (to this account or its paymaster): all gas limits,
    ///      the paymaster's included, at maxFeePerGas.
    function _maxGasCost(PackedUserOperation calldata userOp) internal pure returns (uint256) {
        uint256 limits = uint256(userOp.accountGasLimits);
        uint256 gas = (limits >> 128) + uint128(limits) + userOp.preVerificationGas;
        bytes calldata pmd = userOp.paymasterAndData;
        if (pmd.length >= 52) gas += uint256(uint128(bytes16(pmd[20:36]))) + uint128(bytes16(pmd[36:52]));
        return gas * uint128(uint256(userOp.gasFees));
    }

    /// @dev Counts the session's native value plus the op's maximum gas cost against its lifetime budget
    ///      (checked in `_resolveTree`).
    function _chargeSession(bytes32 sRoot, bytes calldata callData, uint256 gasCost) internal {
        (, uint256 total) = _sessionMayCall(sRoot, type(uint128).max, callData);
        total += gasCost;
        if (total > 0) sessions[sRoot].spentValue += uint128(total);
    }

    /// @dev Picks the key tree the signature claims to use: the master tree, or an active session tree whose
    ///      permissions allow this callData.
    function _resolveTree(bytes calldata s, bytes calldata callData, uint256 gasCost)
        internal
        view
        returns (bool ok, bytes32 treeRoot, bytes32 seed, uint256 off, uint48 validUntil)
    {
        uint8 kind = uint8(s[0]);
        if (kind == 0) return (true, root, pubSeed, 5, 0);
        if (kind != 1 || s.length < 37 + QWOTS.SIG_BYTES + 32) return (false, 0, 0, 0, 0);
        treeRoot = bytes32(s[5:37]);
        Session storage ses = sessions[treeRoot];
        if (!ses.active || sessionEpoch[treeRoot] != epoch) return (false, 0, 0, 0, 0);
        (bool allowed, uint256 total) = _sessionMayCall(treeRoot, ses.maxValuePerCall, callData);
        if (!allowed || ses.spentValue + total + gasCost > ses.maxTotalValue) return (false, 0, 0, 0, 0);
        return (true, treeRoot, ses.pubSeed, 37, ses.validUntil);
    }

    /// @dev Checks that the one-time key is fresh, verifies the signature, and burns the key.
    function _verifyAndBurn(bytes32 treeRoot, bytes32 seed, uint256 leaf, bytes32 message, bytes calldata body)
        internal
        returns (bool)
    {
        uint256 word = leaf >> 8;
        uint256 bit = 1 << (leaf & 255);
        uint256 bits = usedBitmap[treeRoot][word];
        if (bits & bit != 0) return false;
        uint256 pathLen = body.length - QWOTS.SIG_BYTES;
        if (pathLen == 0 || pathLen % 32 != 0 || pathLen > QWOTS.MAX_HEIGHT * 32) return false;
        if (leaf >> (pathLen / 32) != 0) return false;
        if (!QWOTS.verifyPacked(seed, treeRoot, message, leaf, body)) return false;
        usedBitmap[treeRoot][word] = bits | bit;
        emit LeafUsed(treeRoot, leaf);
        return true;
    }

    /// @dev Session keys may only call `execute`/`executeBatch` on whitelisted targets (never this account),
    ///      with native value at most `maxValuePerCall` per call. Also returns the op's total native value.
    function _sessionMayCall(bytes32 sRoot, uint128 maxValue, bytes calldata callData)
        internal
        view
        returns (bool ok, uint256 total)
    {
        if (callData.length < 4) return (false, 0);
        bytes4 sel = bytes4(callData[:4]);
        if (sel == this.execute.selector) {
            (address target, uint256 value,) = abi.decode(callData[4:], (address, uint256, bytes));
            return (_sessionCallOk(sRoot, maxValue, target, value), value);
        }
        if (sel == this.executeBatch.selector) {
            Call[] memory calls = abi.decode(callData[4:], (Call[]));
            for (uint256 i; i < calls.length; i++) {
                if (!_sessionCallOk(sRoot, maxValue, calls[i].target, calls[i].value)) return (false, 0);
                total += calls[i].value;
            }
            return (calls.length > 0, total);
        }
        return (false, 0);
    }

    function _sessionCallOk(bytes32 sRoot, uint128 maxValue, address target, uint256 value)
        internal
        view
        returns (bool)
    {
        return target != address(this) && sessionTarget[sRoot][target] && value <= maxValue;
    }

    // ───────────────────────────── execution ─────────────────────────────

    function execute(address target, uint256 value, bytes calldata data) external onlyEntryPoint {
        _chargeFee();
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        if (!ok) revert CallFailed(0, ret);
    }

    function executeBatch(Call[] calldata calls) external onlyEntryPoint {
        _chargeFee();
        for (uint256 i; i < calls.length; i++) {
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
        }
    }

    /// @dev Per-operation protocol fee in HYPE, waived for tier-2+ stakers of the utility token. Nothing on the
    ///      system's side can make a call fail through the fee: a fee lookup that reverts or a collector that refuses
    ///      skips it. Otherwise the configuration (or whoever controls it) could freeze every account, including the
    ///      calls that rotate its keys or cancel a recovery. Only the account's own balance being short of the fee
    ///      fails the call, as it always did (skipping it would let an account that keeps no balance never pay).
    function _chargeFee() internal {
        address collector;
        uint256 fee;
        try hub.feeCollector() returns (address c) {
            collector = c;
        } catch {
            return;
        }
        if (collector == address(0)) return;
        try hub.opFeeFor(address(this)) returns (uint256 f) {
            fee = f;
        } catch {
            return;
        }
        if (fee == 0) return;
        if (fee > hub.MAX_OP_FEE()) {
            emit FeeSkipped(collector, fee);
            return;
        }
        if (fee > address(this).balance) revert FeeUnpaid();
        (bool ok,) = payable(collector).call{value: fee, gas: FEE_SEND_GAS}("");
        if (ok) emit FeePaid(collector, fee);
        else emit FeeSkipped(collector, fee);
    }

    // ───────────────────────────── self-administration (PQ-signed) ─────────────────────────────

    /// @notice Moves the account to a fresh key tree. The old root's leaves stay burned.
    function rotateKey(bytes32 newRoot, bytes32 newPubSeed) external onlySelf {
        root = newRoot;
        pubSeed = newPubSeed;
        epoch++;
        emit KeyRotated(epoch, newRoot, newPubSeed);
    }

    /// @notice Adds a PQ session key for an agent or bot. Requires the account to hold a tier-2 stake.
    /// @dev Targets are trusted by the owner: a whitelisted router can send swap output to any recipient, so a
    ///      session is a bounded, expiring allowance (per-call cap, lifetime cap, expiry), not a sandbox.
    function addSession(
        bytes32 sessionRoot,
        bytes32 sessionPubSeed,
        uint48 validUntil,
        uint128 maxValuePerCall,
        uint128 maxTotalValue,
        address[] calldata targets
    ) external onlySelf {
        uint8 t = hub.tierOf(address(this));
        if (t < hub.SESSION_TIER()) revert TierTooLow(t, hub.SESSION_TIER());
        if (sessionUsed[sessionRoot]) revert SessionExists();
        // a session must end: the EntryPoint reads validUntil = 0 as "valid forever"
        if (validUntil <= block.timestamp) revert BadExpiry();
        sessionUsed[sessionRoot] = true;
        sessions[sessionRoot] = Session(sessionPubSeed, validUntil, maxValuePerCall, true, maxTotalValue, 0);
        sessionEpoch[sessionRoot] = epoch;
        for (uint256 i; i < targets.length; i++) {
            sessionTarget[sessionRoot][targets[i]] = true;
        }
        emit SessionAdded(sessionRoot, validUntil, maxValuePerCall, maxTotalValue, targets);
    }

    function revokeSession(bytes32 sessionRoot) external onlySelf {
        sessions[sessionRoot].active = false;
        emit SessionRevoked(sessionRoot);
    }

    function setGuardians(address[] calldata guardians_, uint8 threshold) external onlySelf {
        if (guardians_.length > MAX_GUARDIANS || threshold > guardians_.length) revert BadGuardians();
        if (guardians_.length > 0 && threshold == 0) revert BadGuardians();
        for (uint256 i; i < _guardians.length; i++) {
            isGuardian[_guardians[i]] = false;
        }
        delete _guardians;
        for (uint256 i; i < guardians_.length; i++) {
            address g = guardians_[i];
            if (g == address(0) || g == address(this) || isGuardian[g]) revert BadGuardians();
            isGuardian[g] = true;
            _guardians.push(g);
        }
        guardianThreshold = threshold;
        _cancelRecovery();
        emit GuardiansSet(guardians_, threshold);
    }

    function cancelRecovery() external onlySelf {
        _cancelRecovery();
    }

    // ───────────────────────────── guardian recovery ─────────────────────────────

    function guardians() external view returns (address[] memory) {
        return _guardians;
    }

    /// @notice A guardian proposes a new key tree for the owner (for example after a lost seed). The owner can
    ///         cancel it with a PQ-signed operation during the delay.
    ///         It replaces an earlier proposal only if that one has not reached the threshold and is at least
    ///         `PROPOSAL_LOCK` old: a single guardian cannot wipe a recovery the others have approved.
    function proposeRecovery(bytes32 newRoot, bytes32 newPubSeed) external {
        _onlyCountingGuardian();
        Recovery memory r = recovery;
        if (r.root != bytes32(0)) {
            if (r.readyAt != 0 && _countApprovals(r.id) >= guardianThreshold) revert RecoveryPending();
            if (block.timestamp < uint256(recoveryProposedAt) + PROPOSAL_LOCK) revert RecoveryPending();
        }
        uint64 id = ++_recoveryNonce;
        recovery = Recovery(newRoot, newPubSeed, 0, id);
        recoveryProposedAt = uint64(block.timestamp);
        emit RecoveryProposed(id, msg.sender, newRoot);
        _approve(id);
    }

    function approveRecovery(uint64 id) external {
        _onlyCountingGuardian();
        if (recovery.id != id || recovery.root == bytes32(0)) revert NoRecovery();
        _approve(id);
    }

    /// @dev After Q-Day an elliptic-curve guardian's key may be in an attacker's hands: its approval no longer
    ///      counts, so it may not propose or approve either (a proposal from it could only wipe honest ones).
    function _onlyCountingGuardian() internal view {
        if (!isGuardian[msg.sender]) revert NotGuardian();
        if (hub.isQDay() && !hub.isCoreAccount(msg.sender)) revert NotGuardian();
    }

    function _approve(uint64 id) internal {
        if (recoveryApproved[id][msg.sender]) revert AlreadyApproved();
        recoveryApproved[id][msg.sender] = true;
        uint256 n = _countApprovals(id);
        emit RecoveryApproved(id, msg.sender, n);
        if (n >= guardianThreshold && recovery.readyAt == 0) {
            recovery.readyAt = uint64(block.timestamp + RECOVERY_DELAY);
        }
    }

    /// @notice Anyone may finalize after the delay. After Q-Day, approvals from guardians that are plain
    ///         elliptic-curve wallets no longer count: only other Quantum Accounts do.
    function executeRecovery() external {
        Recovery memory r = recovery;
        if (r.root == bytes32(0)) revert NoRecovery();
        if (r.readyAt == 0 || block.timestamp < r.readyAt) revert RecoveryNotReady();
        if (_countApprovals(r.id) < guardianThreshold) revert RecoveryNotReady();
        root = r.root;
        pubSeed = r.pubSeed;
        epoch++;
        delete recovery;
        emit RecoveryExecuted(r.id, r.root);
        emit KeyRotated(epoch, r.root, r.pubSeed);
    }

    function _countApprovals(uint64 id) internal view returns (uint256 n) {
        bool qDay = hub.isQDay();
        for (uint256 i; i < _guardians.length; i++) {
            address g = _guardians[i];
            if (!recoveryApproved[id][g]) continue;
            if (qDay && !hub.isCoreAccount(g)) continue;
            n++;
        }
    }

    function _cancelRecovery() internal {
        if (recovery.root != bytes32(0)) {
            emit RecoveryCancelled(recovery.id);
            delete recovery;
        }
    }

    // ───────────────────────────── views & token receivers ─────────────────────────────

    function isLeafUsed(bytes32 treeRoot, uint256 leaf) external view returns (bool) {
        return usedBitmap[treeRoot][leaf >> 8] & (1 << (leaf & 255)) != 0;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return this.onERC1155BatchReceived.selector;
    }
}
