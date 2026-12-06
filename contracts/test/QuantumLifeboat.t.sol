// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IEntryPoint} from "../src/interfaces/IERC4337.sol";
import {QuantumCanary} from "../src/canary/QuantumCanary.sol";
import {QuantumHub} from "../src/hub/QuantumHub.sol";
import {QuantumAccountFactory} from "../src/account/QuantumAccountFactory.sol";
import {QuantumLifeboat, ILifeboatHub} from "../src/lifeboat/QuantumLifeboat.sol";
import {MockEntryPoint} from "./utils/ExtrasMocks.sol";

contract TestToken is ERC20 {
    constructor(string memory s) ERC20(s, s) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// transfer/transferFrom return nothing (USDT style).
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 a) external {
        balanceOf[to] += a;
    }

    function approve(address s, uint256 a) external {
        allowance[msg.sender][s] = a;
    }

    function transferFrom(address f, address t, uint256 a) external {
        require(allowance[f][msg.sender] >= a && balanceOf[f] >= a);
        allowance[f][msg.sender] -= a;
        balanceOf[f] -= a;
        balanceOf[t] += a;
    }
}

/// Reports a balance and an allowance, and says yes to transferFrom without moving anything.
contract LiarToken {
    function balanceOf(address) external pure returns (uint256) {
        return 1 ether;
    }

    function allowance(address, address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        return true;
    }
}

