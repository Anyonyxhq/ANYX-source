// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console, stdStorage, StdStorage} from "forge-std/Test.sol";
import {SpendVerifier} from "../../src/shield/SpendVerifier.sol";
import {SpendVerifierDeploy} from "../../src/shield/SpendVerifierDeploy.sol";
import {ShieldPool} from "../../src/shield/ShieldPool.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// Tries to re-enter the pool when it receives a withdrawal, and records whether the reentrancy guard stopped it.
contract Reenter {
    bool public blocked;

    receive() external payable {
        ShieldPool.Transaction memory t;
        try ShieldPool(payable(msg.sender)).transact(t, "") {}
        catch (bytes memory e) {
            blocked = bytes4(e) == ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector;
        }
    }
}

/// Refuses HYPE.
contract Refuse {
    receive() external payable {
        revert("no");
    }
}

/// Accepts HYPE only while `open` (to act honest in a simulation and revert once a transaction lands), or burns
/// all the gas it is given.
contract Fickle {
    bool public open = true;
    bool public burn;

    function set(bool open_, bool burn_) external {
        (open, burn) = (open_, burn_);
    }

    receive() external payable {
        if (burn) while (true) {}
        require(open, "closed now");
    }
}

/// Run with: FOUNDRY_PROFILE=shield forge test -vv --match-contract ShieldPool
/// The vector is a real transaction sequence from shield/scripts/gen-pool-vectors.ts:
///   0 deposit 10 HYPE · 1 private transfer of 4 HYPE (relayer fee 0.01) · 2 withdrawal of 3.5 HYPE (fee 0.01)
///   3 a valid proof that spends the note of 1 again.
contract ShieldPoolTest is Test {
    using stdStorage for StdStorage;

    ShieldPool pool;
    SpendVerifier verifier;
    address[8] airs;
    string json;
    address guardian = makeAddr("guardian");
    address constant RECIPIENT = 0x000000000000000000000000000000000000bEEF;
    address constant RELAYER = 0x000000000000000000000000000000000000FEE0;

    function setUp() public {
        json = vm.readFile("test/vectors/shield-pool.json");
        vm.chainId(vm.parseJsonUint(json, ".chainId"));
        airs = SpendVerifierDeploy.evaluators();
        address at = vm.parseJsonAddress(json, ".pool");
        deployCodeTo("ShieldPool.sol:ShieldPool", abi.encode(airs, guardian, 100 ether, 1000 ether), at);
        pool = ShieldPool(payable(at));
        verifier = pool.verifier();
    }

    function load(uint256 i)
        internal
        view
        returns (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof)
    {
        string memory k = string.concat(".txs[", vm.toString(i), "]");
        t.root = vm.parseJsonBytes32(json, string.concat(k, ".root"));
        bytes32[] memory nf = vm.parseJsonBytes32Array(json, string.concat(k, ".nullifiers"));
        bytes32[] memory cm = vm.parseJsonBytes32Array(json, string.concat(k, ".commitments"));
        t.nullifiers = [nf[0], nf[1]];
        t.commitments = [cm[0], cm[1]];
        t.newRoot = vm.parseJsonBytes32(json, string.concat(k, ".newRoot"));
        t.withdrawal = vm.parseJsonUint(json, string.concat(k, ".withdrawal"));
        t.recipient = vm.parseJsonAddress(json, string.concat(k, ".recipient"));
        t.relayer = vm.parseJsonAddress(json, string.concat(k, ".relayer"));
        t.fee = vm.parseJsonUint(json, string.concat(k, ".fee"));
        t.memo1 = vm.parseJsonBytes(json, string.concat(k, ".memo1"));
        t.memo2 = vm.parseJsonBytes(json, string.concat(k, ".memo2"));
        deposit = vm.parseJsonUint(json, string.concat(k, ".deposit"));
        proof = vm.parseJsonBytes(json, string.concat(k, ".proof"));
    }

    function run(uint256 i) internal returns (uint256 gasUsed) {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(i);
        vm.deal(address(this), address(this).balance + deposit);
        uint256 g = gasleft();
        pool.transact{value: deposit}(t, proof);
        gasUsed = g - gasleft();
    }

    function clone(ShieldPool.Transaction memory t) internal pure returns (ShieldPool.Transaction memory) {
        return abi.decode(abi.encode(t), (ShieldPool.Transaction));
    }

    function expectReject(ShieldPool.Transaction memory t, uint256 value, bytes memory proof) internal {
        vm.deal(address(this), address(this).balance + value);
        (bool ok,) = address(pool).call{value: value}(abi.encodeCall(ShieldPool.transact, (t, proof)));
        assertFalse(ok, "a bad transaction was accepted");
    }

    // ───────────────────────────── the happy path ─────────────────────────────

    function test_emptyRootMatchesTheCircuit() public view {
        assertEq(pool.EMPTY_ROOT(), vm.parseJsonBytes32(json, ".emptyRoot"));
        assertEq(pool.root(), pool.EMPTY_ROOT());
        assertEq(pool.nextIndex(), 0);
    }

    function test_depositTransferWithdraw() public {
        uint256 g0 = run(0);
        assertEq(address(pool).balance, 10 ether);
        assertEq(pool.nextIndex(), 2);

        uint256 g1 = run(1);
        assertEq(RELAYER.balance, 0.01 ether, "relayer paid for the private transfer");
        assertEq(address(pool).balance, 9.99 ether);

        uint256 g2 = run(2);
        assertEq(RECIPIENT.balance, 3.5 ether, "withdrawal arrived");
        assertEq(RELAYER.balance, 0.02 ether);
        assertEq(address(pool).balance, 6.48 ether, "pool holds exactly the notes still unspent");
        assertEq(pool.nextIndex(), 6);

        (ShieldPool.Transaction memory t,,) = load(2);
        assertEq(pool.root(), t.newRoot);
        assertTrue(pool.nullified(t.nullifiers[0]) && pool.nullified(t.nullifiers[1]));

        console.log("deposit  gas", g0);
        console.log("transfer gas", g1);
        console.log("withdraw gas", g2);
    }

    function test_eventsCarryTheMemos() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        vm.deal(address(this), deposit);
        vm.expectEmit(true, false, false, true, address(pool));
        emit ShieldPool.Commitment(0, t.commitments[0], t.memo1);
        vm.expectEmit(true, false, false, true, address(pool));
        emit ShieldPool.Commitment(1, t.commitments[1], t.memo2);
        pool.transact{value: deposit}(t, proof);
    }

    // ───────────────────────────── double spends and ordering ─────────────────────────────

    function test_rejectsADoubleSpend() public {
        run(0);
        run(1);
        run(2);
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(3);
        assertEq(t.root, pool.root(), "the proof is on the current root, only the nullifier stops it");
        vm.expectRevert(abi.encodeWithSelector(ShieldPool.AlreadySpent.selector, t.nullifiers[0]));
        pool.transact{value: deposit}(t, proof);
    }

    function test_rejectsAStaleOrFutureRoot() public {
        (ShieldPool.Transaction memory t1,, bytes memory p1) = load(1);
        vm.expectRevert(ShieldPool.StaleRoot.selector);
        pool.transact(t1, p1);
        run(0);
        (ShieldPool.Transaction memory t0, uint256 d0, bytes memory p0) = load(0);
        vm.deal(address(this), d0);
        vm.expectRevert(ShieldPool.StaleRoot.selector);
        pool.transact{value: d0}(t0, p0);
    }

    function test_rejectsDuplicateNullifiers() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        t.nullifiers[1] = t.nullifiers[0];
        vm.deal(address(this), deposit);
        vm.expectRevert(ShieldPool.DuplicateNullifier.selector);
        pool.transact{value: deposit}(t, proof);
    }

    // ───────────────────────────── everything is bound to the proof ─────────────────────────────

    function test_depositAmountIsBound() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        expectReject(t, deposit - 1 gwei, proof);
        expectReject(t, deposit + 1 gwei, proof);
        expectReject(t, 0, proof);
    }

    function test_transferFieldsAreBound() public {
        run(0);
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(1);
        ShieldPool.Transaction memory m;

        m = clone(t);
        m.relayer = address(0xbad);
        expectReject(m, deposit, proof);
        m = clone(t);
        m.fee = t.fee + 1 gwei;
        expectReject(m, deposit, proof);
        m = clone(t);
        m.fee = 0;
        expectReject(m, deposit, proof);
        m = clone(t);
        m.memo1 = hex"00";
        expectReject(m, deposit, proof);
        m = clone(t);
        (m.memo1, m.memo2) = (t.memo2, t.memo1);
        expectReject(m, deposit, proof);
        m = clone(t);
        m.commitments = [t.commitments[1], t.commitments[0]];
        expectReject(m, deposit, proof);
        m = clone(t);
        m.newRoot = bytes32(uint256(t.newRoot) ^ 1);
        expectReject(m, deposit, proof);
        m = clone(t);
        m.nullifiers = [t.nullifiers[0], bytes32(uint256(t.nullifiers[1]) ^ (1 << 200))];
        expectReject(m, deposit, proof);
        // turning the private transfer into a withdrawal
        m = clone(t);
        m.withdrawal = 1 gwei;
        m.recipient = address(0xbad);
        expectReject(m, deposit, proof);
        // smuggling in a deposit
        expectReject(t, 1 gwei, proof);

        // the untouched transaction still goes through
        pool.transact(t, proof);
    }

    function test_withdrawalFieldsAreBound() public {
        run(0);
        run(1);
        (ShieldPool.Transaction memory t,, bytes memory proof) = load(2);
        ShieldPool.Transaction memory m;
        m = clone(t);
        m.recipient = address(0xbad);
        expectReject(m, 0, proof);
        m = clone(t);
        m.withdrawal = t.withdrawal + 1 gwei;
        expectReject(m, 0, proof);
        m = clone(t);
        (m.withdrawal, m.fee) = (t.withdrawal + t.fee, 0);
        expectReject(m, 0, proof);
        pool.transact(t, proof);
    }

    function test_proofIsBoundToChainAndPool() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        vm.chainId(99901);
        expectReject(t, deposit, proof);
        vm.chainId(vm.parseJsonUint(json, ".chainId"));
        ShieldPool other = new ShieldPool(airs, guardian, 100 ether, 1000 ether);
        vm.deal(address(this), deposit);
        (bool ok,) = address(other).call{value: deposit}(abi.encodeCall(ShieldPool.transact, (t, proof)));
        assertFalse(ok, "a proof for one pool was accepted by another");
    }

    function test_rejectsATamperedProof() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        uint256[5] memory offs = [uint256(0), 1000, 20_000, proof.length - 1000, proof.length - 1];
        for (uint256 k = 0; k < offs.length; k++) {
            bytes memory p = bytes.concat(proof);
            p[offs[k]] = bytes1(uint8(p[offs[k]]) ^ 0x01);
            expectReject(t, deposit, p);
        }
    }

    // ───────────────────────────── amounts, memos, recipients ─────────────────────────────

    function test_rejectsAmountsThatAreNotWholeUnits() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        vm.deal(address(this), deposit + 1);
        vm.expectRevert(ShieldPool.NotUnits.selector);
        pool.transact{value: deposit + 1}(t, proof);
        t.fee = 1;
        vm.expectRevert(ShieldPool.NotUnits.selector);
        pool.transact{value: deposit}(t, proof);
    }

    function test_rejectsOversizedMemos() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        t.memo2 = new bytes(pool.MAX_MEMO() + 1);
        vm.deal(address(this), deposit);
        vm.expectRevert(ShieldPool.MemoTooLarge.selector);
        pool.transact{value: deposit}(t, proof);
    }

    function test_withdrawalNeedsARecipient() public {
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        t.withdrawal = 1 gwei;
        vm.deal(address(this), deposit);
        vm.expectRevert(ShieldPool.NoRecipient.selector);
        pool.transact{value: deposit}(t, proof);
    }

    function test_reentrancyIsBlocked() public {
        run(0);
        run(1);
        vm.etch(RECIPIENT, address(new Reenter()).code);
        run(2);
        assertTrue(Reenter(payable(RECIPIENT)).blocked(), "the re-entrant call was not stopped by the guard");
        assertEq(RECIPIENT.balance, 3.5 ether);
    }

    // ───────────────────────────── payouts never fail a verified transaction ─────────────────────────────

    /// A recipient that refuses HYPE is owed the withdrawal; the relayer is still paid; the recipient claims later.
    function test_refusedPayoutIsOwedAndClaimable() public {
        run(0);
        run(1);
        vm.etch(RECIPIENT, address(new Refuse()).code);
        run(2);
        assertEq(pool.owed(RECIPIENT), 3.5 ether);
        assertEq(RELAYER.balance, 0.02 ether, "the relayer is paid even though the recipient refused");
        assertTrue(pool.nullified(load2nf()), "the transaction landed");

        address to = makeAddr("claim-to");
        vm.prank(RECIPIENT);
        pool.claim(to);
        assertEq(to.balance, 3.5 ether);
        assertEq(pool.owed(RECIPIENT), 0);
        vm.prank(RECIPIENT);
        vm.expectRevert(ShieldPool.NothingOwed.selector);
        pool.claim(to);
    }

    /// A recipient that accepts in simulation and reverts on chain cannot make the transaction (and the relayer's
    /// gas) fail.
    function test_fickleRecipientCannotFailTheTransaction() public {
        run(0);
        run(1);
        vm.etch(RECIPIENT, address(new Fickle()).code);
        vm.store(RECIPIENT, 0, bytes32(0)); // open = false, burn = false
        run(2);
        assertEq(pool.owed(RECIPIENT), 3.5 ether);
        assertEq(RELAYER.balance, 0.02 ether);
    }

    /// A recipient that burns all the gas it gets only spends PAYOUT_GAS, and is owed.
    function test_gasBurningRecipientIsCapped() public {
        run(0);
        run(1);
        vm.etch(RECIPIENT, address(new Fickle()).code);
        Fickle(payable(RECIPIENT)).set(true, true);
        uint256 g = run(2);
        assertEq(pool.owed(RECIPIENT), 3.5 ether);
        assertLt(g, 9_000_000, "the payout gas is capped");
    }

    function load2nf() internal view returns (bytes32) {
        (ShieldPool.Transaction memory t,,) = load(2);
        return t.nullifiers[0];
    }

    // ───────────────────────────── the pool pins its verifier, the proof pins the leaf index ─────────────────────────────

    function test_poolMakesItsOwnVerifier() public {
        assertEq(verifier.AIR0(), airs[0]);
        assertEq(verifier.AIR7(), airs[7]);
        address[8] memory bad = airs;
        address[8] memory copy;
        for (uint256 i = 0; i < 8; i++) {
            copy[i] = bad[i];
        }
        copy[3] = address(0xdead);
        vm.expectRevert(abi.encodeWithSelector(SpendVerifier.WrongEvaluator.selector, 3));
        new ShieldPool(copy, guardian, 1 ether, 1 ether);
    }

    /// The next leaf index is bound into the proof: the same transaction at another index is refused.
    function test_leafIndexIsBound() public {
        stdstore.target(address(pool)).sig("nextIndex()").checked_write(uint256(2));
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        expectReject(t, deposit, proof);
        stdstore.target(address(pool)).sig("nextIndex()").checked_write(uint256(0));
        run(0);
    }

    /// A known-spent nullifier is refused before the expensive verification.
    function test_spentNullifierFailsCheaply() public {
        run(0);
        run(1);
        run(2);
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(3);
        uint256 g = gasleft();
        vm.expectRevert(abi.encodeWithSelector(ShieldPool.AlreadySpent.selector, t.nullifiers[0]));
        pool.transact{value: deposit}(t, proof);
        assertLt(g - gasleft(), 1_000_000, "the double spend was rejected before verification");
    }

    // ───────────────────────────── caps and the guardian ─────────────────────────────

    function test_depositCap() public {
        vm.prank(guardian);
        pool.setCaps(9 ether, 1000 ether);
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        vm.deal(address(this), deposit);
        vm.expectRevert(ShieldPool.DepositCap.selector);
        pool.transact{value: deposit}(t, proof);
    }

    function test_tvlCap() public {
        vm.prank(guardian);
        pool.setCaps(100 ether, 9 ether);
        (ShieldPool.Transaction memory t, uint256 deposit, bytes memory proof) = load(0);
        vm.deal(address(this), deposit);
        vm.expectRevert(ShieldPool.TvlCap.selector);
        pool.transact{value: deposit}(t, proof);
    }

    /// HYPE forced into the contract (SELFDESTRUCT, a coinbase payout) is not in any note and cannot block deposits.
    function test_forcedHypeDoesNotBlockDeposits() public {
        vm.prank(guardian);
        pool.setCaps(100 ether, 15 ether);
        vm.deal(address(pool), 1000 ether);
        run(0);
        assertEq(pool.shielded(), 10 ether);
    }

    function test_shieldedTracksTheNotes() public {
        run(0);
        assertEq(pool.shielded(), 10 ether);
        run(1);
        assertEq(pool.shielded(), 9.99 ether);
        run(2);
        assertEq(pool.shielded(), 6.48 ether);
    }

    function test_capsNeverBlockWithdrawals() public {
        run(0);
        run(1);
        vm.prank(guardian);
        pool.setCaps(0, 0); // deposits closed
        run(2);
        assertEq(RECIPIENT.balance, 3.5 ether);
    }

    function test_onlyTheGuardianSetsCaps(address who) public {
        vm.assume(who != guardian);
        vm.prank(who);
        vm.expectRevert(ShieldPool.NotGuardian.selector);
        pool.setCaps(0, 0);
        vm.prank(who);
        vm.expectRevert(ShieldPool.NotGuardian.selector);
        pool.setGuardian(who);
    }

    function test_guardianCanFixTheCapsForGood() public {
        vm.prank(guardian);
        pool.setGuardian(address(0));
        vm.prank(guardian);
        vm.expectRevert(ShieldPool.NotGuardian.selector);
        pool.setCaps(0, 0);
    }
}
