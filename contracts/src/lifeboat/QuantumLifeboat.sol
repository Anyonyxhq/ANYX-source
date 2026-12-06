// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev The hub views the lifeboat relies on.
interface ILifeboatHub {
    function isCoreAccount(address a) external view returns (bool);
    function isQDay() external view returns (bool);
    function canary() external view returns (address);
}

/// @dev The Quantum Canary's bait: the address whose secp256k1 key nobody has.
interface ILifeboatCanary {
    function canary() external view returns (address);
}

/// @title QuantumLifeboat — moves an ordinary wallet's tokens into its owner's Quantum Account on Q-Day
/// @notice An ordinary wallet (an EOA, guarded by a secp256k1 key) registers a "haven": a Quantum Account of the first
///         factory. It then approves the tokens it wants covered to this contract. Nothing moves while ECDSA holds.
///         The moment the Quantum Canary shows that secp256k1 is broken, anyone may call `evacuate`, and every covered
///         token goes to the haven, in the same block as the canary's evidence if a keeper is watching.
///
///         Before Q-Day the wallet itself can also evacuate at any time (an "evacuate now" button).
///
///         Tokens can only ever go to the wallet's haven. The haven can be changed only through a 3-day delay, and
///         not at all once Q-Day has happened, so a key broken shortly before the canary fires cannot quietly point
///         the lifeboat somewhere else. The contract has no owner, no fee and no upgrade path.
///
///         Q-Day detection does not rely on anyone tending the canary. The lifeboat keeps its own record of the
///         canary bait's balance: taken at deployment and raised by every call that touches the lifeboat. It counts
///         Q-Day on any of four signals, and latches it for good the first time a transaction sees one:
///           1. the bait's balance is below the lifeboat's own floor (HYPE left an address nobody has the key to);
///           2. code at the bait (an EIP-7702 delegation, which only its key could sign);
///           3. the hub's own Q-Day state (the QuantumCanary contract);
///           4. the latch itself, so sending the HYPE back cannot undo Q-Day.
///
///         Limits: this is a head start, not a guarantee. Whoever breaks a wallet's key first can still move its
///         funds directly. Native HYPE cannot be approved: wrap it (WHYPE) to cover it.
contract QuantumLifeboat {
    uint256 public constant MAX_TOKENS = 16;
    uint256 public constant HAVEN_DELAY = 3 days;
    /// @dev Gas each token gets per call, so one broken token cannot stop the others from being evacuated.
    uint256 internal constant TOKEN_CALL_GAS = 150_000;
    uint256 internal constant TOKEN_VIEW_GAS = 50_000;

    ILifeboatHub public immutable hub;
    /// @notice The canary's bait address, read from the hub's QuantumCanary at deployment.
    address public immutable bait;
    /// @notice Highest bait balance this contract has seen. It only ever goes up.
    uint256 public floor;
    /// @notice When this contract first saw Q-Day evidence (0 while it has not).
    uint64 public qdayAt;

    struct Boat {
        address haven;
        address pendingHaven;
        uint64 pendingEta;
        /// 1-based position in `_registrants`, 0 when not registered.
        uint32 slot;
    }

    mapping(address => Boat) internal _boats;
    mapping(address => address[]) internal _tokens;
    address[] internal _registrants;

    event Registered(address indexed wallet, address indexed haven);
    event Unregistered(address indexed wallet);
    event TokensAdded(address indexed wallet, address[] tokens);
    event TokenRemoved(address indexed wallet, address indexed token);
    event HavenChangeQueued(address indexed wallet, address indexed haven, uint64 eta);
    event HavenChangeCancelled(address indexed wallet);
    event HavenChanged(address indexed wallet, address indexed haven);
    event Evacuated(address indexed wallet, address indexed token, address indexed haven, uint256 amount);
    event EvacuationFailed(address indexed wallet, address indexed token);
    event QDayLatched(uint256 baitBalance, uint256 floor, address indexed reporter);

    error QDayHappened();
    error NotQDay();
    error NotRegistered();
    error AlreadyRegistered();
    error NotQuantumAccount();
    error TooManyTokens();
    error BadToken();
    error NoPendingChange();
    error TooEarly();

    constructor(ILifeboatHub hub_) {
        hub = hub_;
        bait = ILifeboatCanary(hub_.canary()).canary();
        floor = bait.balance;
    }

    modifier beforeQDay() {
        if (_sync()) revert QDayHappened();
        _;
    }

    modifier registered() {
        if (_boats[msg.sender].slot == 0) revert NotRegistered();
        _;
    }

    // ───────────────────────────── the wallet's own settings (before Q-Day) ─────────────────────────────

    /// @notice Registers the calling wallet with `haven` as its destination and covers `tokens` (approve them to
    ///         this contract as well, ideally for the maximum amount so later balances are covered too).
    function register(address haven, address[] calldata tokens) external beforeQDay {
        Boat storage b = _boats[msg.sender];
        if (b.slot != 0) revert AlreadyRegistered();
        _checkHaven(haven);
        _registrants.push(msg.sender);
        b.haven = haven;
        b.slot = uint32(_registrants.length);
        emit Registered(msg.sender, haven);
        _addTokens(tokens);
    }

    function addTokens(address[] calldata tokens) external beforeQDay registered {
        _addTokens(tokens);
    }

    function removeToken(address token) external beforeQDay registered {
        address[] storage list = _tokens[msg.sender];
        for (uint256 i; i < list.length; i++) {
            if (list[i] == token) {
                list[i] = list[list.length - 1];
                list.pop();
                emit TokenRemoved(msg.sender, token);
                return;
            }
        }
        revert BadToken();
    }

    /// @notice Starts a haven change. It can be applied after HAVEN_DELAY, and never once Q-Day has happened.
    function queueHaven(address haven) external beforeQDay registered {
        _checkHaven(haven);
        Boat storage b = _boats[msg.sender];
        b.pendingHaven = haven;
        b.pendingEta = uint64(block.timestamp + HAVEN_DELAY);
        emit HavenChangeQueued(msg.sender, haven, b.pendingEta);
    }

    function applyHaven() external beforeQDay registered {
        Boat storage b = _boats[msg.sender];
        if (b.pendingHaven == address(0)) revert NoPendingChange();
        if (block.timestamp < b.pendingEta) revert TooEarly();
        b.haven = b.pendingHaven;
        b.pendingHaven = address(0);
        b.pendingEta = 0;
        emit HavenChanged(msg.sender, b.haven);
    }

    function cancelHaven() external registered {
        Boat storage b = _boats[msg.sender];
        if (b.pendingHaven == address(0)) revert NoPendingChange();
        b.pendingHaven = address(0);
        b.pendingEta = 0;
        emit HavenChangeCancelled(msg.sender);
    }

    /// @notice Leaves the lifeboat. Revoke the token approvals as well: they stay until the wallet changes them.
    function unregister() external beforeQDay registered {
        uint256 i = _boats[msg.sender].slot - 1;
        address last = _registrants[_registrants.length - 1];
        _registrants[i] = last;
        _boats[last].slot = uint32(i + 1);
        _registrants.pop();
        delete _boats[msg.sender];
        delete _tokens[msg.sender];
        emit Unregistered(msg.sender);
    }

    // ───────────────────────────── evacuation ─────────────────────────────

    /// @notice Moves every covered token of `wallet` to its haven. Anyone may call it once Q-Day has happened;
    ///         before that, only the wallet itself.
    function evacuate(address wallet) external {
        if (_boats[wallet].slot == 0) revert NotRegistered();
        if (!_sync() && msg.sender != wallet) revert NotQDay();
        _evacuate(wallet);
    }

    /// @notice Evacuates `count` registered wallets starting at `start` (for keepers, once Q-Day has happened).
    function evacuateMany(uint256 start, uint256 count) external {
        if (!_sync()) revert NotQDay();
        uint256 end = start + count;
        if (end > _registrants.length) end = _registrants.length;
        for (uint256 i = start; i < end; i++) {
            _evacuate(_registrants[i]);
        }
    }

    /// @notice Records Q-Day for good if there is evidence now, and raises the floor otherwise. Anyone may call it;
    ///         every other call does the same on its way.
    function sync() external returns (bool qday) {
        return _sync();
    }

    // ───────────────────────────── views ─────────────────────────────

    /// @notice True once any of the four Q-Day signals is present (see the contract notes).
    function isQDay() public view returns (bool) {
        return qdayAt != 0 || _evidence();
    }

    function boatOf(address wallet)
        external
        view
        returns (address haven, address pendingHaven, uint64 pendingEta, address[] memory tokens)
    {
        Boat storage b = _boats[wallet];
        return (b.haven, b.pendingHaven, b.pendingEta, _tokens[wallet]);
    }

    function isRegistered(address wallet) external view returns (bool) {
        return _boats[wallet].slot != 0;
    }

    function registrantCount() external view returns (uint256) {
        return _registrants.length;
    }

    function registrants(uint256 start, uint256 count) external view returns (address[] memory out) {
        uint256 n = _registrants.length;
        if (start >= n) return out;
        uint256 end = start + count > n ? n : start + count;
        out = new address[](end - start);
        for (uint256 i = start; i < end; i++) {
            out[i - start] = _registrants[i];
        }
    }

    /// @notice For each covered token: what an evacuation would move now (the smaller of balance and allowance).
    function coveredOf(address wallet) external view returns (address[] memory tokens, uint256[] memory amounts) {
        tokens = _tokens[wallet];
        amounts = new uint256[](tokens.length);
        for (uint256 i; i < tokens.length; i++) {
            amounts[i] = _movable(wallet, tokens[i]);
        }
    }

    // ───────────────────────────── internals ─────────────────────────────

    function _evidence() internal view returns (bool) {
        return bait.balance < floor || bait.code.length > 0 || hub.isQDay();
    }

    /// @dev Latches Q-Day on evidence; otherwise follows the bait's balance up. Returns whether Q-Day has happened.
    function _sync() internal returns (bool) {
        if (qdayAt != 0) return true;
        if (_evidence()) {
            qdayAt = uint64(block.timestamp);
            emit QDayLatched(bait.balance, floor, msg.sender);
            return true;
        }
        uint256 bal = bait.balance;
        if (bal > floor) floor = bal;
        return false;
    }

    function _checkHaven(address haven) internal view {
        if (!hub.isCoreAccount(haven)) revert NotQuantumAccount();
    }

    function _addTokens(address[] calldata tokens) internal {
        address[] storage list = _tokens[msg.sender];
        if (list.length + tokens.length > MAX_TOKENS) revert TooManyTokens();
        for (uint256 i; i < tokens.length; i++) {
            address t = tokens[i];
            if (t.code.length == 0) revert BadToken();
            for (uint256 j; j < list.length; j++) {
                if (list[j] == t) revert BadToken();
            }
            list.push(t);
        }
        if (tokens.length > 0) emit TokensAdded(msg.sender, tokens);
    }

    function _evacuate(address wallet) internal {
        address haven = _boats[wallet].haven;
        address[] storage list = _tokens[wallet];
        for (uint256 i; i < list.length; i++) {
            address token = list[i];
            uint256 amount = _movable(wallet, token);
            if (amount == 0) continue;
            uint256 before = _readUint(token, abi.encodeCall(IERC20.balanceOf, (wallet)));
            (bool ok, bytes memory ret) = token.call{gas: TOKEN_CALL_GAS}(
                abi.encodeCall(IERC20.transferFrom, (wallet, haven, amount))
            );
            // Tokens that return nothing are accepted; what counts is that the balance actually left the wallet.
            ok = ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (uint256)) == 1));
            uint256 left = _readUint(token, abi.encodeCall(IERC20.balanceOf, (wallet)));
            if (ok && left < before) {
                emit Evacuated(wallet, token, haven, before - left);
            } else {
                emit EvacuationFailed(wallet, token);
            }
        }
    }

    function _movable(address wallet, address token) internal view returns (uint256) {
        uint256 bal = _readUint(token, abi.encodeCall(IERC20.balanceOf, (wallet)));
        if (bal == 0) return 0;
        uint256 allowed = _readUint(token, abi.encodeCall(IERC20.allowance, (wallet, address(this))));
        return bal < allowed ? bal : allowed;
    }

    function _readUint(address token, bytes memory data) internal view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall{gas: TOKEN_VIEW_GAS}(data);
        return ok && ret.length >= 32 ? abi.decode(ret, (uint256)) : 0;
    }
}