/// Burns all the gas it is given.
contract GasBombToken {
    uint256 public sink;

    function balanceOf(address) external pure returns (uint256) {
        return 1 ether;
    }

    function allowance(address, address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function transferFrom(address, address, uint256) external returns (bool) {
        while (true) {
            sink++;
        }
        return true;
    }
}

contract RevertToken {
    function balanceOf(address) external pure returns (uint256) {
        return 1 ether;
    }

    function allowance(address, address) external pure returns (uint256) {
        return type(uint256).max;
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        revert("nope");
    }
}

contract QuantumLifeboatTest is Test {
    MockEntryPoint ep;
    QuantumCanary canary;
    QuantumHub hub;
    QuantumAccountFactory factory;
    QuantumLifeboat boat;

    address havenA;
    address havenB;
    address wallet = makeAddr("wallet");
    address other = makeAddr("other");
    address keeper = makeAddr("keeper");
    TestToken usdc;
    TestToken anyx;

    function setUp() public {
        vm.warp(1_700_000_000);
        ep = new MockEntryPoint();
        canary = new QuantumCanary();
        hub = new QuantumHub(
            canary,
            address(this),
            QuantumHub.Params({opFee: 0, mailFee: 0, tier1DiscountBps: 0, tier1: 1 ether, tier2: 2 ether, tier3: 3 ether})
        );
        factory = new QuantumAccountFactory(IEntryPoint(address(ep)), hub);
        hub.setAccountFactory(address(factory));
        boat = new QuantumLifeboat(ILifeboatHub(address(hub)));
        havenA = address(factory.createAccount(keccak256("a-root"), keccak256("a-seed"), 0));
        havenB = address(factory.createAccount(keccak256("b-root"), keccak256("b-seed"), 0));
        usdc = new TestToken("USDC");
        anyx = new TestToken("ANYX");
        usdc.mint(wallet, 1_000e6);
        anyx.mint(wallet, 5_000 ether);
        // the canary holds a bounty, so a drop is evidence
        vm.deal(address(this), 1 ether);
        canary.fund{value: 1 ether}();
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _tokens(address a) internal pure returns (address[] memory t) {
        t = new address[](1);
        t[0] = a;
    }

    function _tokens(address a, address b) internal pure returns (address[] memory t) {
        t = new address[](2);
        t[0] = a;
        t[1] = b;
    }

    function _register(address w, address haven, address[] memory tokens) internal {
        vm.startPrank(w);
        for (uint256 i; i < tokens.length; i++) {
            ERC20(tokens[i]).approve(address(boat), type(uint256).max);
        }
        boat.register(haven, tokens);
        vm.stopPrank();
    }

    /// The canary's key "breaks": its balance drops below the floor.
    function _qday() internal {
        vm.deal(canary.canary(), 0);
        assertTrue(hub.isQDay());
        assertTrue(boat.isQDay());
    }

    // ───────────────────────────── registration ─────────────────────────────

    function test_register_requiresQuantumAccount() public {
        vm.startPrank(wallet);
        vm.expectRevert(QuantumLifeboat.NotQuantumAccount.selector);
        boat.register(other, _tokens(address(usdc)));
        vm.expectRevert(QuantumLifeboat.NotQuantumAccount.selector);
        boat.register(address(usdc), _tokens(address(usdc)));
        boat.register(havenA, _tokens(address(usdc)));
        vm.expectRevert(QuantumLifeboat.AlreadyRegistered.selector);
        boat.register(havenA, _tokens(address(usdc)));
        vm.stopPrank();

        (address haven,,, address[] memory toks) = boat.boatOf(wallet);
        assertEq(haven, havenA);
        assertEq(toks.length, 1);
        assertEq(boat.registrantCount(), 1);
        assertTrue(boat.isRegistered(wallet));
    }

    function test_tokens_rejectDuplicatesNonContractsAndTooMany() public {
        vm.startPrank(wallet);
        vm.expectRevert(QuantumLifeboat.BadToken.selector);
        boat.register(havenA, _tokens(address(usdc), address(usdc)));
        vm.expectRevert(QuantumLifeboat.BadToken.selector);
        boat.register(havenA, _tokens(makeAddr("not-a-token")));
        boat.register(havenA, _tokens(address(usdc)));
        vm.expectRevert(QuantumLifeboat.BadToken.selector);
        boat.addTokens(_tokens(address(usdc)));

        address[] memory many = new address[](16);
        for (uint256 i; i < 16; i++) {
            many[i] = address(new TestToken("T"));
        }
        vm.expectRevert(QuantumLifeboat.TooManyTokens.selector);
        boat.addTokens(many);

        boat.addTokens(_tokens(address(anyx)));
        boat.removeToken(address(usdc));
        vm.expectRevert(QuantumLifeboat.BadToken.selector);
        boat.removeToken(address(usdc));
        vm.stopPrank();
        (,,, address[] memory toks) = boat.boatOf(wallet);
        assertEq(toks.length, 1);
        assertEq(toks[0], address(anyx));
    }

    function test_unregister_keepsTheListConsistent() public {
        address w2 = makeAddr("w2");
        address w3 = makeAddr("w3");
        _register(wallet, havenA, _tokens(address(usdc)));
        _register(w2, havenA, _tokens(address(usdc)));
        _register(w3, havenB, _tokens(address(usdc)));

        vm.prank(wallet);
        boat.unregister();
        assertFalse(boat.isRegistered(wallet));
        assertEq(boat.registrantCount(), 2);
        address[] memory list = boat.registrants(0, 10);
        assertEq(list.length, 2);
        assertEq(list[0], w3);
        assertEq(list[1], w2);

        // the moved entry still unregisters cleanly, and the wallet can come back
        vm.prank(w3);
        boat.unregister();
        list = boat.registrants(0, 10);
        assertEq(list.length, 1);
        assertEq(list[0], w2);
        _register(wallet, havenB, _tokens(address(usdc)));
        assertEq(boat.registrantCount(), 2);
    }

    // ───────────────────────────── before Q-Day ─────────────────────────────

    function test_beforeQDay_onlyTheWalletCanEvacuate() public {
        _register(wallet, havenA, _tokens(address(usdc), address(anyx)));

        vm.prank(other);
        vm.expectRevert(QuantumLifeboat.NotQDay.selector);
        boat.evacuate(wallet);
        vm.prank(keeper);
        vm.expectRevert(QuantumLifeboat.NotQDay.selector);
        boat.evacuateMany(0, 10);

        vm.prank(wallet);
        boat.evacuate(wallet);
        assertEq(usdc.balanceOf(havenA), 1_000e6);
        assertEq(anyx.balanceOf(havenA), 5_000 ether);
        assertEq(usdc.balanceOf(wallet), 0);
    }

    function test_evacuate_movesTheSmallerOfBalanceAndAllowance() public {
        vm.startPrank(wallet);
        usdc.approve(address(boat), 300e6);
        boat.register(havenA, _tokens(address(usdc)));
        vm.stopPrank();
        (, uint256[] memory amounts) = boat.coveredOf(wallet);
        assertEq(amounts[0], 300e6);
        _qday();
        vm.prank(keeper);
        boat.evacuate(wallet);
        assertEq(usdc.balanceOf(havenA), 300e6);
        assertEq(usdc.balanceOf(wallet), 700e6);
    }

    // ───────────────────────────── Q-Day ─────────────────────────────

    function test_qday_anyoneEvacuatesEveryone() public {
        address w2 = makeAddr("w2");
        usdc.mint(w2, 42e6);
        _register(wallet, havenA, _tokens(address(usdc), address(anyx)));
        _register(w2, havenB, _tokens(address(usdc)));

        _qday();
        vm.prank(keeper);
        boat.evacuateMany(0, 100);

        assertEq(usdc.balanceOf(havenA), 1_000e6);
        assertEq(anyx.balanceOf(havenA), 5_000 ether);
        assertEq(usdc.balanceOf(havenB), 42e6);
        assertEq(usdc.balanceOf(wallet), 0);
        assertEq(usdc.balanceOf(w2), 0);
    }

    function test_qday_codeAtTheCanaryCountsToo() public {
        _register(wallet, havenA, _tokens(address(usdc)));
        vm.etch(canary.canary(), hex"00"); // an EIP-7702 delegation only the canary's key could sign
        vm.prank(keeper);
        boat.evacuate(wallet);
        assertEq(usdc.balanceOf(havenA), 1_000e6);
    }

    function test_qday_freezesEverySetting() public {
        _register(wallet, havenA, _tokens(address(usdc)));
        _qday();
        vm.startPrank(wallet);
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.queueHaven(havenB);
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.unregister();
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.addTokens(_tokens(address(anyx)));
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.removeToken(address(usdc));
        vm.stopPrank();
        vm.prank(other);
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.register(havenB, _tokens(address(usdc)));
    }

    function test_evacuateMany_pagesAndSkipsEmptyWallets() public {
        address[] memory ws = new address[](5);
        for (uint256 i; i < 5; i++) {
            ws[i] = makeAddr(string(abi.encodePacked("w", i)));
            if (i != 2) usdc.mint(ws[i], 10e6); // ws[2] holds nothing
            _register(ws[i], havenB, _tokens(address(usdc)));
        }
        _qday();
        vm.startPrank(keeper);
        boat.evacuateMany(0, 2);
        assertEq(usdc.balanceOf(havenB), 20e6);
        boat.evacuateMany(2, 2);
        boat.evacuateMany(4, 50); // past the end is fine
        boat.evacuateMany(9, 1);
        vm.stopPrank();
        assertEq(usdc.balanceOf(havenB), 40e6);
    }

    // ───────────────────────────── the lifeboat's own Q-Day detection ─────────────────────────────

    /// HYPE sent straight to the bait (no fund(), no poke()): the canary contract's floor stays 0, so the hub would
    /// miss a theft. The lifeboat recorded the balance at deployment and catches it on its own.
    function test_ownFloor_catchesATheftTheCanaryContractMisses() public {
        QuantumCanary c2 = new QuantumCanary();
        vm.deal(c2.canary(), 1.5 ether);
        QuantumHub hub2 = new QuantumHub(
            c2,
            address(this),
            QuantumHub.Params({opFee: 0, mailFee: 0, tier1DiscountBps: 0, tier1: 1 ether, tier2: 2 ether, tier3: 3 ether})
        );
        QuantumAccountFactory f2 = new QuantumAccountFactory(IEntryPoint(address(ep)), hub2);
        hub2.setAccountFactory(address(f2));
        QuantumLifeboat b2 = new QuantumLifeboat(ILifeboatHub(address(hub2)));
        assertEq(b2.bait(), c2.canary());
        assertEq(b2.floor(), 1.5 ether);
        assertEq(c2.floor(), 0);

        address h2 = address(f2.createAccount(keccak256("h2"), keccak256("h2s"), 0));
        vm.startPrank(wallet);
        usdc.approve(address(b2), type(uint256).max);
        b2.register(h2, _tokens(address(usdc)));
        vm.stopPrank();

        vm.deal(c2.canary(), 1 ether); // part of the bounty leaves the bait
        assertFalse(hub2.isQDay(), "the unpoked canary contract misses it");
        assertTrue(b2.isQDay(), "the lifeboat does not");
        vm.prank(keeper);
        b2.evacuateMany(0, 10);
        assertEq(usdc.balanceOf(h2), 1_000e6);
    }

    /// A top-up of the bait after deployment raises the lifeboat's floor on the next call, with nobody poking.
    function test_ownFloor_followsTopUpsByItself() public {
        uint256 top = canary.canary().balance + 2 ether;
        vm.deal(canary.canary(), top);
        _register(wallet, havenA, _tokens(address(usdc)));
        assertEq(boat.floor(), top);
        vm.deal(canary.canary(), top - 1 ether); // still above the canary contract's floor, below the lifeboat's
        assertFalse(hub.isQDay());
        assertTrue(boat.isQDay());
        vm.prank(keeper);
        boat.evacuate(wallet);
        assertEq(usdc.balanceOf(havenA), 1_000e6);
    }

    /// Once a transaction has seen the evidence, Q-Day stays, even if the thief sends the HYPE back.
    function test_latch_survivesARefill() public {
        _register(wallet, havenA, _tokens(address(usdc)));
        uint256 f = boat.floor();
        vm.deal(canary.canary(), 0);
        assertTrue(boat.sync());
        assertGt(boat.qdayAt(), 0);
        vm.deal(canary.canary(), f * 10); // refilled
        assertTrue(boat.isQDay());
        vm.prank(wallet);
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.queueHaven(havenB);
        vm.prank(keeper);
        boat.evacuate(wallet);
        assertEq(usdc.balanceOf(havenA), 1_000e6);
    }

    function test_sync_beforeQDayOnlyRaisesTheFloor() public {
        vm.deal(canary.canary(), canary.canary().balance + 1 ether);
        assertFalse(boat.sync());
        assertEq(boat.qdayAt(), 0);
        assertEq(boat.floor(), canary.canary().balance);
    }

    // ───────────────────────────── haven changes ─────────────────────────────

    function test_havenChange_needsTheDelay() public {
        _register(wallet, havenA, _tokens(address(usdc)));
        vm.startPrank(wallet);
        vm.expectRevert(QuantumLifeboat.NoPendingChange.selector);
        boat.applyHaven();
        vm.expectRevert(QuantumLifeboat.NotQuantumAccount.selector);
        boat.queueHaven(other);
        boat.queueHaven(havenB);
        vm.warp(block.timestamp + 3 days - 1);
        vm.expectRevert(QuantumLifeboat.TooEarly.selector);
        boat.applyHaven();
        vm.warp(block.timestamp + 1);
        boat.applyHaven();
        vm.stopPrank();
        (address haven, address pending, uint64 eta,) = boat.boatOf(wallet);
        assertEq(haven, havenB);
        assertEq(pending, address(0));
        assertEq(eta, 0);
    }

    function test_havenChange_cancel() public {
        _register(wallet, havenA, _tokens(address(usdc)));
        vm.startPrank(wallet);
        boat.queueHaven(havenB);
        boat.cancelHaven();
        vm.warp(block.timestamp + 4 days);
        vm.expectRevert(QuantumLifeboat.NoPendingChange.selector);
        boat.applyHaven();
        vm.stopPrank();
    }

    /// A key broken shortly before the canary fires: the attacker queues their own Quantum Account as haven. Q-Day
    /// comes before the delay ends, so the change can never apply and the tokens go to the owner's haven.
    function test_havenChange_queuedByAnAttackerNeverApplies() public {
        _register(wallet, havenA, _tokens(address(usdc)));
        vm.prank(wallet); // the attacker, holding the broken key
        boat.queueHaven(havenB);
        vm.warp(block.timestamp + 1 days);
        _qday();
        vm.warp(block.timestamp + 10 days);
        vm.prank(wallet);
        vm.expectRevert(QuantumLifeboat.QDayHappened.selector);
        boat.applyHaven();
        vm.prank(keeper);
        boat.evacuate(wallet);
        assertEq(usdc.balanceOf(havenA), 1_000e6);
        assertEq(usdc.balanceOf(havenB), 0);
    }

    // ───────────────────────────── hostile tokens ─────────────────────────────

    function test_hostileTokens_doNotBlockTheOthers() public {
        LiarToken liar = new LiarToken();
        GasBombToken bomb = new GasBombToken();
        RevertToken rev = new RevertToken();
        NoReturnToken usdt = new NoReturnToken();
        usdt.mint(wallet, 77e6);

        vm.startPrank(wallet);
        usdc.approve(address(boat), type(uint256).max);
        usdt.approve(address(boat), type(uint256).max);
        address[] memory toks = new address[](5);
        toks[0] = address(liar);
        toks[1] = address(bomb);
        toks[2] = address(rev);
        toks[3] = address(usdt);
        toks[4] = address(usdc);
        boat.register(havenA, toks);
        vm.stopPrank();

        _qday();
        vm.expectEmit(true, true, false, false, address(boat));
        emit QuantumLifeboat.EvacuationFailed(wallet, address(liar));
        vm.prank(keeper);
        boat.evacuate{gas: 3_000_000}(wallet);

        assertEq(usdt.balanceOf(havenA), 77e6);
        assertEq(usdc.balanceOf(havenA), 1_000e6);
    }

    // ───────────────────────────── fuzz ─────────────────────────────

    function testFuzz_evacuationMovesMinOfBalanceAndAllowance(uint96 bal, uint96 allowed) public {
        address w = makeAddr("fuzz");
        usdc.mint(w, bal);
        vm.startPrank(w);
        usdc.approve(address(boat), allowed);
        boat.register(havenA, _tokens(address(usdc)));
        vm.stopPrank();
        _qday();
        boat.evacuate(w);
        uint256 expected = bal < allowed ? bal : allowed;
        assertEq(usdc.balanceOf(havenA), expected);
        assertEq(usdc.balanceOf(w), uint256(bal) - expected);
    }
}
