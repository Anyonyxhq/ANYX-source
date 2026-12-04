// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PackedUserOperation} from "../src/interfaces/IERC4337.sol";
import {IPoolManager} from "../src/interfaces/IUniswapV4.sol";
import {IMontraRouter, MontraSwap} from "../src/interfaces/IMontra.sol";
import {QuantumAccount} from "../src/account/QuantumAccount.sol";
import {QuantumAccountFactory} from "../src/account/QuantumAccountFactory.sol";
import {QuantumHub} from "../src/hub/QuantumHub.sol";
import {QuantumCanary} from "../src/canary/QuantumCanary.sol";
import {QuantumStaking} from "../src/staking/QuantumStaking.sol";
import {FeeCollector} from "../src/fees/FeeCollector.sol";
import {QWOTSSigner} from "./utils/QWOTSSigner.sol";
import {SystemBase} from "./utils/SystemBase.sol";

/// End-to-end on an Elysium mainnet fork: real EntryPoint v0.7, real Montra factory/hook/router, real v4 PoolManager.
contract SystemTest is SystemBase {
    using QWOTSSigner for QWOTSSigner.Key;

    address bob = makeAddr("bob");

    // ───────────────────────────── canary ─────────────────────────────

    function test_canary_isNothingUpMySleevePoint() public {
        uint256 P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
        uint256 x = canary.pubX();
        uint256 y = canary.pubY();
        assertEq(mulmod(y, y, P), addmod(mulmod(mulmod(x, x, P), x, P), 7, P), "on curve");
        assertEq(y & 1, 0, "even y");
        assertEq(x, uint256(sha256(abi.encodePacked(canary.TAG(), canary.counter()))), "x = sha256(tag||ctr)");
        assertEq(canary.canary(), address(uint160(uint256(keccak256(abi.encodePacked(x, y))))), "address");
        emit log_named_address("canary address", canary.canary());
        emit log_named_uint("canary counter", canary.counter());
    }

    function test_canary_trigger_onlyOnBalanceDrop() public {
        canary.fund{value: 1 ether}();
        assertEq(canary.bounty(), 1 ether);
        assertEq(canary.floor(), 1 ether);
        assertFalse(canary.isQDay());
        vm.expectRevert(QuantumCanary.NotBroken.selector);
        canary.trigger();

        // A direct transfer raises the bounty; poke records it.
        vm.deal(address(this), 1 ether);
        (bool ok,) = canary.canary().call{value: 0.5 ether}("");
        assertTrue(ok);
        canary.poke();
        assertEq(canary.floor(), 1.5 ether);

        // Simulate the canary key being broken: funds leave the NUMS address.
        vm.deal(canary.canary(), 0.2 ether);
        assertTrue(canary.isQDay(), "evidence visible before trigger()");
        canary.trigger();
        assertTrue(canary.triggered());
    }

    // ───────────────────────────── account basics ─────────────────────────────

    function test_account_createAndSend_payesOpFee() public {
        QWOTSSigner.Key memory k = _key("alice", 0);
        address acc = _addr(k);
        vm.deal(acc, 5 ether);
        _run(k, _exec(bob, 1 ether, ""));

        assertEq(bob.balance, 1 ether);
        assertTrue(factory.isAccount(acc));
        assertEq(address(collector).balance, 0.0001 ether, "op fee");
        assertTrue(QuantumAccount(payable(acc)).isLeafUsed(k.root(), 0));
    }

    function test_account_reusedLeafRejected() public {
        QWOTSSigner.Key memory k = _key("alice", 0);
        address acc = _addr(k);
        vm.deal(acc, 5 ether);
        _run(k, _exec(bob, 1 ether, ""));

        PackedUserOperation memory op = _signWithLeaf(_op(acc, _exec(bob, 1 ether, "")), k, 0);
        vm.expectRevert(); // FailedOp AA24 signature error
        _submit(op);
        assertEq(bob.balance, 1 ether);
    }

    function test_account_foreignKeyRejected() public {
        QWOTSSigner.Key memory k = _key("alice", 0);
        QWOTSSigner.Key memory mallory = _key("mallory", 0);
        address acc = _addr(k);
        vm.deal(acc, 5 ether);
        _run(k, _exec(bob, 0.1 ether, ""));

        PackedUserOperation memory op = _signWithLeaf(_op(acc, _exec(bob, 4 ether, "")), mallory, 3);
        vm.expectRevert();
        _submit(op);
    }

    function test_account_rotateKey() public {
        QWOTSSigner.Key memory k0 = _key("alice", 0);
        QWOTSSigner.Key memory k1 = _key("alice", 1);
        address acc = _addr(k0);
        vm.deal(acc, 5 ether);
        _run(k0, _exec(acc, 0, abi.encodeCall(QuantumAccount.rotateKey, (k1.root(), k1.pubSeed))));
        assertEq(QuantumAccount(payable(acc)).root(), k1.root());
        assertEq(QuantumAccount(payable(acc)).epoch(), 1);

        // Old tree is dead, new tree works.
        PackedUserOperation memory stale = _signWithLeaf(_op(acc, _exec(bob, 1 ether, "")), k0, 5);
        vm.expectRevert();
        _submit(stale);

        PackedUserOperation memory fresh = _op(acc, _exec(bob, 1 ether, ""));
        _submit(_sign(fresh, k1));
        assertEq(bob.balance, 1 ether);
    }

    // ───────────────────────────── trading Montra tokens from the account ─────────────────────────────

    function test_trade_buyAndSellFromQuantumAccount() public {
        QWOTSSigner.Key memory k = _key("trader", 0);
        address acc = _addr(k);
        vm.deal(acc, 5 ether);

        bytes memory buy = abi.encodeCall(
            IMontraRouter.swapExactIn, (MontraSwap(key, true, 1 ether, 0, acc, block.timestamp + 600))
        );
        _run(k, _exec(address(MONTRA_ROUTER), 1 ether, buy));
        uint256 bal = IERC20(token).balanceOf(acc);
        assertGt(bal, 0, "bought");

        uint256 hypeBefore = acc.balance;
        QuantumAccount.Call[] memory calls = new QuantumAccount.Call[](2);
        calls[0] = QuantumAccount.Call(token, 0, abi.encodeCall(IERC20.approve, (address(MONTRA_ROUTER), bal / 2)));
        calls[1] = QuantumAccount.Call(
            address(MONTRA_ROUTER),
            0,
            abi.encodeCall(
                IMontraRouter.swapExactIn,
                (MontraSwap(key, false, uint128(bal / 2), 0, acc, block.timestamp + 600))
            )
        );
        _run(k, _batch(calls));
        assertEq(IERC20(token).balanceOf(acc), bal - bal / 2, "sold half");
        assertGt(acc.balance, hypeBefore - 0.01 ether, "received HYPE back");
    }

    // ───────────────────────────── token utility: staking tiers ─────────────────────────────

    function _stakeAll(QWOTSSigner.Key memory k, address acc) internal returns (uint256 amt) {
        amt = IERC20(token).balanceOf(acc);
        QuantumAccount.Call[] memory calls = new QuantumAccount.Call[](2);
        calls[0] = QuantumAccount.Call(token, 0, abi.encodeCall(IERC20.approve, (address(staking), amt)));
        calls[1] = QuantumAccount.Call(address(staking), 0, abi.encodeCall(QuantumStaking.stake, (amt)));
        _run(k, _batch(calls));
    }

    function _buyInto(QWOTSSigner.Key memory k, address acc, uint256 hype) internal {
        bytes memory buy = abi.encodeCall(
            IMontraRouter.swapExactIn, (MontraSwap(key, true, uint128(hype), 0, acc, block.timestamp + 600))
        );
        _run(k, _exec(address(MONTRA_ROUTER), hype, buy));
    }

    function test_utility_stakeUnlocksTierAndWaivesFee() public {
        QWOTSSigner.Key memory k = _key("staker", 0);
        address acc = _addr(k);
        vm.deal(acc, 10 ether);
        _buyInto(k, acc, 1 ether);
        uint256 amt = _stakeAll(k, acc);
        emit log_named_decimal_uint("staked tokens", amt, 18);

        uint8 tier = hub.tierOf(acc);
        assertGe(tier, 2, "tier 2+");
        assertEq(hub.opFeeFor(acc), 0, "fee waived");

        uint256 fcBefore = address(collector).balance;
        _run(k, _exec(bob, 0.1 ether, ""));
        assertEq(address(collector).balance, fcBefore, "no op fee charged");
    }

    function test_utility_tier1HalfFee() public {
        assertEq(hub.opFeeFor(bob), 0.0001 ether);
        // give bob exactly tier-1 stake
        _buy(bob, 1 ether);
        vm.startPrank(bob);
        IERC20(token).approve(address(staking), 100_000 ether);
        staking.stake(100_000 ether);
        vm.stopPrank();
        assertEq(hub.tierOf(bob), 1);
        assertEq(hub.opFeeFor(bob), 0.00005 ether);
        assertEq(hub.mailFeeFor(bob), 0);
    }

    function test_utility_unstakeCooldownDropsTier() public {
        _buy(bob, 1 ether);
        uint256 amt = IERC20(token).balanceOf(bob);
        vm.startPrank(bob);
        IERC20(token).approve(address(staking), amt);
        staking.stake(amt);
        assertEq(hub.tierOf(bob), 3);
        staking.requestUnstake(amt);
        assertEq(hub.tierOf(bob), 0, "cooling-down stake does not count");
        vm.expectRevert(QuantumStaking.Locked.selector);
        staking.withdraw();
        vm.warp(block.timestamp + 7 days);
        staking.withdraw();
        vm.stopPrank();
        assertEq(IERC20(token).balanceOf(bob), amt);
    }

    // ───────────────────────────── token utility: agent session keys ─────────────────────────────

    function test_utility_sessionKeysNeedTier2() public {
        QWOTSSigner.Key memory k = _key("owner", 0);
        QWOTSSigner.Key memory agent = _key("agent", 0);
        address acc = _addr(k);
        vm.deal(acc, 10 ether);

        address[] memory targets = new address[](1);
        targets[0] = address(MONTRA_ROUTER);
        bytes memory add = _exec(
            acc,
            0,
            abi.encodeCall(
                QuantumAccount.addSession,
                (agent.root(), agent.pubSeed, uint48(block.timestamp + 1 days), uint128(0.5 ether), uint128(0.25 ether), targets)
            )
        );

        // Tier 0: the call inside the op reverts with TierTooLow, so the session is not added.
        _run(k, add);
        (,,, bool active,,) = QuantumAccount(payable(acc)).sessions(agent.root());
        assertFalse(active, "tier 0 cannot add sessions");

        // Stake to tier 2+, then it works.
        _buyInto(k, acc, 1 ether);
        _stakeAll(k, acc);
        _run(k, add);
        (,,, active,,) = QuantumAccount(payable(acc)).sessions(agent.root());
        assertTrue(active);

        // The agent trades within limits using its own PQ tree.
        uint256 before = IERC20(token).balanceOf(acc);
        bytes memory buy = abi.encodeCall(
            IMontraRouter.swapExactIn, (MontraSwap(key, true, 0.1 ether, 0, acc, block.timestamp + 600))
        );
        PackedUserOperation memory op = _op(acc, _exec(address(MONTRA_ROUTER), 0.1 ether, buy));
        op.signature = agent.sessionSig(0, EP.getUserOpHash(op));
        _submit(op);
        assertGt(IERC20(token).balanceOf(acc), before, "agent bought");

        // Not whitelisted target → rejected at validation.
        op = _op(acc, _exec(bob, 0.1 ether, ""));
        op.signature = agent.sessionSig(1, EP.getUserOpHash(op));
        vm.expectRevert();
        _submit(op);

        // Above the per-call value cap → rejected.
        op = _op(acc, _exec(address(MONTRA_ROUTER), 1 ether, buy));
        op.signature = agent.sessionSig(2, EP.getUserOpHash(op));
        vm.expectRevert();
        _submit(op);

        // Session can never administer the account (e.g. rotate the master key).
        op = _op(acc, _exec(acc, 0, abi.encodeCall(QuantumAccount.rotateKey, (bytes32(uint256(1)), bytes32(0)))));
        op.signature = agent.sessionSig(3, EP.getUserOpHash(op));
        vm.expectRevert();
        _submit(op);

        // Lifetime budget 0.25 HYPE counts call value plus each op's maximum gas cost (4.06M gas at 1 gwei here):
        // 0.1 + gas already spent; one more 0.1 fits, the next one does not.
        uint256 maxGas = (1_000_000 + 3_000_000 + 60_000) * uint256(1 gwei);
        op = _op(acc, _exec(address(MONTRA_ROUTER), 0.1 ether, buy));
        op.signature = agent.sessionSig(4, EP.getUserOpHash(op));
        _submit(op);
        (,,,,, uint128 spentValue) = QuantumAccount(payable(acc)).sessions(agent.root());
        assertEq(spentValue, 0.2 ether + 2 * maxGas);
        op = _op(acc, _exec(address(MONTRA_ROUTER), 0.1 ether, buy));
        op.signature = agent.sessionSig(5, EP.getUserOpHash(op));
        vm.expectRevert();
        _submit(op);

        // A revoked session cannot be re-added to reset its budget.
        _run(k, _exec(acc, 0, abi.encodeCall(QuantumAccount.revokeSession, (agent.root()))));
        _run(k, add);
        (,,, active,,) = QuantumAccount(payable(acc)).sessions(agent.root());
        assertFalse(active, "re-adding a used session root is refused");
    }

    /// A session key must not be able to drain the account through gas: the signer picks the op's fees and can
    /// bundle it itself, so a huge priority fee would be paid from the account to the signer's beneficiary.
    function test_utility_sessionCannotDrainThroughGas() public {
        QWOTSSigner.Key memory k = _key("owner2", 0);
        QWOTSSigner.Key memory agent = _key("agent2", 0);
        address acc = _addr(k);
        vm.deal(acc, 10 ether);
        _buyInto(k, acc, 1 ether);
        _stakeAll(k, acc);
        address[] memory targets = new address[](1);
        targets[0] = bob;
        _run(
            k,
            _exec(
                acc,
                0,
                abi.encodeCall(
                    QuantumAccount.addSession,
                    (agent.root(), agent.pubSeed, uint48(block.timestamp + 1 days), uint128(0.01 ether), uint128(0.05 ether), targets)
                )
            )
        );

        // Zero value, but 10,000 gwei of priority fee and bloated limits: its max gas cost far exceeds the budget.
        PackedUserOperation memory op = _op(acc, _exec(bob, 0, ""));
        op.gasFees = bytes32((uint256(10_000 gwei) << 128) | uint256(10_000 gwei));
        op.preVerificationGas = 5_000_000;
        op.signature = agent.sessionSig(0, EP.getUserOpHash(op));
        uint256 before = acc.balance + EP.balanceOf(acc);
        vm.expectRevert();
        _submit(op);
        assertEq(acc.balance + EP.balanceOf(acc), before, "nothing left the account");

        // A plainly priced op within budget still works and is charged value + max gas.
        op = _op(acc, _exec(bob, 0.01 ether, ""));
        op.signature = agent.sessionSig(1, EP.getUserOpHash(op));
        _submit(op);
        (,,,,, uint128 spentValue) = QuantumAccount(payable(acc)).sessions(agent.root());
        assertEq(spentValue, 0.01 ether + (1_000_000 + 3_000_000 + 60_000) * uint256(1 gwei));
    }

    /// Later account versions get their own factory, added through the timelock; existing accounts keep standing.
    function test_hub_extraFactoryIsTimelockedAndAppendOnly() public {
        QWOTSSigner.Key memory k = _key("v2user", 0);
        QuantumAccountFactory v2 = new QuantumAccountFactory(EP, hub);
        address acc2 = address(v2.createAccount(k.root(), k.pubSeed, 0));
        assertFalse(hub.isQuantumAccount(acc2), "unknown factory");

        vm.expectRevert(QuantumHub.AlreadySet.selector);
        hub.scheduleFactory(address(factory)); // the first factory is already in
        hub.scheduleFactory(address(v2));
        vm.expectRevert(QuantumHub.TooEarly.selector);
        hub.applyFactory();
        vm.warp(block.timestamp + 48 hours);
        hub.applyFactory();
        assertTrue(hub.isQuantumAccount(acc2), "v2 account recognised");
        vm.expectRevert(QuantumHub.AlreadySet.selector);
        hub.scheduleFactory(address(v2));

        vm.prank(bob);
        vm.expectRevert(QuantumHub.NotOwner.selector);
        hub.scheduleFactory(address(0xBEEF));
    }

    function test_feeSplit_isTimelocked() public {
        collector.scheduleSplit(4_000, 1_000, 500, ops);
        vm.expectRevert();
        collector.applySplit();
        vm.warp(block.timestamp + 48 hours);
        collector.applySplit();
        assertEq(collector.stakersBps(), 4_000);
        assertEq(collector.opsBps(), 500);
        vm.expectRevert(FeeCollector.AboveCap.selector);
        collector.scheduleSplit(4_000, 1_000, 3_001, ops);
    }

    // ───────────────────────────── token utility: gasless (paymaster) ─────────────────────────────

    function test_utility_tier3Gasless() public {
        QWOTSSigner.Key memory k = _key("whale", 0);
        address acc = _addr(k);
        vm.deal(acc, 10 ether);
        _buyInto(k, acc, 1 ether);
        _stakeAll(k, acc);
        assertEq(hub.tierOf(acc), 3);
        paymaster.deposit{value: 1 ether}();

        uint256 balBefore = acc.balance;
        PackedUserOperation memory op = _sponsoredOp(acc, _exec(bob, 0.25 ether, ""));
        _submit(_sign(op, k));

        assertEq(bob.balance, 0.25 ether);
        assertEq(acc.balance, balBefore - 0.25 ether, "account paid zero gas, zero fee");
        assertLt(paymaster.depositBalance(), 1 ether, "paymaster paid");
    }

    /// A tier-3 account bundling its own sponsored ops must not turn the paymaster deposit into a tip for itself.
    function test_utility_paymasterRefusesInflatedGas() public {
        QWOTSSigner.Key memory k = _key("whale2", 0);
        address acc = _addr(k);
        vm.deal(acc, 10 ether);
        _buyInto(k, acc, 1 ether);
        _stakeAll(k, acc);
        paymaster.deposit{value: 1 ether}();

        PackedUserOperation memory op = _sponsoredOp(acc, _exec(bob, 0, ""));
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei)); // a priority fee
        op = _sign(op, k);
        vm.expectRevert();
        _submit(op);

        op = _sponsoredOp(acc, _exec(bob, 0, ""));
        op.preVerificationGas = 2_000_000; // bloated preVerificationGas
        op = _sign(op, k);
        vm.expectRevert();
        _submit(op);

        op = _sponsoredOp(acc, _exec(bob, 0, ""));
        op.accountGasLimits = bytes32((uint256(1_000_000) << 128) | uint256(8_000_000)); // bloated call gas
        op = _sign(op, k);
        vm.expectRevert();
        _submit(op);
    }

    /// Sponsored ops: no priority fee and modest limits, as the SDK builds them.
    function _sponsoredOp(address acc, bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op = _op(acc, callData);
        op.accountGasLimits = bytes32((uint256(1_000_000) << 128) | uint256(1_500_000));
        op.gasFees = bytes32(uint256(2 gwei));
        op.paymasterAndData = abi.encodePacked(address(paymaster), uint128(300_000), uint128(100_000));
    }

    function test_utility_paymasterRefusesTier0() public {
        QWOTSSigner.Key memory k = _key("pleb", 0);
        address acc = _addr(k);
        vm.deal(acc, 1 ether);
        _run(k, _exec(bob, 0.1 ether, ""));
        paymaster.deposit{value: 1 ether}();
        PackedUserOperation memory op = _sponsoredOp(acc, _exec(bob, 0.1 ether, ""));
        op = _sign(op, k);
        vm.expectRevert();
        _submit(op);
    }

    // ───────────────────────────── flywheel: Montra fees → stakers / canary / ops / buyback-burn ─────────────────

    function test_flywheel_montraFeesToBuybackBurn() public virtual {
        // A staker exists so rewards accrue.
        _buy(bob, 2 ether);
        uint256 amt = IERC20(token).balanceOf(bob);
        vm.startPrank(bob);
        IERC20(token).approve(address(staking), amt);
        staking.stake(amt);
        vm.stopPrank();

        // Organic trading generates creator fees in HYPE.
        address trader = makeAddr("trader");
        for (uint256 i; i < 5; i++) {
            uint256 got = _buy(trader, 3 ether);
            _sell(trader, got / 2);
        }

        uint256 claimed = collector.claimMontraFees(MONTRA_HOOK, poolId);
        emit log_named_decimal_uint("montra creator fees claimed (HYPE)", claimed, 18);
        assertGt(claimed, 0, "creator fees reach the keyless collector");

        uint256 total = collector.distributable();
        collector.distribute();
        assertApproxEqAbs(staking.totalRewards(), (total * 3_000) / 10_000, 1, "30% stakers");
        assertApproxEqAbs(canary.bounty(), (total * 1_000) / 10_000, 1, "10% canary");
        assertApproxEqAbs(ops.balance, (total * 1_000) / 10_000, 1, "10% ops");
        assertGt(collector.buybackReserve(), 0, "50% buyback");
        assertGt(staking.earned(bob), 0, "staker earns HYPE");

        uint256 deadBefore = IERC20(token).balanceOf(DEAD);
        // Too big a chunk for a young pool → reverts on price impact; keepers halve until it fits.
        uint256 chunk = collector.buybackReserve();
        uint256 spent;
        uint256 burned;
        while (true) {
            try collector.buyback(chunk) returns (uint256 s_, uint256 b_) {
                (spent, burned) = (s_, b_);
                break;
            } catch {
                chunk /= 2;
                require(chunk > 0, "no chunk fits");
            }
        }
        emit log_named_decimal_uint("buyback HYPE spent", spent, 18);
        emit log_named_decimal_uint("tokens burned", burned, 18);
        assertGt(burned, 0);
        assertEq(IERC20(token).balanceOf(DEAD) - deadBefore, burned, "bought tokens burned");

        // Rate limit
        if (collector.buybackReserve() > 0) {
            vm.expectRevert();
            collector.buyback(1 ether);
        }

        // Staker claims real yield in HYPE.
        uint256 hb = bob.balance;
        vm.prank(bob);
        staking.claim();
        assertGt(bob.balance, hb);
    }

    // ───────────────────────────── Q-Day ─────────────────────────────

    function _breakCanary() internal {
        canary.fund{value: 1 ether}();
        vm.deal(canary.canary(), 0); // the "quantum attacker" drains the NUMS address
        canary.trigger();
    }

    function test_qday_freezesEllipticCurveAdmin() public {
        assertTrue(hub.isAdmin(address(this)));
        _breakCanary();
        assertFalse(hub.isAdmin(address(this)), "EC owner frozen");
        (uint128 a, uint128 b, uint16 c, uint96 d, uint96 e, uint96 f) = hub.params();
        vm.expectRevert(QuantumHub.QDayLocked.selector);
        hub.scheduleParams(QuantumHub.Params(a, b, c, d, e, f));
        vm.expectRevert(); // FeeCollector admin goes through hub.isAdmin
        collector.setBuybackLimits(1 ether, 12, 50);
    }

    function test_qday_distributionKeepsFlowingWithoutCanary() public {
        address staker = makeAddr("staker");
        uint256 amt = _buy(staker, 1 ether);
        vm.startPrank(staker);
        IERC20(token).approve(address(staking), amt);
        staking.stake(amt);
        vm.stopPrank();
        _breakCanary();
        vm.deal(address(collector), 1 ether);
        uint256 bountyBefore = canary.bounty();
        collector.distribute();
        assertEq(canary.bounty(), bountyBefore, "no more canary funding after Q-Day");
        assertEq(staking.totalRewards(), 0.3 ether, "stakers still 30%");
        // the canary's 10% and the ops 10% (an elliptic-curve treasury is the attacker's after Q-Day) stay in the buyback
        assertEq(collector.buybackReserve(), 0.7 ether, "canary and EC ops shares redirected to buyback");
    }

    function test_qday_quantumOwnerKeepsControl() public {
        QWOTSSigner.Key memory k = _key("dao", 0);
        address acc = _addr(k);
        vm.deal(acc, 1 ether);
        hub.transferOwnership(acc);
        _run(k, _exec(address(hub), 0, abi.encodeCall(QuantumHub.acceptOwnership, ())));
        assertEq(hub.owner(), acc);

        _breakCanary();
        assertTrue(hub.isAdmin(acc), "PQ owner survives Q-Day");
        (uint128 a, uint128 b, uint16 c, uint96 d, uint96 e, uint96 f) = hub.params();
        _run(k, _exec(address(hub), 0, abi.encodeCall(QuantumHub.scheduleParams, (QuantumHub.Params(a / 2, b, c, d, e, f)))));
        assertGt(hub.pendingParamsEta(), 0);
    }

    function test_recovery_beforeQDay_ecGuardiansWork() public {
        QWOTSSigner.Key memory k = _key("alice", 0);
        QWOTSSigner.Key memory fresh = _key("alice-new", 0);
        address acc = _addr(k);
        vm.deal(acc, 1 ether);
        address g1 = makeAddr("g1");
        address g2 = makeAddr("g2");
        address[] memory gs = new address[](2);
        gs[0] = g1;
        gs[1] = g2;
        _run(k, _exec(acc, 0, abi.encodeCall(QuantumAccount.setGuardians, (gs, 2))));

        vm.prank(g1);
        QuantumAccount(payable(acc)).proposeRecovery(fresh.root(), fresh.pubSeed);
        (,,, uint64 id) = QuantumAccount(payable(acc)).recovery();
        vm.prank(g2);
        QuantumAccount(payable(acc)).approveRecovery(id);

        vm.expectRevert(QuantumAccount.RecoveryNotReady.selector);
        QuantumAccount(payable(acc)).executeRecovery();
        vm.warp(block.timestamp + 3 days);
        QuantumAccount(payable(acc)).executeRecovery();
        assertEq(QuantumAccount(payable(acc)).root(), fresh.root());
    }

    function test_recovery_afterQDay_onlyQuantumGuardiansCount() public {
        QWOTSSigner.Key memory k = _key("alice", 0);
        QWOTSSigner.Key memory guardianKey = _key("bob-guardian", 0);
        QWOTSSigner.Key memory fresh = _key("alice-new", 0);
        address acc = _addr(k);
        address qGuardian = _addr(guardianKey);
        vm.deal(acc, 1 ether);
        vm.deal(qGuardian, 1 ether);
        _run(guardianKey, _exec(bob, 0, "")); // deploy guardian's account

        address ecGuardian = makeAddr("ecGuardian");
        address[] memory gs = new address[](2);
        gs[0] = ecGuardian;
        gs[1] = qGuardian;
        _run(k, _exec(acc, 0, abi.encodeCall(QuantumAccount.setGuardians, (gs, 1))));

        _breakCanary();

        // An elliptic-curve guardian (possibly a quantum attacker) can no longer propose (or wipe proposals).
        vm.prank(ecGuardian);
        vm.expectRevert(QuantumAccount.NotGuardian.selector);
        QuantumAccount(payable(acc)).proposeRecovery(keccak256("attacker"), bytes32(uint256(1)));

        // The quantum guardian proposes with a PQ-signed op: it counts.
        _run(guardianKey, _exec(acc, 0, abi.encodeCall(QuantumAccount.proposeRecovery, (fresh.root(), fresh.pubSeed))));
        (,, uint64 readyAt,) = QuantumAccount(payable(acc)).recovery();
        assertGt(readyAt, 0);
        vm.warp(block.timestamp + 3 days);
        QuantumAccount(payable(acc)).executeRecovery();
        assertEq(QuantumAccount(payable(acc)).root(), fresh.root());
    }

    // ───────────────────────────── sealed messages ─────────────────────────────

    function test_mailbox_feeAndTierFree() public {
        address alice = makeAddr("aliceMail");
        vm.prank(alice);
        mailbox.publishKey(new bytes(1184));

        vm.deal(bob, 1 ether);
        vm.prank(bob);
        vm.expectRevert();
        mailbox.send(alice, new bytes(1088), "hi");

        vm.prank(bob);
        mailbox.send{value: 0.00005 ether}(alice, new bytes(1088), "hi");
        assertEq(address(collector).balance, 0.00005 ether);
    }

    // ───────────────────────────── v3: review fixes ─────────────────────────────

    /// The hub creates the staking contract itself: nobody can bind code that freezes or upgrades the accounts.
    function test_v3_hubCreatesItsOwnStaking() public {
        assertEq(
            address(QuantumStaking(payable(address(hub.staking()))).token()), token, "staking of this token"
        );
        vm.expectRevert(QuantumHub.AlreadySet.selector);
        hub.setUtility(makeAddr("anotherToken")); // bound once, for good
    }

    /// Even a staking contract that reverts (or burns all gas) cannot stop an account: its calls run, the fee is
    /// charged at tier 0, and the owner can still administer it (here: cancel a guardian's recovery).
    function test_v3_brokenStakingFreezesNothing() public {
        QWOTSSigner.Key memory k = _key("frozen?", 0);
        QWOTSSigner.Key memory g = _key("frozen-guardian", 0);
        address acc = _addr(k);
        address guardian = _addr(g);
        vm.deal(acc, 2 ether);
        vm.deal(guardian, 1 ether);
        _run(g, _exec(bob, 0, ""));
        address[] memory gs = new address[](1);
        gs[0] = guardian;
        _run(k, _exec(acc, 0, abi.encodeCall(QuantumAccount.setGuardians, (gs, 1))));
        _run(
            g,
            _exec(
                acc,
                0,
                abi.encodeCall(QuantumAccount.proposeRecovery, (keccak256("thief"), bytes32(uint256(1))))
            )
        );

        vm.etch(address(hub.staking()), hex"5b600056"); // JUMPDEST; jump to 0 forever: burns all gas it is given
        assertEq(hub.tierOf(acc), 0);

        uint256 bobBefore = bob.balance;
        _run(k, _exec(bob, 0.1 ether, ""));
        assertEq(bob.balance, bobBefore + 0.1 ether, "the account still moves funds");
        _run(k, _exec(acc, 0, abi.encodeCall(QuantumAccount.cancelRecovery, ())));
        (,, uint64 readyAt,) = QuantumAccount(payable(acc)).recovery();
        assertEq(readyAt, 0, "the owner still cancels a recovery");
    }

    /// A fee collector that refuses payment cannot freeze accounts either: the fee is skipped, the call runs.
    function test_v3_refusingCollectorFreezesNothing() public {
        QWOTSSigner.Key memory k = _key("collector-down", 0);
        address acc = _addr(k);
        vm.deal(acc, 1 ether);
        _run(k, _exec(bob, 0, "")); // deploy
        vm.etch(address(collector), hex"60006000fd"); // revert(0, 0)
        uint256 bobBefore = bob.balance;
        _run(k, _exec(bob, 0.1 ether, ""));
        assertEq(bob.balance, bobBefore + 0.1 ether);
    }

    /// After Q-Day, an extra factory (added through the timelock) cannot vouch for an elliptic-curve owner or guardian.
    function test_v3_extraFactoryCannotRestoreEcAuthority() public {
        QWOTSSigner.Key memory k = _key("alice-v3", 0);
        address acc = _addr(k);
        vm.deal(acc, 1 ether);
        address ecGuardian = makeAddr("ecGuardianV3");
        address[] memory gs = new address[](1);
        gs[0] = ecGuardian;
        _run(k, _exec(acc, 0, abi.encodeCall(QuantumAccount.setGuardians, (gs, 1))));

        YesFactory yes = new YesFactory();
        hub.scheduleFactory(address(yes));
        vm.warp(block.timestamp + hub.TIMELOCK());
        hub.applyFactory();
        assertTrue(hub.isQuantumAccount(address(this)), "the extra factory vouches for anyone");
        _breakCanary();

        assertFalse(hub.isAdmin(address(this)), "but not for the hub's EC owner");
        vm.prank(ecGuardian);
        vm.expectRevert(QuantumAccount.NotGuardian.selector);
        QuantumAccount(payable(acc)).proposeRecovery(keccak256("attacker"), bytes32(uint256(1)));
    }

    /// Only listed bundlers get sponsored ops: an account bundling its own cannot farm the paymaster deposit.
    function test_v3_paymasterServesListedBundlersOnly() public {
        QWOTSSigner.Key memory k = _key("whale-v3", 0);
        address acc = _addr(k);
        vm.deal(acc, 10 ether);
        _buyInto(k, acc, 1 ether);
        _stakeAll(k, acc);
        paymaster.deposit{value: 1 ether}();
        PackedUserOperation memory op = _sign(_sponsoredOp(acc, _exec(bob, 0, "")), k);
        PackedUserOperation[] memory ops_ = new PackedUserOperation[](1);
        ops_[0] = op;
        address self = makeAddr("selfBundler");
        vm.prank(self, self);
        vm.expectRevert(); // FailedOpWithRevert(AA33, NotBundler)
        EP.handleOps(ops_, payable(self));
        _submit(op); // the listed bundler: sponsored
        assertLt(paymaster.depositBalance(), 1 ether);
    }

    /// Sessions must expire, and a root is added once: a revoked session can never come back.
    function test_v3_sessionsExpireAndStayRevoked() public {
        QWOTSSigner.Key memory k = _key("sess-v3", 0);
        address acc = _addr(k);
        vm.deal(acc, 10 ether);
        _buyInto(k, acc, 1 ether);
        _stakeAll(k, acc);
        QuantumAccount a = QuantumAccount(payable(acc));
        address[] memory targets = new address[](1);
        targets[0] = address(MONTRA_ROUTER);
        bytes32 r = keccak256("agent root");
        vm.startPrank(acc);
        vm.expectRevert(QuantumAccount.BadExpiry.selector);
        a.addSession(r, bytes32(0), 0, 1 ether, 1 ether, targets);
        vm.expectRevert(QuantumAccount.BadExpiry.selector);
        a.addSession(r, bytes32(0), uint48(block.timestamp), 1 ether, 1 ether, targets);
        a.addSession(r, bytes32(0), uint48(block.timestamp + 1 days), 1 ether, 1 ether, targets); // zero pubSeed
        a.revokeSession(r);
        vm.expectRevert(QuantumAccount.SessionExists.selector);
        a.addSession(r, bytes32(0), uint48(block.timestamp + 1 days), 1 ether, 1 ether, targets);
        vm.stopPrank();
    }

    /// A fake "hook" can no longer inflate the claimed total: only HYPE that actually arrived counts.
    function test_v3_fakeHookClaimsNothing() public {
        FakeHook fake = new FakeHook();
        uint256 claimed = collector.claimMontraFees(address(fake), bytes32(0));
        assertEq(claimed, 0);
        assertEq(collector.totalMontraClaimed(), 0);
    }

    /// After Q-Day the ops share still goes to an ops treasury that is a Quantum Account.
    function test_v3_quantumOpsTreasuryStillPaidAfterQDay() public {
        QWOTSSigner.Key memory k = _key("ops-v3", 0);
        address ops = _addr(k);
        vm.deal(ops, 1 ether);
        _run(k, _exec(bob, 0, "")); // deploy
        FeeCollector fc = new FeeCollector(hub, IPoolManager(address(0)), 3000, 1000, 1000, ops);
        _breakCanary();
        vm.deal(address(fc), 1 ether);
        uint256 before = ops.balance;
        fc.distribute();
        assertEq(ops.balance, before + 0.1 ether);
    }

    /// The paymaster's EntryPoint stake can be withdrawn, and only to the FeeCollector.
    function test_v3_paymasterStakeReturnsToCollector() public {
        paymaster.addStake{value: 1 ether}(1 days);
        paymaster.unlockStake();
        vm.warp(block.timestamp + 1 days);
        uint256 before = address(collector).balance;
        paymaster.withdrawStake();
        assertEq(address(collector).balance, before + 1 ether);
    }
}

contract YesFactory {
    function isAccount(address) external pure returns (bool) {
        return true;
    }
}

contract FakeHook {
    function sweep(bytes32) external pure returns (uint256, uint256) {
        return (1e30, 0);
    }

    function claim(bytes32, address) external pure returns (uint256) {
        return 1e30;
    }
}
