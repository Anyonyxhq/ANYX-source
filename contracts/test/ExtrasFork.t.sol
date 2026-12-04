// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PackedUserOperation} from "../src/interfaces/IERC4337.sol";
import {QuantumAccount} from "../src/account/QuantumAccount.sol";
import {
    QuantumInheritance, IEntryPointNonce, IQuantumRegistry
} from "../src/inheritance/QuantumInheritance.sol";
import {SealedOTC} from "../src/otc/SealedOTC.sol";
import {QWOTSSigner} from "./utils/QWOTSSigner.sol";
import {SystemBase} from "./utils/SystemBase.sol";

/// Elysium mainnet fork: QuantumInheritance and SealedOTC driven by real Quantum Accounts through the real
/// EntryPoint v0.7, with real QWOTS signatures, trading the Montra-launched test token.
contract ExtrasForkTest is SystemBase {
    using QWOTSSigner for QWOTSSigner.Key;

    QuantumInheritance inh;
    SealedOTC otc;
    address bob = makeAddr("bob");
    address keeper = makeAddr("keeper");
    bytes32 constant SALT = keccak256("otc-salt");

    function setUp() public override {
        super.setUp();
        inh = new QuantumInheritance(IEntryPointNonce(address(EP)), IQuantumRegistry(address(hub)));
        otc = new SealedOTC();
    }

    // ───────────────────────────── inheritance ─────────────────────────────

    /// The owner's one-op install: add the module as (sole) guardian with threshold 1, then configure.
    function _install(QWOTSSigner.Key memory k, QWOTSSigner.Key memory heir, uint64 period)
        internal
        returns (address acc)
    {
        acc = _addr(k);
        vm.deal(acc, acc.balance + 1 ether);
        address[] memory gs = new address[](1);
        gs[0] = address(inh);
        QuantumAccount.Call[] memory calls = new QuantumAccount.Call[](2);
        calls[0] = QuantumAccount.Call(acc, 0, abi.encodeCall(QuantumAccount.setGuardians, (gs, 1)));
        calls[1] = QuantumAccount.Call(
            address(inh), 0, abi.encodeCall(QuantumInheritance.configure, (heir.root(), heir.pubSeed, period))
        );
        _run(k, _exec(bob, 0, "")); // deploy the account first so the measurement below is a plain op
        PackedUserOperation memory op = _sign(_op(acc, _batch(calls)), k);
        uint256 g = gasleft();
        _submit(op);
        emit log_named_uint("handleOps gas: install (setGuardians + configure, one batch)", g - gasleft());
        assertTrue(QuantumAccount(payable(acc)).isGuardian(address(inh)), "installed");
        assertEq(inh.planOf(acc).lastNonce, EP.getNonce(acc, 0), "nonce snapshot");
    }

    function test_fork_inheritance_heirTakesOver() public {
        QWOTSSigner.Key memory k = _key("grandpa", 0);
        QWOTSSigner.Key memory heirAccountKey = _key("heir", 0); // heir's own account
        QWOTSSigner.Key memory heirTree = _key("heir", 1); // FRESH tree reserved for the inheritance
        address acc = _addr(k);
        vm.deal(acc, 5 ether);
        _install(k, heirTree, 30 days);

        vm.warp(block.timestamp + 30 days - 1);
        vm.expectRevert();
        inh.trigger(acc);
        vm.warp(block.timestamp + 1);

        // The heir has no EC key: their own Quantum Account calls trigger with a PQ-signed op.
        address heirAcc = _addr(heirAccountKey);
        vm.deal(heirAcc, 1 ether);
        _run(heirAccountKey, _exec(bob, 0, "")); // deploy the heir's account
        PackedUserOperation memory trig =
            _sign(_op(heirAcc, _exec(address(inh), 0, abi.encodeCall(QuantumInheritance.trigger, (acc)))), heirAccountKey);
        uint256 g = gasleft();
        _submit(trig);
        emit log_named_uint("handleOps gas: trigger from the heir's Quantum Account", g - gasleft());
        (bytes32 r,, uint64 readyAt,) = QuantumAccount(payable(acc)).recovery();
        assertEq(r, heirTree.root(), "proposed");
        assertEq(readyAt, block.timestamp + 3 days);

        vm.warp(readyAt);
        vm.prank(keeper);
        QuantumAccount(payable(acc)).executeRecovery();
        assertEq(QuantumAccount(payable(acc)).root(), heirTree.root());

        // The heir now signs for the inherited account with the reserved tree.
        _submit(_sign(_op(acc, _exec(bob, 1 ether, "")), heirTree));
        assertEq(bob.balance, 1 ether, "heir controls the funds");
        // The old owner's key is dead.
        PackedUserOperation memory stale = _signWithLeaf(_op(acc, _exec(bob, 1 ether, "")), k, 7);
        vm.expectRevert();
        _submit(stale);
    }

    function test_fork_inheritance_ownerCancelsWithinDelay() public {
        QWOTSSigner.Key memory k = _key("alive", 0);
        QWOTSSigner.Key memory heirTree = _key("heir", 1);
        address acc = _install(k, heirTree, 30 days);
        vm.deal(acc, 1 ether);
        vm.warp(block.timestamp + 30 days);
        vm.prank(keeper);
        assertTrue(inh.trigger(acc));

        // Day 2 of 3: the owner sees the RecoveryProposed event and cancels with a PQ-signed op.
        vm.warp(block.timestamp + 2 days);
        _run(k, _exec(acc, 0, abi.encodeCall(QuantumAccount.cancelRecovery, ())));
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(QuantumAccount.NoRecovery.selector);
        QuantumAccount(payable(acc)).executeRecovery();

        // The cancel op was activity: trigger only records it, and the clock restarts.
        assertFalse(inh.trigger(acc));
        vm.expectRevert(abi.encodeWithSelector(QuantumInheritance.StillActive.selector, block.timestamp + 30 days));
        inh.trigger(acc);
        assertEq(QuantumAccount(payable(acc)).root(), k.root(), "owner keeps the account");
    }

    function test_fork_inheritance_activeOwnerResetsClock() public {
        QWOTSSigner.Key memory k = _key("busy", 0);
        address acc = _install(k, _key("heir", 1), 30 days);
        vm.deal(acc, 1 ether);
        uint256 t0 = block.timestamp;

        vm.warp(t0 + 20 days);
        _run(k, _exec(bob, 0.1 ether, "")); // ordinary use
        vm.warp(t0 + 30 days);
        assertFalse(inh.trigger(acc), "activity observed, nothing proposed");
        (bytes32 r,,,) = QuantumAccount(payable(acc)).recovery();
        assertEq(r, bytes32(0));

        vm.warp(t0 + 59 days);
        vm.expectRevert();
        inh.trigger(acc);
        vm.warp(t0 + 60 days);
        assertTrue(inh.trigger(acc));
    }

    function test_fork_inheritance_withHumanWitness() public {
        QWOTSSigner.Key memory k = _key("cautious", 0);
        QWOTSSigner.Key memory heirTree = _key("heir", 1);
        address acc = _addr(k);
        vm.deal(acc, 1 ether);
        address sibling = makeAddr("sibling");
        address[] memory gs = new address[](2);
        gs[0] = sibling;
        gs[1] = address(inh);
        QuantumAccount.Call[] memory calls = new QuantumAccount.Call[](2);
        calls[0] = QuantumAccount.Call(acc, 0, abi.encodeCall(QuantumAccount.setGuardians, (gs, 2)));
        calls[1] = QuantumAccount.Call(
            address(inh), 0, abi.encodeCall(QuantumInheritance.configure, (heirTree.root(), heirTree.pubSeed, 60 days))
        );
        _run(k, _batch(calls));

        vm.warp(block.timestamp + 60 days);
        inh.trigger(acc);
        (,, uint64 readyAt, uint64 id) = QuantumAccount(payable(acc)).recovery();
        assertEq(readyAt, 0, "waits for the witness");
        vm.prank(sibling);
        QuantumAccount(payable(acc)).approveRecovery(id);
        (,, readyAt,) = QuantumAccount(payable(acc)).recovery();
        vm.warp(readyAt);
        QuantumAccount(payable(acc)).executeRecovery();
        assertEq(QuantumAccount(payable(acc)).root(), heirTree.root());
    }

    // ───────────────────────────── sealed OTC ─────────────────────────────

    function _commit(SealedOTC.Terms memory t) internal pure returns (bytes32) {
        return keccak256(abi.encode(t, SALT));
    }

    /// Quantum Account maker sells HYPE for the Montra token; an ordinary wallet fills.
    function test_fork_otc_quantumMakerSellsHypeForToken() public {
        QWOTSSigner.Key memory k = _key("otc-maker", 0);
        address acc = _addr(k);
        vm.deal(acc, 5 ether);
        uint256 tokens = _buy(bob, 1 ether);
        uint256 ask = tokens / 2;

        SealedOTC.Terms memory t =
            SealedOTC.Terms(acc, address(0), 2 ether, token, ask, bob, uint64(block.timestamp + 1 days));
        _run(k, _exec(address(otc), 2 ether, abi.encodeCall(SealedOTC.create, (address(0), 2 ether, t.expiry, _commit(t)))));
        assertEq(otc.orderCount(), 1);
        assertEq(address(otc).balance, 2 ether, "escrowed");

        uint256 bobHype = bob.balance;
        vm.startPrank(bob);
        IERC20(token).approve(address(otc), ask);
        uint256 g = gasleft();
        otc.fill(1, t, SALT);
        emit log_named_uint("fill gas (HYPE escrow, Montra token payment)", g - gasleft());
        vm.stopPrank();
        assertEq(bob.balance, bobHype + 2 ether);
        assertEq(IERC20(token).balanceOf(acc), ask, "maker paid in token");
    }

    /// An ordinary wallet sells the token for HYPE to a named Quantum Account, which fills with a PQ-signed op.
    function test_fork_otc_quantumTakerFillsTokenForHype() public {
        QWOTSSigner.Key memory k = _key("otc-taker", 0);
        address acc = _addr(k);
        vm.deal(acc, 5 ether);
        address alice = makeAddr("alice");
        uint256 tokens = _buy(alice, 1 ether);

        SealedOTC.Terms memory t =
            SealedOTC.Terms(alice, token, tokens, address(0), 0.8 ether, acc, uint64(block.timestamp + 1 days));
        vm.startPrank(alice);
        IERC20(token).approve(address(otc), tokens);
        uint256 id = otc.create(token, tokens, t.expiry, _commit(t));
        vm.stopPrank();

        // Wrong taker: bob learned the terms but is not the named counterparty.
        vm.deal(bob, 1 ether);
        vm.prank(bob);
        vm.expectRevert(SealedOTC.NotTaker.selector);
        otc.fill{value: 0.8 ether}(id, t, SALT);

        uint256 aliceHype = alice.balance;
        _run(k, _exec(bob, 0, "")); // deploy the account first so the measurement below is a plain op
        PackedUserOperation memory op =
            _sign(_op(acc, _exec(address(otc), 0.8 ether, abi.encodeCall(SealedOTC.fill, (id, t, SALT)))), k);
        uint256 g = gasleft();
        _submit(op);
        emit log_named_uint("handleOps gas: fill from a Quantum Account (QWOTS verify + op fee + fill)", g - gasleft());
        assertEq(IERC20(token).balanceOf(acc), tokens, "taker received the escrow");
        assertEq(alice.balance, aliceHype + 0.8 ether, "maker paid in HYPE");
        (,, SealedOTC.Status st,,,) = otc.orders(id);
        assertEq(uint8(st), uint8(SealedOTC.Status.Filled));
    }

    /// A Quantum Account escrows the token with approve + create in one batch; nobody fills; anyone refunds.
    function test_fork_otc_quantumMakerTokenOrderRefundedAfterExpiry() public {
        QWOTSSigner.Key memory k = _key("otc-refund", 0);
        address acc = _addr(k);
        vm.deal(acc, 5 ether);
        uint256 tokens = _buy(acc, 1 ether);

        SealedOTC.Terms memory t =
            SealedOTC.Terms(acc, token, tokens, address(0), 3 ether, address(0), uint64(block.timestamp + 1 hours));
        QuantumAccount.Call[] memory calls = new QuantumAccount.Call[](2);
        calls[0] = QuantumAccount.Call(token, 0, abi.encodeCall(IERC20.approve, (address(otc), tokens)));
        calls[1] = QuantumAccount.Call(
            address(otc), 0, abi.encodeCall(SealedOTC.create, (token, tokens, t.expiry, _commit(t)))
        );
        _run(k, _batch(calls));
        assertEq(IERC20(token).balanceOf(address(otc)), tokens);

        // A wrong reveal (a cheaper price) is rejected.
        SealedOTC.Terms memory cheap =
            SealedOTC.Terms(acc, token, tokens, address(0), 1 ether, address(0), t.expiry);
        vm.deal(bob, 5 ether);
        vm.prank(bob);
        vm.expectRevert(SealedOTC.BadReveal.selector);
        otc.fill{value: 1 ether}(1, cheap, SALT);

        vm.warp(t.expiry);
        vm.prank(keeper);
        otc.refund(1);
        assertEq(IERC20(token).balanceOf(acc), tokens, "back to the Quantum Account");
    }
}
