// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IEntryPoint, PackedUserOperation} from "../src/interfaces/IERC4337.sol";
import {QuantumCanary} from "../src/canary/QuantumCanary.sol";
import {QuantumHub} from "../src/hub/QuantumHub.sol";
import {QuantumAccount} from "../src/account/QuantumAccount.sol";
import {QuantumAccountFactory} from "../src/account/QuantumAccountFactory.sol";
import {QuantumStaking} from "../src/staking/QuantumStaking.sol";
import {QuantumInheritance, IEntryPointNonce, IQuantumRegistry} from "../src/inheritance/QuantumInheritance.sol";
import {FeeCollector} from "../src/fees/FeeCollector.sol";
import {IPoolManager} from "../src/interfaces/IUniswapV4.sol";
import {QWOTSSigner} from "./utils/QWOTSSigner.sol";
import {MockERC20} from "./utils/ExtrasMocks.sol";

contract FakeEP {
    function getNonce(address, uint192) external pure returns (uint256) {
        return 0;
    }
}

contract EvilFactory {
    function isAccount(address) external pure returns (bool) {
        return true;
    }
}

contract RevertingFactory {
    function isAccount(address) external pure returns (bool) {
        revert("nope");
    }
}

contract GasBurnerFactory {
    function isAccount(address) external pure returns (bool) {
        while (true) {}
        return true;
    }
}

contract GarbageFactory {
    fallback() external {
        assembly {
            mstore(0, 7)
            return(0, 32)
        }
    }
}

contract RevertingReceiver {
    receive() external payable {
        revert("no");
    }
}

