// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoolKey, V4Lib} from "../src/interfaces/IUniswapV4.sol";
import {IMontraLaunchHook} from "../src/interfaces/IMontra.sol";
import {QWOTSSigner} from "./utils/QWOTSSigner.sol";
import {SystemTest} from "./System.t.sol";

/// The whole system suite again, on the official $ANYX token that already trades on Montra (adopted, not launched
/// by us): a fork of mainnet after its launch, the system deployed fresh, then `setUtility` and `setBuybackPool`
/// pointed at the live token and pool, as script/AdoptToken.s.sol does.
///
/// The token's creator fees go to the wallet that launched it, not to the FeeCollector, so the flywheel test below
/// replaces the inherited one: the collector is funded by account fees, and everything after that is the same.
contract OfficialTokenForkTest is SystemTest {
    using QWOTSSigner for QWOTSSigner.Key;

    address internal constant ANYX = 0x6b49bECB1D9558E670DEE26635daF04263F340d6;
    bytes32 internal constant ANYX_POOL = 0x37ad0d81f2fafd7b70d0b72054db9bf1d7f0e0b2fa8810b80eb951cb72c16c45;
    uint256 internal constant ADOPT_FORK_BLOCK = 17_212_864; // after the launch at 17,211,264

    function setUp() public override {
        super.setUp();
        // the live canary address already holds donations at this block; the suite starts from an empty one
        vm.deal(canary.canary(), 0);
    }

    function _forkBlock() internal pure override returns (uint256) {
        return ADOPT_FORK_BLOCK;
    }

    function _launchToken() internal override {
        token = ANYX;
        key = PoolKey(address(0), token, 0x800000, 200, MONTRA_HOOK);
        poolId = V4Lib.poolId(key);
        assertEq(poolId, ANYX_POOL, "the official pool");
    }

    function test_official_adoptedTokenIsWired() public view {
        assertEq(hub.utilityToken(), ANYX);
        assertEq(address(staking.token()), ANYX);
        assertEq(collector.buybackPoolId(), ANYX_POOL);
        assertGt(IERC20(ANYX).totalSupply(), 999_999_000 ether);
    }

    function test_official_creatorFeesAreNotOurs() public {
        // only the pool's recipient can claim, and that is the launch wallet
        assertTrue(IMontraLaunchHook(MONTRA_HOOK).recipientOf(poolId) != address(collector));
        vm.expectRevert();
        collector.claimMontraFees(MONTRA_HOOK, poolId);
    }

    /// Account fees fund the flywheel: stakers earn HYPE and the buyback burns real $ANYX from the live pool.
    function test_flywheel_montraFeesToBuybackBurn() public override {
        _buy(bob, 2 ether);
        uint256 amt = IERC20(token).balanceOf(bob);
        vm.startPrank(bob);
        IERC20(token).approve(address(staking), amt);
        staking.stake(amt);
        vm.stopPrank();

        // fees paid by Quantum Accounts: each op pays the hub's op fee into the collector
        uint256 before = address(collector).balance;
        QWOTSSigner.Key memory k = _key("payer", 0);
        address acc = _addr(k);
        vm.deal(acc, 1 ether);
        for (uint256 i; i < 3; i++) {
            _run(k, _exec(bob, 0.01 ether, ""));
        }
        assertEq(address(collector).balance - before, 3 * hub.opFeeFor(acc), "op fees reach the collector");
        vm.deal(address(collector), address(collector).balance + 2 ether); // a month of fees, in one go

        uint256 total = collector.distributable();
        collector.distribute();
        assertApproxEqAbs(staking.totalRewards(), (total * 3_000) / 10_000, 1, "30% stakers");
        assertGt(collector.buybackReserve(), 0, "50% buyback");

        uint256 deadBefore = IERC20(token).balanceOf(DEAD);
        uint256 chunk = collector.buybackReserve();
        uint256 burned;
        while (true) {
            try collector.buyback(chunk) returns (uint256, uint256 b_) {
                burned = b_;
                break;
            } catch {
                chunk /= 2;
                require(chunk > 0, "no chunk fits");
            }
        }
        emit log_named_decimal_uint("ANYX burned", burned, 18);
        assertGt(burned, 0);
        assertEq(IERC20(token).balanceOf(DEAD) - deadBefore, burned, "bought ANYX burned");

        uint256 hb = bob.balance;
        vm.prank(bob);
        staking.claim();
        assertGt(bob.balance, hb, "staker earns HYPE");
    }
}
