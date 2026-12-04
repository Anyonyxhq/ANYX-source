// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SealedOTC} from "../src/otc/SealedOTC.sol";
import {MockERC20, FeeOnTransferERC20, NoBoolERC20} from "./utils/ExtrasMocks.sol";

/// A maker that tries to re-enter when it receives HYPE.
contract ReentrantMaker {
    SealedOTC otc;
    uint256 public target;
    bool public attempted;
    bytes public lastError;

    constructor(SealedOTC otc_) {
        otc = otc_;
    }

    function create(uint256 amount, uint64 expiry, bytes32 c) external payable returns (uint256 id) {
        id = otc.create{value: amount}(address(0), amount, expiry, c);
        target = id;
    }

    receive() external payable {
        if (attempted) return;
        attempted = true;
        try otc.cancel(target) {}
        catch (bytes memory e) {
            lastError = e;
        }
    }
}

contract SealedOTCTest is Test {
    SealedOTC otc;
    MockERC20 usdc;
    NoBoolERC20 nob;
    FeeOnTransferERC20 fot;

    address maker = makeAddr("maker");
    address taker = makeAddr("taker");
    address stranger = makeAddr("stranger");
    bytes32 constant SALT = keccak256("salt");

    function setUp() public {
        vm.warp(1_700_000_000);
        otc = new SealedOTC();
        usdc = new MockERC20("USD", "USD");
        nob = new NoBoolERC20();
        fot = new FeeOnTransferERC20();
        vm.deal(maker, 100 ether);
        vm.deal(taker, 100 ether);
        usdc.mint(maker, 1_000_000e18);
        usdc.mint(taker, 1_000_000e18);
        nob.mint(maker, 1_000_000e6);
        nob.mint(taker, 1_000_000e6);
        fot.mint(maker, 1_000e18);
        fot.mint(taker, 1_000e18);
        vm.prank(maker);
        usdc.approve(address(otc), type(uint256).max);
        vm.prank(taker);
        usdc.approve(address(otc), type(uint256).max);
        vm.prank(maker);
        nob.approve(address(otc), type(uint256).max);
        vm.prank(taker);
        nob.approve(address(otc), type(uint256).max);
        vm.prank(maker);
        fot.approve(address(otc), type(uint256).max);
        vm.prank(taker);
        fot.approve(address(otc), type(uint256).max);
    }

    function _terms(address sell, uint256 sellAmt, address buy, uint256 buyAmt, address who)
        internal
        view
        returns (SealedOTC.Terms memory)
    {
        return SealedOTC.Terms(maker, sell, sellAmt, buy, buyAmt, who, uint64(block.timestamp + 1 days));
    }

    function _commit(SealedOTC.Terms memory t) internal pure returns (bytes32) {
        return keccak256(abi.encode(t, SALT));
    }

    function _create(SealedOTC.Terms memory t) internal returns (uint256 id) {
        vm.prank(t.maker);
        id = otc.create{value: t.sellToken == address(0) ? t.sellAmount : 0}(
            t.sellToken, t.sellAmount, t.expiry, _commit(t)
        );
    }

    // ───────────────────────────── commitment encoding ─────────────────────────────

    /// The same vector is checked by sdk/test/extras.test.ts (otcCommitment).
    function test_commitment_parityVector() public view {
        SealedOTC.Terms memory t = SealedOTC.Terms(
            0x1111111111111111111111111111111111111111,
            address(0),
            1.5 ether,
            0x2222222222222222222222222222222222222222,
            3_000e6,
            0x3333333333333333333333333333333333333333,
            1_800_000_000
        );
        bytes32 salt = bytes32(uint256(0xabcdef));
        bytes32 c = keccak256(abi.encode(t, salt));
        assertEq(otc.commitmentOf(t, salt), c);
        assertEq(c, 0x558fc94beeeca777a5a4ac0718622d088653abd12ff6ec73adbe6e9278e3ae0e);
    }

    // ───────────────────────────── happy paths ─────────────────────────────

    function test_hypeForErc20() public {
        SealedOTC.Terms memory t = _terms(address(0), 2 ether, address(usdc), 6_000e18, taker);
        uint256 id = _create(t);
        assertEq(address(otc).balance, 2 ether);
        (address m, uint64 exp, SealedOTC.Status st, address sellToken, uint256 sellAmount, bytes32 c) = otc.orders(id);
        assertEq(m, maker);
        assertEq(exp, t.expiry);
        assertEq(uint8(st), uint8(SealedOTC.Status.Open));
        assertEq(sellToken, address(0));
        assertEq(sellAmount, 2 ether);
        assertEq(c, _commit(t));

        uint256 tb = taker.balance;
        uint256 mu = usdc.balanceOf(maker);
        vm.prank(taker);
        otc.fill(id, t, SALT);
        assertEq(taker.balance, tb + 2 ether);
        assertEq(usdc.balanceOf(maker), mu + 6_000e18);
        assertEq(address(otc).balance, 0);
        (,, st,,,) = otc.orders(id);
        assertEq(uint8(st), uint8(SealedOTC.Status.Filled));
    }

    function test_erc20ForHype_openTaker() public {
        SealedOTC.Terms memory t = _terms(address(usdc), 1_000e18, address(0), 0.4 ether, address(0));
        uint256 id = _create(t);
        assertEq(usdc.balanceOf(address(otc)), 1_000e18);
        uint256 mb = maker.balance;
        vm.prank(stranger);
        vm.deal(stranger, 1 ether);
        otc.fill{value: 0.4 ether}(id, t, SALT);
        assertEq(maker.balance, mb + 0.4 ether);
        assertEq(usdc.balanceOf(stranger), 1_000e18);
    }

    function test_noBoolTokenBothLegs() public {
        SealedOTC.Terms memory t = _terms(address(nob), 500e6, address(usdc), 500e18, taker);
        uint256 id = _create(t);
        vm.prank(taker);
        otc.fill(id, t, SALT);
        assertEq(nob.balanceOf(taker), 1_000_000e6 + 500e6);

        t = _terms(address(usdc), 10e18, address(nob), 10e6, taker);
        id = _create(t);
        vm.prank(taker);
        otc.fill(id, t, SALT);
        assertEq(nob.balanceOf(maker), 1_000_000e6 - 500e6 + 10e6);
    }

    // ───────────────────────────── wrong reveals ─────────────────────────────

    function test_wrongReveal() public {
        SealedOTC.Terms memory t = _terms(address(0), 1 ether, address(usdc), 100e18, taker);
        uint256 id = _create(t);
        vm.startPrank(taker);
        vm.expectRevert(SealedOTC.BadReveal.selector);
        otc.fill(id, t, keccak256("wrong salt"));
        SealedOTC.Terms memory cheap = _terms(address(0), 1 ether, address(usdc), 1, taker);
        vm.expectRevert(SealedOTC.BadReveal.selector);
        otc.fill(id, cheap, SALT);
        vm.stopPrank();
    }

    /// A maker who commits to more than they escrowed cannot get the order filled.
    function test_commitmentMustMatchEscrow() public {
        SealedOTC.Terms memory t = _terms(address(0), 5 ether, address(usdc), 100e18, taker);
        vm.prank(maker);
        uint256 id = otc.create{value: 1 ether}(address(0), 1 ether, t.expiry, _commit(t));
        vm.prank(taker);
        vm.expectRevert(SealedOTC.BadReveal.selector);
        otc.fill(id, t, SALT);
    }

    function test_wrongTaker() public {
        SealedOTC.Terms memory t = _terms(address(0), 1 ether, address(usdc), 100e18, taker);
        uint256 id = _create(t);
        usdc.mint(stranger, 100e18);
        vm.startPrank(stranger);
        usdc.approve(address(otc), type(uint256).max);
        vm.expectRevert(SealedOTC.NotTaker.selector);
        otc.fill(id, t, SALT);
        vm.stopPrank();
    }

    function test_badValue() public {
        SealedOTC.Terms memory t = _terms(address(usdc), 1e18, address(0), 1 ether, taker);
        uint256 id = _create(t);
        vm.prank(taker);
        vm.expectRevert(SealedOTC.BadValue.selector);
        otc.fill{value: 0.9 ether}(id, t, SALT);

        SealedOTC.Terms memory t2 = _terms(address(0), 1 ether, address(usdc), 1e18, taker);
        uint256 id2 = _create(t2);
        vm.prank(taker);
        vm.expectRevert(SealedOTC.BadValue.selector);
        otc.fill{value: 1}(id2, t2, SALT);

        vm.startPrank(maker);
        vm.expectRevert(SealedOTC.BadValue.selector);
        otc.create{value: 1}(address(0), 2, t.expiry, bytes32(0));
        vm.expectRevert(SealedOTC.BadValue.selector);
        otc.create{value: 1}(address(usdc), 1, t.expiry, bytes32(0));
        vm.expectRevert(SealedOTC.ZeroAmount.selector);
        otc.create(address(usdc), 0, t.expiry, bytes32(0));
        vm.expectRevert(SealedOTC.BadExpiry.selector);
        otc.create(address(usdc), 1, uint64(block.timestamp), bytes32(0));
        vm.stopPrank();
    }

    // ───────────────────────────── lifecycle ─────────────────────────────

    function test_expiryRefund_byAnyone() public {
        SealedOTC.Terms memory t = _terms(address(usdc), 1_000e18, address(0), 1 ether, taker);
        uint256 id = _create(t);
        uint256 before = usdc.balanceOf(maker);
        vm.expectRevert(SealedOTC.NotExpired.selector);
        otc.refund(id);
        vm.warp(t.expiry);
        vm.prank(taker);
        vm.expectRevert(SealedOTC.Expired.selector);
        otc.fill{value: 1 ether}(id, t, SALT);
        vm.prank(stranger);
        otc.refund(id);
        assertEq(usdc.balanceOf(maker), before + 1_000e18);
        vm.expectRevert(SealedOTC.NotOpen.selector);
        otc.refund(id);
    }

    function test_cancel_onlyMaker() public {
        SealedOTC.Terms memory t = _terms(address(0), 3 ether, address(usdc), 1e18, taker);
        uint256 id = _create(t);
        vm.prank(stranger);
        vm.expectRevert(SealedOTC.NotMaker.selector);
        otc.cancel(id);
        uint256 mb = maker.balance;
        vm.prank(maker);
        otc.cancel(id);
        assertEq(maker.balance, mb + 3 ether);
        vm.prank(taker);
        vm.expectRevert(SealedOTC.NotOpen.selector);
        otc.fill(id, t, SALT);
    }

    function test_noDoubleFill() public {
        SealedOTC.Terms memory t = _terms(address(0), 1 ether, address(usdc), 1e18, taker);
        uint256 id = _create(t);
        vm.startPrank(taker);
        otc.fill(id, t, SALT);
        vm.expectRevert(SealedOTC.NotOpen.selector);
        otc.fill(id, t, SALT);
        vm.stopPrank();
        vm.prank(maker);
        vm.expectRevert(SealedOTC.NotOpen.selector);
        otc.cancel(id);
    }

    function test_unknownOrder() public {
        SealedOTC.Terms memory t = _terms(address(0), 1 ether, address(usdc), 1e18, taker);
        vm.prank(taker);
        vm.expectRevert(SealedOTC.NotOpen.selector);
        otc.fill(42, t, SALT);
    }

    // ───────────────────────────── hostile tokens / callers ─────────────────────────────

    function test_feeOnTransferRejected() public {
        vm.prank(maker);
        vm.expectRevert(abi.encodeWithSelector(SealedOTC.AmountMismatch.selector, 100e18, 99e18));
        otc.create(address(fot), 100e18, uint64(block.timestamp + 1 days), bytes32(0));

        SealedOTC.Terms memory t = _terms(address(0), 1 ether, address(fot), 100e18, taker);
        uint256 id = _create(t);
        vm.prank(taker);
        vm.expectRevert(abi.encodeWithSelector(SealedOTC.AmountMismatch.selector, 100e18, 99e18));
        otc.fill(id, t, SALT);
    }

    function test_reentrancyBlocked() public {
        ReentrantMaker rm = new ReentrantMaker(otc);
        vm.deal(address(rm), 1 ether);
        SealedOTC.Terms memory t =
            SealedOTC.Terms(address(rm), address(0), 1 ether, address(0), 0.5 ether, taker, uint64(block.timestamp + 1));
        uint256 id = rm.create(1 ether, t.expiry, keccak256(abi.encode(t, SALT)));
        // Filling pays the maker in HYPE; the maker re-enters cancel() to also take the escrow back.
        vm.prank(taker);
        otc.fill{value: 0.5 ether}(id, t, SALT);
        assertTrue(rm.attempted());
        assertEq(bytes4(rm.lastError()), ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        assertEq(address(rm).balance, 0.5 ether, "maker got the price only");
        assertEq(address(otc).balance, 0);
    }

    function test_nonContractTokenRejected() public {
        vm.prank(maker);
        vm.expectRevert();
        otc.create(makeAddr("notAToken"), 1, uint64(block.timestamp + 1), bytes32(0));
    }

    function testFuzz_onlyExactRevealFills(uint256 buyAmount, bytes32 salt, uint256 guess) public {
        buyAmount = bound(buyAmount, 1, 1_000_000e18);
        vm.assume(guess != buyAmount);
        SealedOTC.Terms memory t = _terms(address(0), 1 ether, address(usdc), buyAmount, taker);
        vm.prank(maker);
        uint256 id = otc.create{value: 1 ether}(address(0), 1 ether, t.expiry, keccak256(abi.encode(t, salt)));
        SealedOTC.Terms memory g = _terms(address(0), 1 ether, address(usdc), guess, taker);
        vm.prank(taker);
        vm.expectRevert(SealedOTC.BadReveal.selector);
        otc.fill(id, g, salt);
        vm.prank(taker);
        otc.fill(id, t, salt);
    }
}