/// Regression tests for the security review findings (one per fix). No fork needed; the paymaster penalty and
/// buyback-throttle fixes need the real EntryPoint / Montra pool and live in AuditFixesFork.t.sol.
contract AuditFixesTest is Test {
    using QWOTSSigner for QWOTSSigner.Key;

    QuantumCanary canary;
    QuantumHub hub;
    QuantumAccountFactory factory;
    FakeEP ep;
    MockERC20 token;
    QuantumStaking staking;

    function setUp() public {
        vm.warp(1_700_000_000);
        canary = new QuantumCanary();
        hub = new QuantumHub(
            canary,
            address(this),
            QuantumHub.Params({
                opFee: 0.0001 ether,
                mailFee: 0.00005 ether,
                tier1DiscountBps: 5_000,
                tier1: 100 ether,
                tier2: 1_000 ether,
                tier3: 5_000 ether
            })
        );
        ep = new FakeEP();
        factory = new QuantumAccountFactory(IEntryPoint(address(ep)), hub);
        hub.setAccountFactory(address(factory));
        token = new MockERC20("Q", "Q");
        hub.setUtility(address(token));
        staking = QuantumStaking(payable(address(hub.staking())));
    }

    function _acct(string memory name) internal returns (QuantumAccount a, QWOTSSigner.Key memory k) {
        k = QWOTSSigner.derive(keccak256(bytes(name)), 0, 3);
        a = factory.createAccount(k.root(), k.pubSeed, 0);
    }

    function _breakCanary() internal {
        vm.deal(address(this), 1 ether);
        canary.fund{value: 1 ether}();
        vm.deal(canary.canary(), 0.5 ether);
        assertTrue(hub.isQDay());
    }

    function _collector(address ops) internal returns (FeeCollector fc) {
        fc = new FeeCollector(hub, IPoolManager(address(1)), 3_000, 1_000, 1_000, ops);
    }

    function _stake(address who, uint256 amount) internal {
        token.mint(who, amount);
        vm.startPrank(who);
        token.approve(address(staking), amount);
        staking.stake(amount);
        vm.stopPrank();
    }

    // ── #4 The stakers' share is not queued while nothing is staked ──
    function test_fix4_noQueuedRewardsForFirstStaker() public {
        FeeCollector fc = _collector(makeAddr("ops"));
        vm.deal(address(fc), 10 ether);
        fc.distribute();
        assertEq(staking.queuedRewards(), 0, "nothing queued while totalStaked == 0");
        assertEq(address(staking).balance, 0);
        assertEq(fc.buybackReserve(), 8 ether, "stakers' 30% kept in the buyback reserve");

        // A 1-wei staker arriving now gets nothing of it.
        address attacker = makeAddr("attacker");
        _stake(attacker, 1);
        vm.prank(attacker);
        assertEq(staking.claim(), 0);

        // Once someone stakes, later revenue flows to stakers as usual.
        vm.deal(address(fc), address(fc).balance + 1 ether);
        fc.distribute();
        assertEq(staking.totalRewards(), 0.3 ether);
    }

    // ── #2 A single guardian cannot wipe a recovery that reached the threshold ──
    function test_fix2_singleGuardianCannotWipeApprovedRecovery() public {
        (QuantumAccount a,) = _acct("victim");
        address g1 = makeAddr("g1");
        address g2 = makeAddr("g2");
        address bad = makeAddr("bad");
        address[] memory gs = new address[](3);
        (gs[0], gs[1], gs[2]) = (g1, g2, bad);
        vm.prank(address(a));
        a.setGuardians(gs, 2);

        bytes32 newRoot = keccak256("owner's new tree");
        vm.prank(g1);
        a.proposeRecovery(newRoot, bytes32(uint256(1)));
        (,,, uint64 id) = a.recovery();
        vm.prank(g2);
        a.approveRecovery(id);
        vm.warp(block.timestamp + 3 days);

        vm.prank(bad);
        vm.expectRevert(QuantumAccount.RecoveryPending.selector);
        a.proposeRecovery(bytes32(uint256(0xdead)), bytes32(uint256(2)));
        a.executeRecovery();
        assertEq(a.root(), newRoot);
    }

    function test_fix2_unapprovedProposalLockedThenReplaceable() public {
        (QuantumAccount a,) = _acct("victim-lock");
        address g1 = makeAddr("g1");
        address g2 = makeAddr("g2");
        address bad = makeAddr("bad");
        address[] memory gs = new address[](3);
        (gs[0], gs[1], gs[2]) = (g1, g2, bad);
        vm.prank(address(a));
        a.setGuardians(gs, 2);

        vm.prank(g1);
        a.proposeRecovery(keccak256("good"), bytes32(uint256(1)));
        vm.warp(block.timestamp + 1 days - 1);
        vm.prank(bad);
        vm.expectRevert(QuantumAccount.RecoveryPending.selector);
        a.proposeRecovery(keccak256("bad"), bytes32(uint256(2)));
        vm.warp(block.timestamp + 1);
        vm.prank(bad);
        a.proposeRecovery(keccak256("bad"), bytes32(uint256(2)));
        (bytes32 r,,,) = a.recovery();
        assertEq(r, keccak256("bad"));
        // The owner (alive) cancels with a PQ-signed op as before.
        vm.prank(address(a));
        a.cancelRecovery();
        (r,,,) = a.recovery();
        assertEq(r, bytes32(0));
    }

    // ── #2 After Q-Day an EC guardian can neither propose nor approve ──
    function test_fix2_ecGuardianLockedOutAfterQDay() public {
        (QuantumAccount a,) = _acct("victim2");
        (QuantumAccount q1,) = _acct("qg1");
        (QuantumAccount q2,) = _acct("qg2");
        address ec = makeAddr("ecGuardian");
        address[] memory gs = new address[](3);
        (gs[0], gs[1], gs[2]) = (address(q1), address(q2), ec);
        vm.prank(address(a));
        a.setGuardians(gs, 2);
        _breakCanary();

        vm.prank(address(q1));
        a.proposeRecovery(keccak256("good"), bytes32(uint256(1)));
        (,,, uint64 id) = a.recovery();
        vm.prank(ec);
        vm.expectRevert(QuantumAccount.NotGuardian.selector);
        a.approveRecovery(id);
        vm.prank(address(q2));
        a.approveRecovery(id);
        vm.warp(block.timestamp + 3 days);

        vm.prank(ec);
        vm.expectRevert(QuantumAccount.NotGuardian.selector);
        a.proposeRecovery(bytes32(uint256(0xbad)), bytes32(uint256(2)));
        a.executeRecovery();
        assertEq(a.root(), keccak256("good"));
    }

    // ── #2 Inheritance.trigger never wipes a guardian recovery on its way ──
    function test_fix2_inheritanceCannotWipeGuardianRecovery() public {
        QuantumInheritance inh = new QuantumInheritance(IEntryPointNonce(address(ep)), IQuantumRegistry(address(hub)));
        (QuantumAccount a,) = _acct("victim3");
        address g1 = makeAddr("g1");
        address[] memory gs = new address[](2);
        (gs[0], gs[1]) = (g1, address(inh));
        vm.startPrank(address(a));
        a.setGuardians(gs, 1);
        inh.configure(keccak256("heir"), keccak256("heirSeed"), 30 days);
        vm.stopPrank();

        vm.warp(block.timestamp + 31 days);
        vm.prank(g1);
        a.proposeRecovery(keccak256("owner new tree"), bytes32(uint256(1)));
        (,,, uint64 id) = a.recovery();
        vm.warp(block.timestamp + 3 days - 1);
        vm.prank(makeAddr("anyone"));
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.RecoveryPending.selector, id));
        inh.trigger(address(a));
        vm.warp(block.timestamp + 1);
        a.executeRecovery();
        assertEq(a.root(), keccak256("owner new tree"));
    }

    // ── #5 A factory scheduled by an owner that Q-Day then froze can never be applied ──
    function test_fix5_frozenOwnersFactoryCannotApply() public {
        EvilFactory evil = new EvilFactory();
        hub.scheduleFactory(address(evil));
        _breakCanary();
        assertFalse(hub.isAdmin(address(this)));
        vm.warp(block.timestamp + 48 hours);
        vm.prank(makeAddr("anyone"));
        vm.expectRevert(QuantumHub.QDayLocked.selector);
        hub.applyFactory();
        assertFalse(hub.isAdmin(address(this)), "EC owner stays frozen");
        assertFalse(hub.isQuantumAccount(makeAddr("anyEOA")));
    }

    function test_fix5_frozenOwnersParamsCannotApply() public {
        (uint128 a, uint128 b, uint16 c, uint96 d, uint96 e, uint96 f) = hub.params();
        hub.scheduleParams(QuantumHub.Params(a, b, c, 1, 1, 1)); // e.g. tier 3 for 1 wei of stake
        _breakCanary();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(QuantumHub.QDayLocked.selector);
        hub.applyParams();
    }

    function test_fix5_brokenFactoriesCannotBrickIsQuantumAccount() public {
        (QuantumAccount a,) = _acct("survivor");
        address[3] memory bad =
            [address(new RevertingFactory()), address(new GasBurnerFactory()), address(new GarbageFactory())];
        for (uint256 i; i < bad.length; i++) {
            hub.scheduleFactory(bad[i]);
            vm.warp(block.timestamp + 48 hours);
            hub.applyFactory();
        }
        assertEq(hub.extraFactories().length, 3);
        assertTrue(hub.isQuantumAccount(address(a)), "real account still recognised");
        assertFalse(hub.isQuantumAccount(makeAddr("eoa")), "broken factories answer no");
    }

    // ── #3 rotateKey and executeRecovery revoke every session ──
    function _sessionAccount(string memory name)
        internal
        returns (QuantumAccount a, QWOTSSigner.Key memory s, address router)
    {
        (a,) = _acct(name);
        _stake(address(a), 1_000 ether); // tier 2
        s = QWOTSSigner.derive(keccak256(abi.encode(name, "session")), 0, 3);
        router = makeAddr("router");
        address[] memory targets = new address[](1);
        targets[0] = router;
        vm.prank(address(a));
        a.addSession(s.root(), s.pubSeed, uint48(block.timestamp + 30 days), 1 ether, 100 ether, targets);
    }

    function _sessionOp(QuantumAccount a, QWOTSSigner.Key memory s, address router, uint256 leaf, bytes32 h)
        internal
        returns (uint256 vd)
    {
        PackedUserOperation memory op;
        op.sender = address(a);
        op.callData = abi.encodeCall(QuantumAccount.execute, (router, 0.1 ether, ""));
        op.signature = s.sessionSig(leaf, h);
        vm.prank(address(ep));
        vd = a.validateUserOp(op, h, 0);
    }

    function test_fix3_rotateKeyRevokesSessions() public {
        (QuantumAccount a, QWOTSSigner.Key memory s, address router) = _sessionAccount("rot");
        assertEq(_sessionOp(a, s, router, 0, keccak256("op0")) & 1, 0, "session works before");
        vm.prank(address(a));
        a.rotateKey(keccak256("fresh root"), keccak256("fresh seed"));
        assertEq(_sessionOp(a, s, router, 1, keccak256("op1")) & 1, 1, "session dead after rotation");
    }

    function test_fix3_recoveryRevokesSessions() public {
        (QuantumAccount a, QWOTSSigner.Key memory s, address router) = _sessionAccount("rec");
        address g = makeAddr("g");
        address[] memory gs = new address[](1);
        gs[0] = g;
        vm.prank(address(a));
        a.setGuardians(gs, 1);
        vm.prank(g);
        a.proposeRecovery(keccak256("heir root"), keccak256("heir seed"));
        vm.warp(block.timestamp + 3 days);
        a.executeRecovery();
        assertEq(_sessionOp(a, s, router, 0, keccak256("op")) & 1, 1, "old owner's session dead");
    }

    function test_fix3_sessionsAddedAfterRotationWork() public {
        (QuantumAccount a,) = _acct("rot2");
        _stake(address(a), 1_000 ether);
        vm.prank(address(a));
        a.rotateKey(keccak256("fresh root"), keccak256("fresh seed"));
        QWOTSSigner.Key memory s = QWOTSSigner.derive(keccak256("new session"), 0, 3);
        address router = makeAddr("router");
        address[] memory targets = new address[](1);
        targets[0] = router;
        vm.prank(address(a));
        a.addSession(s.root(), s.pubSeed, uint48(block.timestamp + 30 days), 1 ether, 100 ether, targets);
        assertEq(a.sessionEpoch(s.root()), 1);
        assertEq(_sessionOp(a, s, router, 0, keccak256("op")) & 1, 0);
    }

    // ── #1 (account side) Sponsored session ops still count their gas against the session budget ──
    function test_fix1_sponsoredSessionOpCountsGas() public {
        (QuantumAccount a,) = _acct("spons");
        _stake(address(a), 1_000 ether);
        QWOTSSigner.Key memory s = QWOTSSigner.derive(keccak256("small session"), 0, 3);
        address router = makeAddr("router");
        address[] memory targets = new address[](1);
        targets[0] = router;
        vm.prank(address(a));
        a.addSession(s.root(), s.pubSeed, uint48(block.timestamp + 30 days), 0, 0.01 ether, targets); // 0.01 HYPE lifetime, no value

        PackedUserOperation memory op;
        op.sender = address(a);
        op.callData = abi.encodeCall(QuantumAccount.execute, (router, 0, ""));
        op.accountGasLimits = bytes32((uint256(450_000) << 128) | uint256(3_000_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32(uint256(1 gwei));
        // Paymaster gas: 1M verification + 5M postOp at 1 gwei = 0.006 HYPE, plus 0.0035 from the op itself.
        op.paymasterAndData = abi.encodePacked(makeAddr("anyPaymaster"), uint128(1_000_000), uint128(5_000_000));
        bytes32 h = keccak256("h1");
        op.signature = s.sessionSig(0, h);
        vm.prank(address(ep));
        assertEq(a.validateUserOp(op, h, 0) & 1, 0, "first op fits the budget");
        (,,,,, uint128 spentValue) = a.sessions(s.root());
        assertEq(spentValue, (450_000 + 3_000_000 + 60_000 + 1_000_000 + 5_000_000) * 1 gwei);

        h = keccak256("h2");
        op.signature = s.sessionSig(1, h);
        vm.prank(address(ep));
        assertEq(a.validateUserOp(op, h, 0) & 1, 1, "second op would exceed the session budget");
    }

    // ── #7 Code at the canary address (EIP-7702) is Q-Day, and cannot brick distribute() ──
    function test_fix7_canaryCodeIsQDay() public {
        FeeCollector fc = _collector(makeAddr("ops"));
        vm.deal(address(this), 1 ether);
        canary.fund{value: 1 ether}();
        vm.etch(canary.canary(), hex"5f5ffd");
        assertTrue(hub.isQDay(), "code at the NUMS address is proof the key was used");
        canary.trigger();
        assertTrue(canary.triggered());
        vm.deal(address(fc), 5 ether);
        fc.distribute();
        assertEq(fc.totalToCanary(), 0);
    }

    // ── #8 A reverting opsTreasury cannot block distribute(); its share stays in the reserve ──
    function test_fix8_revertingOpsTreasuryKeepsDistributionAlive() public {
        FeeCollector fc = _collector(address(new RevertingReceiver()));
        _stake(makeAddr("staker"), 1 ether);
        vm.deal(address(fc), 10 ether);
        fc.distribute();
        assertEq(fc.totalToOps(), 0);
        assertEq(staking.totalRewards(), 3 ether);
        assertEq(fc.totalToCanary(), 1 ether);
        assertEq(fc.buybackReserve(), 6 ether, "ops' 10% kept in the buyback reserve");
        assertEq(fc.distributable(), 0);
    }

    // ── a split scheduled by an admin that Q-Day froze cannot be applied either ──
    function test_qday_frozenAdminsSplitCannotApply() public {
        FeeCollector fc = _collector(makeAddr("ops"));
        fc.scheduleSplit(0, 0, 3_000, makeAddr("attackerOps"));
        _breakCanary();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(FeeCollector.NotAdmin.selector);
        fc.applySplit();
    }
}
