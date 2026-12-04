// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev The parts of the EntryPoint v0.7 this module reads.
interface IEntryPointNonce {
    function getNonce(address sender, uint192 key) external view returns (uint256 nonce);
}

/// @dev The registry of genuine Quantum Accounts (QuantumHub).
interface IQuantumRegistry {
    function isQuantumAccount(address account) external view returns (bool);
}

/// @dev The parts of the (already deployed, immutable) QuantumAccount this module uses.
interface IQuantumAccountGuarded {
    function root() external view returns (bytes32);
    function isGuardian(address who) external view returns (bool);
    function recovery() external view returns (bytes32 root, bytes32 pubSeed, uint64 readyAt, uint64 id);
    function proposeRecovery(bytes32 newRoot, bytes32 newPubSeed) external;
}

/// @title QuantumInheritance — a keyless dead-man switch for Quantum Accounts
/// @notice A singleton that a Quantum Account installs as ONE of its guardians. If the account shows no activity
///         for `inactivityPeriod`, anyone can call `trigger`, and this contract proposes a guardian recovery that
///         hands the account to the heir's post-quantum key tree (`heirRoot`, `heirPubSeed`). The account's normal
///         3-day recovery delay then runs: a living owner cancels with any PQ-signed operation
///         (`cancelRecovery()`), and afterwards anyone may call `executeRecovery()` on the account.
///
///         Works with every Quantum Account that already exists. Nothing in the account changes: the module is
///         just a guardian address.
///
///         Installation (one PQ-signed `executeBatch` from the account):
///           1. `account.setGuardians(existingGuardians ++ [this], threshold)`
///           2. `this.configure(heirRoot, heirPubSeed, inactivityPeriod)`
///         Removal: `this.cancel()`, `account.setGuardians(guardiansWithoutThis, threshold)` (which also cancels
///         any pending recovery).
///
/// Activity signal. The account's EntryPoint nonce on key 0 (`getNonce(account, 0)`): every operation the owner
/// (or one of the owner's session keys) sends through the EntryPoint bumps it. The module only sees a change when
/// someone calls `poke` or `trigger`, and it then dates the activity to that call, not to the moment it happened.
/// The error is always in the owner's favour: after the owner's last operation the heir waits between one and two
/// inactivity periods, or exactly one if a keeper pokes often. An owner who sends operations on a non-zero nonce key
/// should call `poke(account)` from the account (a direct heartbeat).
///
/// Guardians and thresholds. The module's proposal counts as exactly one approval (`proposeRecovery`
/// auto-approves). With threshold 1 it alone starts the 3-day countdown. With threshold k > 1, k - 1 other
/// guardians must also `approveRecovery(id)`: they act as witnesses that the owner is really gone. Any other
/// guardian can still propose its own recovery, which replaces the module's proposal (and vice versa): installing
/// the module does not reduce what other guardians can do, and does not protect against them.
///
/// Known limitation: this contract is not a Quantum Account, and after Q-Day (`hub.isQDay()`) the account accepts
/// proposals and approvals only from guardians that are Quantum Accounts. From then on `trigger` reverts and the
/// plan stops working; the heir's tree can still be installed by the Quantum-Account guardians proposing it.
///
/// Pending recoveries. `trigger` never replaces a recovery that is the heir's or that has reached the threshold.
/// The account itself refuses to replace any proposal younger than its PROPOSAL_LOCK (1 day), so guardians that
/// approve within a day cannot be overridden by the module.
///
/// Heir key hygiene. `heirRoot` must be a FRESH QWOTS tree used for nothing else: the account tracks burned
/// one-time leaves per root, so a tree that also signs for another account could have a leaf signed twice, which
/// leaks enough to forge signatures.
///
/// No admin, no upgradeability, holds no funds.
contract QuantumInheritance {
    uint64 public constant MIN_INACTIVITY = 30 days;
    uint64 public constant MAX_INACTIVITY = 3650 days;

    struct Plan {
        bytes32 heirRoot;
        bytes32 heirPubSeed;
        uint64 inactivityPeriod;
        uint64 lastActiveAt; // when the module last observed activity (or configure)
        uint64 triggeredAt; // last successful trigger, 0 if never
        uint256 lastNonce; // EntryPoint nonce (key 0) at the last observation
    }

    IEntryPointNonce public immutable entryPoint;
    IQuantumRegistry public immutable hub;

    mapping(address account => Plan) internal _plans;

    event Configured(address indexed account, bytes32 heirRoot, bytes32 heirPubSeed, uint64 inactivityPeriod);
    event Cancelled(address indexed account);
    event ActivityRecorded(address indexed account, uint256 nonce, uint64 at);
    event Triggered(address indexed account, uint64 indexed recoveryId, bytes32 heirRoot, address caller);

    error NotQuantumAccount();
    error BadPeriod(uint64 min, uint64 max);
    error BadHeir();
    error NotConfigured();
    error NotGuardian();
    error StillActive(uint256 triggerableAt);
    error RecoveryPending(uint64 recoveryId);
    error AlreadyInherited();

    constructor(IEntryPointNonce entryPoint_, IQuantumRegistry hub_) {
        entryPoint = entryPoint_;
        hub = hub_;
    }

    // ───────────────────────────── owner side (msg.sender = the account, PQ-signed op) ─────────────────────────────

    /// @notice Sets or replaces the caller's inheritance plan and restarts its inactivity clock.
    /// @dev Must be called by the Quantum Account itself (through `execute`/`executeBatch`). Also install this
    ///      contract as a guardian, or `trigger` will revert with `NotGuardian`.
    /// @param heirRoot          Merkle root of the heir's fresh QWOTS tree (becomes the account's key on inheritance)
    /// @param heirPubSeed       public seed of that tree
    /// @param inactivityPeriod  seconds without activity before `trigger` may start recovery (30 days to 10 years)
    function configure(bytes32 heirRoot, bytes32 heirPubSeed, uint64 inactivityPeriod) external {
        if (!hub.isQuantumAccount(msg.sender)) revert NotQuantumAccount();
        if (inactivityPeriod < MIN_INACTIVITY || inactivityPeriod > MAX_INACTIVITY) {
            revert BadPeriod(MIN_INACTIVITY, MAX_INACTIVITY);
        }
        if (heirRoot == bytes32(0) || heirPubSeed == bytes32(0)) revert BadHeir();
        uint256 nonce = entryPoint.getNonce(msg.sender, 0);
        _plans[msg.sender] = Plan(heirRoot, heirPubSeed, inactivityPeriod, uint64(block.timestamp), 0, nonce);
        emit Configured(msg.sender, heirRoot, heirPubSeed, inactivityPeriod);
        emit ActivityRecorded(msg.sender, nonce, uint64(block.timestamp));
    }

    /// @notice Deletes the caller's plan. Does not remove this contract from the account's guardians and does not
    ///         cancel a recovery it already proposed: do both from the same batch (`setGuardians` does both).
    function cancel() external {
        if (_plans[msg.sender].heirRoot == bytes32(0)) revert NotConfigured();
        delete _plans[msg.sender];
        emit Cancelled(msg.sender);
    }

    // ───────────────────────────── anyone ─────────────────────────────

    /// @notice Records activity if the account's EntryPoint nonce moved since the last observation. Called by the
    ///         account itself it always counts as activity (a heartbeat). Keepers or the heir may poke regularly so
    ///         that activity is dated precisely.
    /// @return active true if activity was recorded
    function poke(address account) external returns (bool active) {
        Plan storage p = _plans[account];
        if (p.heirRoot == bytes32(0)) revert NotConfigured();
        uint256 nonce = entryPoint.getNonce(account, 0);
        if (nonce != p.lastNonce || msg.sender == account) {
            _record(p, account, nonce);
            return true;
        }
    }

    /// @notice Starts the inheritance if the account has been inactive for its whole `inactivityPeriod`.
    ///         If the nonce moved since the last observation, it only records the activity (the clock restarts)
    ///         and returns false: it does not revert, so the observation is kept.
    ///         Otherwise it calls `proposeRecovery(heirRoot, heirPubSeed)` on the account and returns true. The
    ///         owner then has the account's recovery delay (3 days) to cancel it with a PQ-signed operation.
    /// @dev Reverts while a recovery to the heir is already pending, so nobody can restart the account's 3-day
    ///      delay by calling it again.
    function trigger(address account) external returns (bool proposed) {
        Plan storage p = _plans[account];
        if (p.heirRoot == bytes32(0)) revert NotConfigured();

        uint256 nonce = entryPoint.getNonce(account, 0);
        if (nonce != p.lastNonce) {
            _record(p, account, nonce);
            return false;
        }
        uint256 at = uint256(p.lastActiveAt) + p.inactivityPeriod;
        if (block.timestamp < at) revert StillActive(at);

        IQuantumAccountGuarded acc = IQuantumAccountGuarded(account);
        if (!acc.isGuardian(address(this))) revert NotGuardian();
        if (acc.root() == p.heirRoot) revert AlreadyInherited();
        // Never wipe a recovery that is already on its way: the heir's own, or one the guardians have approved up
        // to the threshold. (The account also refuses to replace any proposal younger than its PROPOSAL_LOCK.)
        (bytes32 rRoot, bytes32 rSeed, uint64 rReady, uint64 rId) = acc.recovery();
        if (rRoot != bytes32(0) && ((rRoot == p.heirRoot && rSeed == p.heirPubSeed) || rReady != 0)) {
            revert RecoveryPending(rId);
        }

        p.triggeredAt = uint64(block.timestamp);
        acc.proposeRecovery(p.heirRoot, p.heirPubSeed);
        (,,, rId) = acc.recovery();
        emit Triggered(account, rId, p.heirRoot, msg.sender);
        return true;
    }

    // ───────────────────────────── views ─────────────────────────────

    function planOf(address account) external view returns (Plan memory) {
        return _plans[account];
    }

    /// @notice Status for UIs and keepers.
    /// @return configured    a plan exists
    /// @return activeNow     the nonce moved since the last observation (a `trigger` would only record it)
    /// @return triggerableAt earliest time `trigger` can propose, given current observations
    /// @return isGuardian    this contract is currently one of the account's guardians
    function status(address account)
        external
        view
        returns (bool configured, bool activeNow, uint256 triggerableAt, bool isGuardian)
    {
        Plan memory p = _plans[account];
        if (p.heirRoot == bytes32(0)) return (false, false, 0, false);
        configured = true;
        activeNow = entryPoint.getNonce(account, 0) != p.lastNonce;
        triggerableAt = activeNow
            ? block.timestamp + p.inactivityPeriod
            : uint256(p.lastActiveAt) + p.inactivityPeriod;
        isGuardian = account.code.length > 0 && IQuantumAccountGuarded(account).isGuardian(address(this));
    }

    function _record(Plan storage p, address account, uint256 nonce) internal {
        p.lastNonce = nonce;
        p.lastActiveAt = uint64(block.timestamp);
        emit ActivityRecorded(account, nonce, uint64(block.timestamp));
    }
}
