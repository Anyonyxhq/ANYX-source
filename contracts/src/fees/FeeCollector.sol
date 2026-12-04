// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager, IUnlockCallback, PoolKey, SwapParams, V4Lib} from "../interfaces/IUniswapV4.sol";
import {IMontraLaunchHook} from "../interfaces/IMontra.sol";
import {QuantumHub} from "../hub/QuantumHub.sol";
import {QuantumCanary} from "../canary/QuantumCanary.sol";

interface IRewardSink {
    function notifyReward() external payable;
    function totalStaked() external view returns (uint256);
}

/// @title FeeCollector — keyless treasury and flywheel for the utility token
/// @notice Set this contract as the Montra creator-fee recipient at launch. Nobody holds a key to it: anyone can
///         pull the creator fees from the Montra hook (`claimMontraFees`) and then `distribute()` them by fixed rules.
///           - stakersBps → QuantumStaking (HYPE yield for stakers)
///           - canaryBps  → QuantumCanary bounty (grows the Q-Day alarm)
///           - opsBps     → operations treasury (a Quantum Account)
///           - remainder  → buyback reserve: `buyback()` buys the token on its own Montra pool and burns it
///         Buybacks are permissionless but bounded: per-call size cap, minimum interval and a max price move checked
///         after the swap (Montra's hook rejects partial fills, so the whole swap reverts if it would move the price
///         more than `maxImpactBps`). With Montra's pool fee paid in both directions, sandwiching a ≤1% move does
///         not pay. Keepers pick a chunk size that fits (see sdk `planBuyback`).
contract FeeCollector is IUnlockCallback, ReentrancyGuard {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint16 public constant MAX_STAKERS_BPS = 6_000;
    uint16 public constant MAX_CANARY_BPS = 2_000;
    uint16 public constant MAX_OPS_BPS = 3_000;
    uint256 public constant SPLIT_TIMELOCK = 48 hours;
    uint256 internal constant OPS_SEND_GAS = 100_000;

    struct PendingSplit {
        uint16 stakersBps;
        uint16 canaryBps;
        uint16 opsBps;
        address ops;
        uint64 eta;
    }

    QuantumHub public immutable hub;
    IPoolManager public immutable poolManager;

    // Distribution rules
    uint16 public stakersBps;
    uint16 public canaryBps;
    uint16 public opsBps;
    address public opsTreasury;
    PendingSplit public pendingSplit;

    // Buyback configuration
    PoolKey public buybackKey;
    bytes32 public buybackPoolId;
    uint256 public maxBuybackIn = 1 ether; // HYPE per call
    uint64 public minBuybackInterval = 12; // seconds
    uint16 public maxImpactBps = 100; // max price move per buyback (1%)
    uint64 public lastBuyback; // start of the current buyback window
    uint256 public windowSpent; // HYPE spent by buybacks in the current window

    // Accounting
    uint256 public buybackReserve;
    uint256 public totalBurned; // utility tokens sent to DEAD by buybacks
    uint256 public totalHypeSpent;
    uint256 public totalToStakers;
    uint256 public totalToCanary;
    uint256 public totalToOps;
    uint256 public totalMontraClaimed;

    event MontraFeesClaimed(bytes32 indexed poolId, uint256 amount);
    event Distributed(uint256 stakers, uint256 canary, uint256 ops, uint256 buyback);
    event Buyback(uint256 hypeIn, uint256 tokensBurned);
    event SplitScheduled(uint16 stakersBps, uint16 canaryBps, uint16 opsBps, address opsTreasury, uint64 eta);
    event SplitSet(uint16 stakersBps, uint16 canaryBps, uint16 opsBps, address opsTreasury);
    event BuybackPoolSet(bytes32 poolId);
    event BuybackLimitsSet(uint256 maxIn, uint64 interval, uint16 maxImpactBps);

    error NotAdmin();
    error AboveCap();
    error NotPoolManager();
    error BuybackNotReady();
    error BadPool();
    error SendFailed();
    error ImpactTooHigh();

    constructor(QuantumHub hub_, IPoolManager poolManager_, uint16 stakersBps_, uint16 canaryBps_, uint16 opsBps_, address ops_)
    {
        hub = hub_;
        poolManager = poolManager_;
        _setSplit(stakersBps_, canaryBps_, opsBps_, ops_);
    }

    modifier onlyAdmin() {
        if (!hub.isAdmin(msg.sender)) revert NotAdmin();
        _;
    }

    receive() external payable {}

    // ───────────────────────────── Montra creator fees ─────────────────────────────

    /// @notice Permissionless: pulls this pool's creator fees from the Montra hook into this contract. What counts as
    ///         claimed is what arrived, measured here, not what the hook says: any contract can be passed as `hook`.
    function claimMontraFees(address hook, bytes32 poolId) external nonReentrant returns (uint256 amount) {
        uint256 before = address(this).balance;
        IMontraLaunchHook(hook).sweep(poolId);
        IMontraLaunchHook(hook).claim(poolId, address(this));
        amount = address(this).balance - before;
        totalMontraClaimed += amount;
        emit MontraFeesClaimed(poolId, amount);
    }

    /// @notice This contract is the pool's recipient, so only it can lower the Montra fee. Admin-gated.
    function lowerMontraFee(address hook, bytes32 poolId, uint24 totalFee) external onlyAdmin {
        IMontraLaunchHook(hook).lowerTotalFee(poolId, totalFee);
    }

    // ───────────────────────────── distribution ─────────────────────────────

    function distributable() public view returns (uint256) {
        return address(this).balance - buybackReserve;
    }

    /// @notice Permissionless: splits everything not yet distributed by the fixed rules. No recipient can block it:
    ///         a share that cannot be delivered stays in the buyback reserve.
    function distribute() public nonReentrant {
        uint256 amount = distributable();
        if (amount == 0) return;
        uint256 toStakers = (amount * stakersBps) / 10_000;
        uint256 toCanary = (amount * canaryBps) / 10_000;
        uint256 toOps = (amount * opsBps) / 10_000;

        // Keep the stakers' share in the buyback until staking exists AND someone stakes: rewards queued while
        // nothing is staked would all go to whoever stakes first (even 1 wei).
        address staking = address(hub.staking());
        if (staking == address(0) || IRewardSink(staking).totalStaked() == 0) toStakers = 0;
        // After Q-Day the canary has done its job, and its address is in an attacker's hands (who could make it
        // revert via EIP-7702), so stop funding it.
        if (hub.isQDay()) toCanary = 0;
        // After Q-Day an elliptic-curve ops treasury is the attacker's, and a frozen admin cannot move it: its
        // share stays in the buyback reserve unless the treasury is a Quantum Account of the first factory.
        if (hub.isQDay() && !hub.isCoreAccount(opsTreasury)) toOps = 0;

        if (toStakers > 0) {
            IRewardSink(staking).notifyReward{value: toStakers}();
            totalToStakers += toStakers;
        }
        if (toCanary > 0) {
            try hub.canary().fund{value: toCanary}() {
                totalToCanary += toCanary;
            } catch {
                toCanary = 0;
            }
        }
        if (toOps > 0) {
            // opsTreasury may be an elliptic-curve address that an attacker controls after Q-Day (and can make
            // revert via EIP-7702), while a frozen admin cannot change it: never let it block distribution.
            (bool ok,) = payable(opsTreasury).call{value: toOps, gas: OPS_SEND_GAS}("");
            if (ok) totalToOps += toOps;
            else toOps = 0;
        }
        uint256 toBuyback = amount - toStakers - toCanary - toOps;
        buybackReserve += toBuyback;
        emit Distributed(toStakers, toCanary, toOps, toBuyback);
    }

    // ───────────────────────────── buyback & burn ─────────────────────────────

    /// @notice Permissionless: spends up to `amountIn` HYPE from the reserve buying the utility token on its Montra
    ///         pool and burns everything bought.
    ///         Rate limit: at most `maxBuybackIn` HYPE per window of `minBuybackInterval` seconds, across all calls.
    ///         A tiny call only uses up its own amount of the window, so nobody can block keepers with dust calls.
    function buyback(uint256 amountIn) external nonReentrant returns (uint256 spent, uint256 burned) {
        if (buybackPoolId == bytes32(0)) revert BuybackNotReady();
        if (block.timestamp >= lastBuyback + minBuybackInterval) {
            lastBuyback = uint64(block.timestamp);
            windowSpent = 0;
        }
        uint256 room = maxBuybackIn > windowSpent ? maxBuybackIn - windowSpent : 0;
        if (amountIn > room) amountIn = room;
        if (amountIn > buybackReserve) amountIn = buybackReserve;
        if (amountIn == 0) revert BuybackNotReady();

        uint160 sqrtP = V4Lib.sqrtPriceX96(poolManager, buybackPoolId);
        // Selling HYPE (currency0) for the token lowers sqrtPrice. price ∝ sqrtP², so a price move of
        // maxImpactBps is (about) a sqrtPrice move of maxImpactBps / 2.
        uint160 limit = uint160((uint256(sqrtP) * (20_000 - maxImpactBps)) / 20_000);

        (spent, burned) = abi.decode(poolManager.unlock(abi.encode(amountIn, limit)), (uint256, uint256));
        buybackReserve -= spent;
        windowSpent += spent;
        totalHypeSpent += spent;
        totalBurned += burned;
        emit Buyback(spent, burned);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (uint256 amountIn, uint160 limit) = abi.decode(data, (uint256, uint160));
        PoolKey memory key = buybackKey;
        int256 delta = poolManager.swap(key, SwapParams(true, -int256(amountIn), V4Lib.MIN_SQRT_PRICE + 1), "");
        if (V4Lib.sqrtPriceX96(poolManager, buybackPoolId) < limit) revert ImpactTooHigh();
        int128 a0 = V4Lib.amount0(delta);
        int128 a1 = V4Lib.amount1(delta);
        uint256 pay = a0 < 0 ? uint256(uint128(-a0)) : 0;
        uint256 got = a1 > 0 ? uint256(uint128(a1)) : 0;
        if (pay > 0) poolManager.settle{value: pay}();
        if (got > 0) poolManager.take(key.currency1, DEAD, got);
        return abi.encode(pay, got);
    }

    // ───────────────────────────── admin (hard-capped; the split is timelocked) ─────────────────────────────

    /// @notice One-time: the Montra pool of the utility token (native HYPE / token, dynamic fee, Montra hook).
    function setBuybackPool(PoolKey calldata key) external onlyAdmin {
        if (buybackPoolId != bytes32(0)) revert BadPool();
        if (key.currency0 != address(0) || key.currency1 != hub.utilityToken()) revert BadPool();
        bytes32 id = V4Lib.poolId(key);
        if (V4Lib.sqrtPriceX96(poolManager, id) == 0) revert BadPool();
        buybackKey = key;
        buybackPoolId = id;
        emit BuybackPoolSet(id);
    }

    function setBuybackLimits(uint256 maxIn, uint64 interval, uint16 maxImpact) external onlyAdmin {
        if (maxIn > 10 ether || interval < 5 || maxImpact > 200 || maxImpact == 0) revert AboveCap();
        maxBuybackIn = maxIn;
        minBuybackInterval = interval;
        maxImpactBps = maxImpact;
        emit BuybackLimitsSet(maxIn, interval, maxImpact);
    }

    /// @notice Split changes are public for 48 hours before anyone can apply them.
    function scheduleSplit(uint16 stakersBps_, uint16 canaryBps_, uint16 opsBps_, address ops_) external onlyAdmin {
        _checkSplit(stakersBps_, canaryBps_, opsBps_, ops_);
        pendingSplit = PendingSplit(stakersBps_, canaryBps_, opsBps_, ops_, uint64(block.timestamp + SPLIT_TIMELOCK));
        emit SplitScheduled(stakersBps_, canaryBps_, opsBps_, ops_, pendingSplit.eta);
    }

    /// @notice Anyone applies a scheduled split after the timelock, unless Q-Day has frozen the admin that scheduled
    ///         it (it could redirect the ops share to an attacker's address).
    function applySplit() external {
        PendingSplit memory p = pendingSplit;
        if (p.eta == 0 || block.timestamp < p.eta) revert BuybackNotReady();
        if (!hub.isAdmin(hub.owner())) revert NotAdmin();
        delete pendingSplit;
        _setSplit(p.stakersBps, p.canaryBps, p.opsBps, p.ops);
    }

    function _checkSplit(uint16 s, uint16 c, uint16 o, address ops_) internal pure {
        if (s > MAX_STAKERS_BPS || c > MAX_CANARY_BPS || o > MAX_OPS_BPS) revert AboveCap();
        if (o > 0 && ops_ == address(0)) revert AboveCap();
    }

    function _setSplit(uint16 s, uint16 c, uint16 o, address ops_) internal {
        _checkSplit(s, c, o, ops_);
        stakersBps = s;
        canaryBps = c;
        opsBps = o;
        opsTreasury = ops_;
        emit SplitSet(s, c, o, ops_);
    }
}
