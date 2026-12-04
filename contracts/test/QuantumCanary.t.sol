// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {QuantumCanary} from "../src/canary/QuantumCanary.sol";

/// @notice Adversarial tests of the canary: nobody can fake Q-Day, nobody can quietly take the bounty, and the
///         address is the one anyone can derive from the public tag.
contract QuantumCanaryTest is Test {
    QuantumCanary internal c;
    address internal canary;

    /// The address derived off-chain from "QUANTUM-CANARY/secp256k1/v1" (SHA-256, counter 1, even y), and live on
    /// Elysium mainnet.
    address internal constant EXPECTED = 0xAc7d3B73Af3841dA7E70f753dc8DF6E19779bb08;
    uint256 internal constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 internal constant GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;

    event QDay(uint256 balance, uint256 floor, address indexed reporter);

    function setUp() public {
        c = new QuantumCanary();
        canary = c.canary();
    }

    // ───────────────────────────── derivation ─────────────────────────────

    function test_DerivesTheNothingUpMySleeveAddress() public view {
        assertEq(canary, EXPECTED);
        assertEq(c.counter(), 1);
        assertTrue(c.pubX() != GX, "not the generator");
        assertEq(c.pubY() & 1, 0, "even y");
        (address again,,,) = c.derive(c.TAG());
        assertEq(again, canary, "derivation is deterministic");
    }

    function test_DerivationIsTagSpecific() public view {
        (address other,,,) = c.derive("QUANTUM-CANARY/secp256k1/v2");
        assertTrue(other != canary);
    }

    /// No small private key reaches the canary: a cheap sanity check that the point is not a planted low multiple of G.
    function test_NoSmallPrivateKey() public view {
        for (uint256 k = 1; k <= 256; k++) {
            assertTrue(vm.addr(k) != canary);
            assertTrue(vm.addr(N - k) != canary);
        }
    }

    // ───────────────────────────── funding and the floor ─────────────────────────────

    function test_FundForwardsEverythingAndRaisesTheFloor(uint96 amount) public {
        vm.assume(amount > 0);
        vm.deal(address(this), amount);
        c.fund{value: amount}();
        assertEq(canary.balance, amount);
        assertEq(address(c).balance, 0, "the contract never holds the bounty");
        assertEq(c.floor(), amount);
        assertEq(c.bounty(), amount);
        assertFalse(c.isQDay());
    }

    function test_DirectTransferIsOnlyCoveredAfterPoke(uint96 funded, uint96 direct) public {
        vm.assume(funded > 0 && direct > 0);
        vm.deal(address(this), funded);
        c.fund{value: funded}();
        vm.deal(canary, uint256(funded) + direct); // a plain transfer to the canary address
        assertEq(c.floor(), funded, "a direct transfer does not move the floor by itself");
        assertFalse(c.isQDay());
        c.poke();
        assertEq(c.floor(), uint256(funded) + direct);
        // taking only the direct part is now caught too
        vm.deal(canary, funded);
        assertTrue(c.isQDay());
    }

    function test_PokeNeverLowersTheFloor(uint96 high, uint96 low) public {
        vm.assume(high > low);
        vm.deal(canary, high);
        c.poke();
        vm.deal(canary, low);
        c.poke();
        assertEq(c.floor(), high);
        assertTrue(c.isQDay());
    }

    // ───────────────────────────── the alarm cannot be faked ─────────────────────────────

    function test_TriggerRevertsWhileTheBalanceHolds(uint96 floorAmt, uint96 extra, address caller) public {
        vm.assume(floorAmt > 0);
        vm.deal(address(this), floorAmt);
        c.fund{value: floorAmt}();
        vm.deal(canary, uint256(floorAmt) + extra);
        vm.prank(caller);
        vm.expectRevert(QuantumCanary.NotBroken.selector);
        c.trigger();
        assertFalse(c.triggered());
    }

    function test_TriggerRevertsOnAnEmptyCanary() public {
        vm.expectRevert(QuantumCanary.NotBroken.selector);
        c.trigger();
    }

    /// Funding cannot be used to grief the alarm: sending more only raises the floor.
    function test_FundingAfterATheftDoesNotHideIt() public {
        vm.deal(address(this), 3 ether);
        c.fund{value: 2 ether}();
        vm.deal(canary, 0.5 ether); // the key was broken and 1.5 HYPE left
        assertTrue(c.isQDay());
        // someone tops the balance back up through fund(): the floor rises again, the alarm stays on
        c.fund{value: 1 ether}();
        assertEq(c.floor(), 2 ether);
        assertTrue(c.isQDay());
        c.trigger();
        assertTrue(c.triggered());
    }

    // ───────────────────────────── a real break fires it ─────────────────────────────

    function test_ABalanceDropFiresQDayOnce(uint96 floorAmt, uint96 taken, address reporter) public {
        vm.assume(floorAmt > 0 && taken > 0 && taken <= floorAmt);
        vm.deal(address(this), floorAmt);
        c.fund{value: floorAmt}();
        vm.deal(canary, uint256(floorAmt) - taken);
        assertTrue(c.isQDay());
        vm.expectEmit(true, true, true, true, address(c));
        emit QDay(uint256(floorAmt) - taken, floorAmt, reporter);
        vm.prank(reporter);
        c.trigger();
        assertTrue(c.triggered());
        assertEq(c.reporter(), reporter);
        assertEq(c.triggeredAt(), block.timestamp);
        // permanent, and only once
        vm.deal(canary, uint256(floorAmt) * 2);
        c.poke();
        assertTrue(c.isQDay());
        vm.expectRevert(QuantumCanary.NotBroken.selector);
        c.trigger();
    }

    /// Code appearing at the canary (an EIP-7702 delegation needs the key's signature) is Q-Day as well.
    function test_CodeAtTheCanaryIsQDay() public {
        vm.deal(address(this), 1 ether);
        c.fund{value: 1 ether}();
        vm.etch(canary, hex"ef0100000000000000000000000000000000000000dead");
        assertTrue(c.isQDay());
        c.trigger();
        assertTrue(c.triggered());
    }
}
