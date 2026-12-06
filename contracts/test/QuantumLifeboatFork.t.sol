// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {QuantumLifeboat, ILifeboatHub} from "../src/lifeboat/QuantumLifeboat.sol";

interface IHubView {
    function isCoreAccount(address a) external view returns (bool);
    function isQDay() external view returns (bool);
    function canary() external view returns (address);
}

interface ICanaryView {
    function canary() external view returns (address);
    function floor() external view returns (uint256);
    function poke() external;
}

interface IFactory {
    function createAccount(bytes32 root, bytes32 pubSeed, uint256 salt) external returns (address);
}

/// The lifeboat against the live v3 deployment on an Elysium mainnet fork: the real hub (its first factory decides
/// what counts as a Quantum Account), the real Quantum Canary, and real tokens (USDC, WHYPE, $ANYX).
contract QuantumLifeboatForkTest is Test {
    uint256 constant FORK_BLOCK = 18_445_435;
    IHubView constant HUB = IHubView(0x792B8FdeC167Ea88eC3AC97cd3ef98c96b26E75A);
    IFactory constant FACTORY = IFactory(0xF31A6311253DC358E046C3e5158B1C3dbdf18B78);
    IERC20 constant USDC = IERC20(0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65);
    IERC20 constant WHYPE = IERC20(0xbA876237B0F021A6c6D852d6c26E107997cC5E81);
    IERC20 constant ANYX = IERC20(0x6b49bECB1D9558E670DEE26635daF04263F340d6);

    QuantumLifeboat boat;
    address haven;
    address wallet = makeAddr("exposed-wallet");

    function setUp() public {
        vm.createSelectFork("elysium", FORK_BLOCK);
        boat = new QuantumLifeboat(ILifeboatHub(address(HUB)));
        haven = FACTORY.createAccount(keccak256("lifeboat-root"), keccak256("lifeboat-seed"), 0);
        assertTrue(HUB.isCoreAccount(haven));
        assertFalse(HUB.isQDay());

        deal(address(USDC), wallet, 2_500e6);
        deal(address(ANYX), wallet, 1_000_000 ether);
        vm.deal(wallet, 3 ether);
        vm.prank(wallet);
        (bool ok,) = address(WHYPE).call{value: 2 ether}(abi.encodeWithSignature("deposit()"));
        assertTrue(ok);
    }

    function _covered() internal pure returns (address[] memory t) {
        t = new address[](3);
        t[0] = address(USDC);
        t[1] = address(WHYPE);
        t[2] = address(ANYX);
    }

    function _register() internal {
        address[] memory t = _covered();
        vm.startPrank(wallet);
        for (uint256 i; i < t.length; i++) {
            IERC20(t[i]).approve(address(boat), type(uint256).max);
        }
        boat.register(haven, t);
        vm.stopPrank();
    }

    function test_fork_onlyLiveQuantumAccountsAreHavens() public {
        vm.prank(wallet);
        vm.expectRevert(QuantumLifeboat.NotQuantumAccount.selector);
        boat.register(makeAddr("plain-eoa"), _covered());
        // a counterfactual account (not deployed yet) is not a haven either
        vm.prank(wallet);
        vm.expectRevert(QuantumLifeboat.NotQuantumAccount.selector);
        boat.register(0x1111111111111111111111111111111111111111, _covered());
    }

    function test_fork_coverageAndSelfEvacuation() public {
        _register();
        (address[] memory toks, uint256[] memory amounts) = boat.coveredOf(wallet);
        assertEq(toks.length, 3);
        assertEq(amounts[0], 2_500e6);
        assertEq(amounts[1], 2 ether);
        assertEq(amounts[2], 1_000_000 ether);

        vm.prank(makeAddr("stranger"));
        vm.expectRevert(QuantumLifeboat.NotQDay.selector);
        boat.evacuate(wallet);

        vm.prank(wallet);
        boat.evacuate(wallet);
        assertEq(USDC.balanceOf(haven), 2_500e6);
        assertEq(WHYPE.balanceOf(haven), 2 ether);
        assertEq(ANYX.balanceOf(haven), 1_000_000 ether);
    }

    /// The real canary's key "breaks": its HYPE leaves. Nobody has poked the live canary contract (its floor is 0),
    /// so the hub misses it, but the lifeboat recorded the bait's balance at deployment and opens evacuation in that
    /// same block.
    function test_fork_realCanaryFiresAndKeeperEvacuates() public {
        _register();
        ICanaryView c = ICanaryView(HUB.canary());
        assertEq(boat.bait(), c.canary());
        assertGt(boat.floor(), 0, "the lifeboat recorded the bounty");
        vm.deal(c.canary(), 0);
        assertTrue(boat.isQDay());

        vm.prank(makeAddr("keeper"));
        boat.evacuateMany(0, 10);
        assertEq(USDC.balanceOf(wallet), 0);
        assertEq(WHYPE.balanceOf(wallet), 0);
        assertEq(ANYX.balanceOf(wallet), 0);
        assertEq(USDC.balanceOf(haven), 2_500e6);
        assertEq(WHYPE.balanceOf(haven), 2 ether);
        assertEq(ANYX.balanceOf(haven), 1_000_000 ether);

        // and every setting is frozen
        vm.prank(wallet);
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.queueHaven(haven);
    }

    /// The live canary contract has never been poked, so on its own it would miss a theft. The lifeboat does not.
    function test_fork_lifeboatCatchesWhatTheUnpokedCanaryMisses() public {
        ICanaryView c = ICanaryView(HUB.canary());
        if (c.floor() > 0) return; // poked on mainnet since: nothing to show
        vm.deal(c.canary(), 1); // all but 1 wei leaves
        assertFalse(HUB.isQDay());
        assertTrue(boat.isQDay());
    }
}
