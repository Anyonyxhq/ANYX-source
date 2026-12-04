// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IEntryPoint} from "../src/interfaces/IERC4337.sol";
import {QuantumCanary} from "../src/canary/QuantumCanary.sol";
import {QuantumHub} from "../src/hub/QuantumHub.sol";
import {QuantumAccount} from "../src/account/QuantumAccount.sol";
import {QuantumAccountFactory} from "../src/account/QuantumAccountFactory.sol";
import {
    QuantumInheritance, IEntryPointNonce, IQuantumRegistry
} from "../src/inheritance/QuantumInheritance.sol";
import {MockEntryPoint} from "./utils/ExtrasMocks.sol";

/// Local unit tests: the real QuantumAccount/Factory/Hub/Canary code, with a mock EntryPoint whose nonce the test
/// drives directly (owner "activity"). The onlySelf calls a PQ-signed op would make are pranked as the account.
/// The same flows run against the real EntryPoint with real QWOTS signatures in ExtrasFork.t.sol.
contract QuantumInheritanceTest is Test {
    MockEntryPoint ep;
    QuantumCanary canary;
    QuantumHub hub;
    QuantumAccountFactory factory;
    QuantumInheritance inh;

    QuantumAccount acc;
    bytes32 constant OWNER_ROOT = keccak256("owner-root");
    bytes32 constant OWNER_SEED = keccak256("owner-seed");
    bytes32 constant HEIR_ROOT = keccak256("heir-root");
    bytes32 constant HEIR_SEED = keccak256("heir-seed");
    uint64 constant PERIOD = 90 days;

    address keeper = makeAddr("keeper");
    address human = makeAddr("humanGuardian");

    function setUp() public {
        vm.warp(1_700_000_000);
        ep = new MockEntryPoint();
        canary = new QuantumCanary();
        hub = new QuantumHub(
            canary,
            address(this),
            QuantumHub.Params({
                opFee: 0,
                mailFee: 0,
                tier1DiscountBps: 0,
                tier1: 1 ether,
                tier2: 2 ether,
                tier3: 3 ether
            })
        );
        factory = new QuantumAccountFactory(IEntryPoint(address(ep)), hub);
        hub.setAccountFactory(address(factory));
        inh = new QuantumInheritance(IEntryPointNonce(address(ep)), IQuantumRegistry(address(hub)));
        acc = factory.createAccount(OWNER_ROOT, OWNER_SEED, 0);
        ep.bump(address(acc)); // the deployment op
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// What the owner's install batch does: add the module as guardian, then configure.
    function _install(address[] memory others, uint8 threshold) internal {
        address[] memory gs = new address[](others.length + 1);
        for (uint256 i; i < others.length; i++) {
            gs[i] = others[i];
        }
        gs[others.length] = address(inh);
        ep.bump(address(acc)); // the install op itself
        vm.startPrank(address(acc));
        acc.setGuardians(gs, threshold);
        inh.configure(HEIR_ROOT, HEIR_SEED, PERIOD);
        vm.stopPrank();
    }

    function _install() internal {
        _install(new address[](0), 1);
    }

    function _recovery() internal view returns (bytes32 root, bytes32 seed, uint64 readyAt, uint64 id) {
        return acc.recovery();
    }

    // ───────────────────────────── configure / cancel ─────────────────────────────

    function test_configure_recordsPlan() public {
        _install();
        QuantumInheritance.Plan memory p = inh.planOf(address(acc));
        assertEq(p.heirRoot, HEIR_ROOT);
        assertEq(p.heirPubSeed, HEIR_SEED);
        assertEq(p.inactivityPeriod, PERIOD);
        assertEq(p.lastActiveAt, block.timestamp);
        assertEq(p.lastNonce, 2);
        (bool configured, bool activeNow, uint256 at, bool isG) = inh.status(address(acc));
        assertTrue(configured);
        assertFalse(activeNow);
        assertEq(at, block.timestamp + PERIOD);
        assertTrue(isG);
    }

    function test_configure_rejectsNonQuantumAccount() public {
        vm.prank(makeAddr("eoa"));
        vm.expectRevert(QuantumInheritance.NotQuantumAccount.selector);
        inh.configure(HEIR_ROOT, HEIR_SEED, PERIOD);
    }

    function test_configure_bounds() public {
        vm.startPrank(address(acc));
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.BadPeriod.selector, 30 days, 3650 days));
        inh.configure(HEIR_ROOT, HEIR_SEED, 30 days - 1);
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.BadPeriod.selector, 30 days, 3650 days));
        inh.configure(HEIR_ROOT, HEIR_SEED, 3650 days + 1);
        vm.expectRevert(QuantumInheritance.BadHeir.selector);
        inh.configure(bytes32(0), HEIR_SEED, PERIOD);
        vm.expectRevert(QuantumInheritance.BadHeir.selector);
        inh.configure(HEIR_ROOT, bytes32(0), PERIOD);
        inh.configure(HEIR_ROOT, HEIR_SEED, 30 days);
        inh.configure(HEIR_ROOT, HEIR_SEED, 3650 days);
        vm.stopPrank();
    }

    function test_cancel() public {
        _install();
        vm.prank(address(acc));
        inh.cancel();
        assertEq(inh.planOf(address(acc)).heirRoot, bytes32(0));
        vm.warp(block.timestamp + PERIOD);
        vm.expectRevert(QuantumInheritance.NotConfigured.selector);
        inh.trigger(address(acc));
        vm.prank(address(acc));
        vm.expectRevert(QuantumInheritance.NotConfigured.selector);
        inh.cancel();
    }

    // ───────────────────────────── trigger ─────────────────────────────

    function test_trigger_tooEarly() public {
        _install();
        vm.warp(block.timestamp + PERIOD - 1);
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.StillActive.selector, block.timestamp + 1));
        inh.trigger(address(acc));
    }

    function test_trigger_thenHeirExecutes() public {
        _install();
        vm.warp(block.timestamp + PERIOD);
        vm.prank(keeper);
        assertTrue(inh.trigger(address(acc)));
        (bytes32 r, bytes32 s, uint64 readyAt,) = _recovery();
        assertEq(r, HEIR_ROOT);
        assertEq(s, HEIR_SEED);
        assertEq(readyAt, block.timestamp + 3 days, "threshold 1: the module alone starts the delay");
        assertEq(inh.planOf(address(acc)).triggeredAt, block.timestamp);

        vm.warp(block.timestamp + 3 days - 1);
        vm.expectRevert(QuantumAccount.RecoveryNotReady.selector);
        acc.executeRecovery();
        vm.warp(block.timestamp + 1);
        acc.executeRecovery();
        assertEq(acc.root(), HEIR_ROOT);
        assertEq(acc.pubSeed(), HEIR_SEED);

        // Nothing left to inherit: a second trigger is refused.
        vm.expectRevert(QuantumInheritance.AlreadyInherited.selector);
        inh.trigger(address(acc));
    }

    function test_trigger_cannotBeRepeatedToResetDelay() public {
        _install();
        vm.warp(block.timestamp + PERIOD);
        inh.trigger(address(acc));
        (,, uint64 readyAt, uint64 id) = _recovery();
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.RecoveryPending.selector, id));
        inh.trigger(address(acc));
        (,, uint64 readyAfter,) = _recovery();
        assertEq(readyAfter, readyAt, "delay not restarted");
    }

    function test_activity_resetsClock() public {
        _install();
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 40 days);
        ep.bump(address(acc)); // owner sends an op on day 40, nobody pokes
        vm.warp(t0 + PERIOD);
        assertFalse(inh.trigger(address(acc)), "only records activity");
        assertEq(inh.planOf(address(acc)).lastActiveAt, t0 + PERIOD, "dated at observation, in owner's favour");
        (bytes32 r,,,) = _recovery();
        assertEq(r, bytes32(0), "no proposal");
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.StillActive.selector, t0 + 2 * PERIOD));
        inh.trigger(address(acc));
        vm.warp(t0 + 2 * PERIOD);
        assertTrue(inh.trigger(address(acc)));
    }

    function test_poke_keeperDatesActivityPrecisely() public {
        _install();
        uint256 t0 = block.timestamp;
        vm.prank(keeper);
        assertFalse(inh.poke(address(acc)), "nothing new");
        vm.warp(t0 + 10 days);
        ep.bump(address(acc));
        vm.prank(keeper);
        assertTrue(inh.poke(address(acc)));
        assertEq(inh.planOf(address(acc)).lastActiveAt, t0 + 10 days);
        vm.warp(t0 + 10 days + PERIOD);
        assertTrue(inh.trigger(address(acc)));
    }

    function test_poke_heartbeatFromAccount() public {
        _install();
        vm.warp(block.timestamp + 50 days);
        vm.prank(address(acc)); // e.g. an op on a non-zero nonce key: the nonce on key 0 did not move
        assertTrue(inh.poke(address(acc)));
        assertEq(inh.planOf(address(acc)).lastActiveAt, block.timestamp);
    }

    function test_ownerCancelsWithinDelay() public {
        _install();
        vm.warp(block.timestamp + PERIOD);
        inh.trigger(address(acc));
        // The owner is alive: a PQ-signed op calls cancelRecovery (bumping the nonce).
        vm.warp(block.timestamp + 1 days);
        ep.bump(address(acc));
        vm.prank(address(acc));
        acc.cancelRecovery();
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(QuantumAccount.NoRecovery.selector);
        acc.executeRecovery();
        // The cancel op counts as activity: the next trigger only records it.
        assertFalse(inh.trigger(address(acc)));
        vm.expectRevert();
        inh.trigger(address(acc));
        assertEq(acc.root(), OWNER_ROOT);
    }

    function test_trigger_requiresGuardianRole() public {
        vm.prank(address(acc));
        inh.configure(HEIR_ROOT, HEIR_SEED, PERIOD); // configured but never added as guardian
        vm.warp(block.timestamp + PERIOD);
        vm.expectRevert(QuantumInheritance.NotGuardian.selector);
        inh.trigger(address(acc));
        (bool configured,,, bool isG) = inh.status(address(acc));
        assertTrue(configured);
        assertFalse(isG);
    }

    function test_threshold2_needsWitnessGuardian() public {
        address[] memory others = new address[](1);
        others[0] = human;
        _install(others, 2);
        vm.warp(block.timestamp + PERIOD);
        inh.trigger(address(acc));
        (,, uint64 readyAt, uint64 id) = _recovery();
        assertEq(readyAt, 0, "module = one approval of two");
        vm.prank(human);
        acc.approveRecovery(id);
        (,, readyAt,) = _recovery();
        assertEq(readyAt, block.timestamp + 3 days);
        vm.warp(readyAt);
        acc.executeRecovery();
        assertEq(acc.root(), HEIR_ROOT);
    }

    function test_thresholdReachedProposalIsNeverOverridden() public {
        address[] memory others = new address[](1);
        others[0] = human;
        _install(others, 1);
        vm.warp(block.timestamp + PERIOD);
        assertTrue(inh.trigger(address(acc)));
        // The heir's proposal reached the threshold (1): another guardian cannot wipe it, even after the lock.
        vm.warp(block.timestamp + 2 days);
        vm.prank(human);
        vm.expectRevert(QuantumAccount.RecoveryPending.selector);
        acc.proposeRecovery(keccak256("other"), keccak256("other-seed"));
        (bytes32 r,,,) = _recovery();
        assertEq(r, HEIR_ROOT);
    }

    function test_trigger_neverWipesGuardianRecovery() public {
        address[] memory others = new address[](1);
        others[0] = human;
        _install(others, 1);
        // The owner lost the seed: the human guardian starts a recovery just as the inactivity period ends.
        vm.warp(block.timestamp + PERIOD);
        vm.prank(human);
        acc.proposeRecovery(keccak256("owner-new"), keccak256("owner-new-seed"));
        (,, uint64 readyAt, uint64 id) = _recovery();
        vm.warp(readyAt - 1);
        vm.prank(makeAddr("anyone"));
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.RecoveryPending.selector, id));
        inh.trigger(address(acc));
        vm.warp(readyAt);
        acc.executeRecovery();
        assertEq(acc.root(), keccak256("owner-new"));
    }

    function test_threshold2_unapprovedProposalLockedForADay() public {
        address witness = makeAddr("witness");
        address[] memory others = new address[](2);
        (others[0], others[1]) = (human, witness);
        _install(others, 2);
        vm.warp(block.timestamp + PERIOD);
        assertTrue(inh.trigger(address(acc))); // 1 of 2 approvals
        // Within the lock nobody can replace it; the witness approves in time.
        vm.prank(human);
        vm.expectRevert(QuantumAccount.RecoveryPending.selector);
        acc.proposeRecovery(keccak256("other"), keccak256("other-seed"));
        // After the lock an unapproved proposal may be replaced (guardians stay trusted parties).
        vm.warp(block.timestamp + 1 days);
        vm.prank(human);
        acc.proposeRecovery(keccak256("other"), keccak256("other-seed"));
        (bytes32 r,,,) = _recovery();
        assertEq(r, keccak256("other"));
        // ... and the module may not replace that one for a day either.
        vm.expectRevert(QuantumAccount.RecoveryPending.selector);
        inh.trigger(address(acc));
    }

    function test_qday_moduleStops_quantumGuardianInstallsHeir() public {
        QuantumAccount qGuardian = factory.createAccount(keccak256("g-root"), keccak256("g-seed"), 0);
        address[] memory others = new address[](1);
        others[0] = address(qGuardian);
        _install(others, 1);

        canary.fund{value: 1 ether}();
        vm.deal(canary.canary(), 0);
        canary.trigger();
        assertTrue(hub.isQDay());

        vm.warp(block.timestamp + PERIOD);
        // After Q-Day the account takes proposals only from Quantum-Account guardians.
        vm.expectRevert(QuantumAccount.NotGuardian.selector);
        inh.trigger(address(acc));

        vm.prank(address(qGuardian)); // a PQ-signed op of the guardian's own account
        acc.proposeRecovery(HEIR_ROOT, HEIR_SEED);
        (,, uint64 readyAt,) = _recovery();
        assertGt(readyAt, 0);
        vm.warp(readyAt);
        acc.executeRecovery();
        assertEq(acc.root(), HEIR_ROOT);
    }

    function test_reconfigureRestartsClock() public {
        _install();
        vm.warp(block.timestamp + PERIOD - 1 days);
        ep.bump(address(acc));
        vm.prank(address(acc));
        inh.configure(keccak256("heir2"), HEIR_SEED, 30 days);
        vm.warp(block.timestamp + 30 days);
        assertTrue(inh.trigger(address(acc)));
        (bytes32 r,,,) = _recovery();
        assertEq(r, keccak256("heir2"));
    }

    function testFuzz_neverBeforeDeadline(uint64 period, uint64 dt) public {
        period = uint64(bound(period, 30 days, 3650 days));
        dt = uint64(bound(dt, 0, period - 1));
        ep.bump(address(acc));
        address[] memory gs = new address[](1);
        gs[0] = address(inh);
        vm.startPrank(address(acc));
        acc.setGuardians(gs, 1);
        inh.configure(HEIR_ROOT, HEIR_SEED, period);
        vm.stopPrank();
        vm.warp(block.timestamp + dt);
        vm.expectRevert();
        inh.trigger(address(acc));
    }
}
