// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {QuantumCanary} from "../canary/QuantumCanary.sol";
import {QuantumStaking} from "../staking/QuantumStaking.sol";

interface IStakingView {
    function stakedOf(address account) external view returns (uint256);
}

interface IAccountRegistry {
    function isAccount(address account) external view returns (bool);
}

/// @title QuantumHub — configuration and token utility for the Quantum Account system
/// @notice Holds the utility token's tier table. Staking the token unlocks, per account:
///           Tier 1  discount on the per-operation fee, free sealed (ML-KEM) messages
///           Tier 2  no per-operation fee, agent session keys, "Q-Secured" badge
///           Tier 3  gasless operations through the QuantumPaymaster (daily budget)
///         Fee parameters are hard-capped in code and can only change after a 48-hour public timelock.
///         On Q-Day (QuantumCanary fired) an owner that is not itself a Quantum Account is frozen out.
contract QuantumHub {
    uint256 public constant MAX_OP_FEE = 0.001 ether; // 0.001 HYPE, hard cap
    uint256 public constant MAX_MAIL_FEE = 0.001 ether;
    uint256 public constant TIMELOCK = 48 hours;

    struct Params {
        uint128 opFee; // HYPE charged per account operation (tier 0)
        uint128 mailFee; // HYPE per sealed message (tier 0)
        uint16 tier1DiscountBps; // discount on opFee at tier 1
        uint96 tier1; // staked token needed per tier (token base units)
        uint96 tier2;
        uint96 tier3;
    }

    QuantumCanary public immutable canary;

    address public owner;
    address public pendingOwner;

    // Set once, after the token is launched on Montra.
    address public utilityToken;
    IStakingView public staking;
    // The first account factory, set once at deployment.
    IAccountRegistry public accountFactory;
    // Later account versions (for example a stateless ML-DSA account) are added through the timelock and can
    // never be removed, so no existing Quantum Account can lose its standing.
    address[] internal _extraFactories;
    address public pendingFactory;
    uint64 public pendingFactoryEta;
    uint256 public constant MAX_EXTRA_FACTORIES = 4;
    /// @dev Gas each extra factory gets to answer `isAccount`. A factory that reverts, runs out of gas or returns
    ///      garbage simply answers "no", so it cannot brick `isQuantumAccount` for everyone.
    uint256 internal constant FACTORY_QUERY_GAS = 100_000;
    uint256 internal constant STAKING_QUERY_GAS = 50_000;

    address public feeCollector;

    Params public params;
    Params public pendingParams;
    uint64 public pendingParamsEta;

    uint8 public constant SESSION_TIER = 2;
    uint8 public constant GASLESS_TIER = 3;

    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);
    event UtilitySet(address token, address staking);
    event FactorySet(address factory);
    event FactoryScheduled(address factory, uint64 eta);
    event FeeCollectorSet(address feeCollector);
    event ParamsScheduled(Params p, uint64 eta);
    event ParamsApplied(Params p);

    error NotOwner();
    error QDayLocked();
    error AlreadySet();
    error AboveCap();
    error TooEarly();
    error NothingScheduled();
    error ZeroAddress();

    constructor(QuantumCanary canary_, address owner_, Params memory initial) {
        if (owner_ == address(0)) revert ZeroAddress();
        canary = canary_;
        owner = owner_;
        _checkCaps(initial);
        params = initial;
        emit OwnershipTransferred(address(0), owner_);
        emit ParamsApplied(initial);
    }

    // ───────────────────────────── admin (quantum-aware) ─────────────────────────────

    /// @notice True for the owner, unless Q-Day has happened and the owner is not an account of the first factory.
    ///         Only the first factory counts here: an extra factory, added later through the timelock, must never be
    ///         able to vouch for an elliptic-curve owner after Q-Day.
    function isAdmin(address who) public view returns (bool) {
        if (who != owner) return false;
        if (canary.isQDay() && !isCoreAccount(who)) return false;
        return true;
    }

    modifier onlyAdmin() {
        if (msg.sender != owner) revert NotOwner();
        if (!isAdmin(msg.sender)) revert QDayLocked();
        _;
    }

    function transferOwnership(address to) external onlyAdmin {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function setAccountFactory(address factory) external onlyAdmin {
        if (address(accountFactory) != address(0)) revert AlreadySet();
        if (factory == address(0)) revert ZeroAddress();
        accountFactory = IAccountRegistry(factory);
        emit FactorySet(factory);
    }

    /// @notice Schedules another account factory (a new account version). Applies after the timelock.
    function scheduleFactory(address factory) external onlyAdmin {
        if (factory == address(0)) revert ZeroAddress();
        if (address(accountFactory) == address(0) || _isFactory(factory)) revert AlreadySet();
        if (_extraFactories.length >= MAX_EXTRA_FACTORIES) revert AboveCap();
        pendingFactory = factory;
        pendingFactoryEta = uint64(block.timestamp + TIMELOCK);
        emit FactoryScheduled(factory, pendingFactoryEta);
    }

    /// @notice Anyone can apply a scheduled factory once the timelock has passed, unless Q-Day has frozen the
    ///         owner that scheduled it (an elliptic-curve owner's pending changes die with its admin rights).
    function applyFactory() external {
        if (pendingFactoryEta == 0) revert NothingScheduled();
        if (!isAdmin(owner)) revert QDayLocked();
        if (block.timestamp < pendingFactoryEta) revert TooEarly();
        address f = pendingFactory;
        if (_isFactory(f) || _extraFactories.length >= MAX_EXTRA_FACTORIES) revert AlreadySet();
        _extraFactories.push(f);
        pendingFactory = address(0);
        pendingFactoryEta = 0;
        emit FactorySet(f);
    }

    function cancelFactory() external onlyAdmin {
        pendingFactory = address(0);
        pendingFactoryEta = 0;
    }

    function extraFactories() external view returns (address[] memory) {
        return _extraFactories;
    }

    function _isFactory(address f) internal view returns (bool) {
        if (f == address(accountFactory)) return true;
        for (uint256 i; i < _extraFactories.length; i++) {
            if (_extraFactories[i] == f) return true;
        }
        return false;
    }

    /// @notice Binds the Montra-launched token, one time only, and creates its staking contract here. Every account
    ///         reads its tier (and so its fee) from staking, so the hub never takes a staking address from anyone:
    ///         a contract that reverted, or reported any stake it liked, could freeze or upgrade every account.
    function setUtility(address token) external onlyAdmin {
        if (utilityToken != address(0)) revert AlreadySet();
        if (token == address(0)) revert ZeroAddress();
        utilityToken = token;
        staking = IStakingView(address(new QuantumStaking(IERC20(token))));
        emit UtilitySet(token, address(staking));
    }

    function setFeeCollector(address fc) external onlyAdmin {
        if (feeCollector != address(0)) revert AlreadySet();
        if (fc == address(0)) revert ZeroAddress();
        feeCollector = fc;
        emit FeeCollectorSet(fc);
    }

    function scheduleParams(Params calldata p) external onlyAdmin {
        _checkCaps(p);
        pendingParams = p;
        pendingParamsEta = uint64(block.timestamp + TIMELOCK);
        emit ParamsScheduled(p, pendingParamsEta);
    }

    /// @notice Anyone can apply scheduled parameters once the timelock has passed, unless Q-Day has frozen the
    ///         owner that scheduled them.
    function applyParams() external {
        if (pendingParamsEta == 0) revert NothingScheduled();
        if (!isAdmin(owner)) revert QDayLocked();
        if (block.timestamp < pendingParamsEta) revert TooEarly();
        params = pendingParams;
        pendingParamsEta = 0;
        emit ParamsApplied(params);
    }

    function cancelParams() external onlyAdmin {
        pendingParamsEta = 0;
    }

    // ───────────────────────────── views used by the system ─────────────────────────────

    /// @notice An account of the first factory, fixed at deployment. Used wherever being post-quantum carries
    ///         authority after Q-Day (the hub's admin, account guardians, the ops treasury).
    function isCoreAccount(address a) public view returns (bool) {
        return address(accountFactory) != address(0) && accountFactory.isAccount(a);
    }

    /// @notice An account of the first factory or of a later one. Used for tiers, fees and sponsorship only.
    function isQuantumAccount(address a) public view returns (bool) {
        if (address(accountFactory) == address(0)) return false;
        if (accountFactory.isAccount(a)) return true;
        for (uint256 i; i < _extraFactories.length; i++) {
            (bool ok, bytes memory ret) = _extraFactories[i].staticcall{gas: FACTORY_QUERY_GAS}(
                abi.encodeCall(IAccountRegistry.isAccount, (a))
            );
            if (ok && ret.length >= 32 && abi.decode(ret, (uint256)) == 1) return true;
        }
        return false;
    }

    /// @dev Read with a gas cap: whatever staking answers, a tier lookup can never make an account's call revert.
    function stakedOf(address account) public view returns (uint256) {
        if (address(staking) == address(0)) return 0;
        (bool ok, bytes memory ret) = address(staking).staticcall{gas: STAKING_QUERY_GAS}(
            abi.encodeCall(IStakingView.stakedOf, (account))
        );
        return ok && ret.length >= 32 ? abi.decode(ret, (uint256)) : 0;
    }

    function tierOf(address account) public view returns (uint8) {
        uint256 s = stakedOf(account);
        Params memory p = params;
        if (s == 0) return 0;
        if (s >= p.tier3) return 3;
        if (s >= p.tier2) return 2;
        if (s >= p.tier1) return 1;
        return 0;
    }

    function opFeeFor(address account) external view returns (uint256) {
        uint8 t = tierOf(account);
        Params memory p = params;
        if (t >= 2) return 0;
        if (t == 1) return (uint256(p.opFee) * (10_000 - p.tier1DiscountBps)) / 10_000;
        return p.opFee;
    }

    function mailFeeFor(address sender) external view returns (uint256) {
        return tierOf(sender) >= 1 ? 0 : params.mailFee;
    }

    function isQDay() external view returns (bool) {
        return canary.isQDay();
    }

    function _checkCaps(Params memory p) internal pure {
        if (p.opFee > MAX_OP_FEE || p.mailFee > MAX_MAIL_FEE || p.tier1DiscountBps > 10_000) revert AboveCap();
        if (p.tier1 == 0 || p.tier2 < p.tier1 || p.tier3 < p.tier2) revert AboveCap();
    }
}
