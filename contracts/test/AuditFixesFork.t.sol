// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PackedUserOperation} from "../src/interfaces/IERC4337.sol";
import {IMontraRouter, MontraSwap} from "../src/interfaces/IMontra.sol";
import {QuantumAccount} from "../src/account/QuantumAccount.sol";
import {QuantumStaking} from "../src/staking/QuantumStaking.sol";
import {QWOTSSigner} from "./utils/QWOTSSigner.sol";
import {SystemBase} from "./utils/SystemBase.sol";

/// Regression tests for the review findings that need the real EntryPoint v0.7 and the Montra pool.
contract AuditFixesForkTest is SystemBase {
    using QWOTSSigner for QWOTSSigner.Key;

    address bob = makeAddr("bob");

    function _tier3(string memory name) internal returns (address acc) {
        QWOTSSigner.Key memory k = _key(name, 0);
        acc = _addr(k);
        vm.deal(acc, 10 ether);
        bytes memory buy = abi.encodeCall(
            IMontraRouter.swapExactIn, (MontraSwap(key, true, uint128(1 ether), 0, acc, block.timestamp + 600))
        );
        _run(k, _exec(address(MONTRA_ROUTER), 1 ether, buy));
        uint256 amt = IERC20(token).balanceOf(acc);
        QuantumAccount.Call[] memory calls = new QuantumAccount.Call[](2);
        calls[0] = QuantumAccount.Call(token, 0, abi.encodeCall(IERC20.approve, (address(staking), amt)));
        calls[1] = QuantumAccount.Call(address(staking), 0, abi.encodeCall(QuantumStaking.stake, (amt)));
        _run(k, _batch(calls));
        assertEq(hub.tierOf(acc), 3);
    }

    uint256 curEpoch;
    address pmAcc;
    address me;

    /// One self-bundled sponsored op with tight verification gas and large (penalised) call + postOp limits.
    function step() external returns (bool ok) {
        QWOTSSigner.Key memory k = _key("whale", curEpoch);
        bytes memory cd = _exec(bob, 0, "");
        bool rotate = nextLeaf[k.root()] == 15;
        if (rotate) {
            QWOTSSigner.Key memory nk = _key("whale", curEpoch + 1);
            cd = _exec(pmAcc, 0, abi.encodeCall(QuantumAccount.rotateKey, (nk.root(), nk.pubSeed)));
        }
        PackedUserOperation memory op = _op(pmAcc, cd);
        op.accountGasLimits = bytes32((uint256(450_000) << 128) | uint256(3_000_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei));
        op.paymasterAndData = abi.encodePacked(address(paymaster), uint128(100_000), uint128(380_000));
        op = _sign(op, k);
        PackedUserOperation[] memory ops_ = new PackedUserOperation[](1);
        ops_[0] = op;
        vm.prank(me, me);
        try EP.handleOps(ops_, payable(me)) {
            ok = true;
        } catch {}
        if (ok && rotate) curEpoch++;
    }

    /// #1: what leaves the paymaster deposit for one account in a day never exceeds the daily budget, even with
    ///     the EntryPoint's 10% unused-gas penalty that is charged after postOp.
    function test_fix1_paymasterPenaltyStaysWithinBudget() public {
        pmAcc = _tier3("whale");
        paymaster.deposit{value: 1 ether}();
        vm.fee(1 gwei);
        me = makeAddr("listedBundler");
        paymaster.setBundler(me, true); // the budget must hold even for a bundler the admin trusts

        uint256 day = block.timestamp / 1 days;
        uint256 dep0 = paymaster.depositBalance();
        uint256 n;
        for (n = 0; n < 300; n++) {
            if (!this.step()) break;
        }
        uint256 paid = dep0 - paymaster.depositBalance();
        assertGt(n, 0, "some ops were sponsored");
        assertLt(n, 300, "the budget stopped the loop");
        assertLe(paid, paymaster.dailyBudget(), "deposit outflow within the daily budget");
        assertGe(paymaster.spent(day, pmAcc), paid, "booked spend covers what was paid");
    }

    /// #6: dust buybacks no longer block keepers: the window is a HYPE budget, not a call slot.
    function test_fix6_dustBuybackCannotThrottle() public {
        vm.deal(address(collector), 20 ether);
        collector.distribute();
        uint256 reserve = collector.buybackReserve();
        assertGt(reserve, 1 ether);
        vm.warp(block.timestamp + 60);

        address griefer = makeAddr("griefer");
        address keeper = makeAddr("keeper");
        uint256 keeperSpent;
        for (uint256 i; i < 5; i++) {
            vm.prank(griefer);
            (uint256 dust,) = collector.buyback(1);
            assertEq(dust, 1);
            vm.prank(keeper);
            (uint256 spent, uint256 burned) = collector.buyback(0.05 ether);
            assertEq(spent, 0.05 ether, "keeper still buys in the same window");
            assertGt(burned, 0);
            keeperSpent += spent;
            vm.warp(block.timestamp + collector.minBuybackInterval());
        }
        assertEq(reserve - collector.buybackReserve(), keeperSpent + 5);
    }

    /// #6: the per-window HYPE cap still holds across many calls.
    function test_fix6_windowCapHoldsAcrossCalls() public {
        vm.deal(address(collector), 20 ether);
        collector.distribute();
        vm.warp(block.timestamp + 60);
        collector.setBuybackLimits(0.1 ether, 12, 200);
        (uint256 a,) = collector.buyback(0.06 ether);
        (uint256 b,) = collector.buyback(0.06 ether);
        assertEq(a, 0.06 ether);
        assertEq(b, 0.04 ether, "clamped to what is left of the window");
        vm.expectRevert();
        collector.buyback(0.01 ether);
        vm.warp(block.timestamp + 12);
        (uint256 c,) = collector.buyback(0.01 ether);
        assertEq(c, 0.01 ether, "new window");
    }
}
