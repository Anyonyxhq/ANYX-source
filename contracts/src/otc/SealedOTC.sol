// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title SealedOTC — peer-to-peer OTC escrow with sealed terms
/// @notice The maker escrows what they sell (native HYPE or an ERC-20) and posts only a commitment to the full
///         terms: `commitment = keccak256(abi.encode(terms, salt))`. The price (what is asked and how much) and the
///         counterparty stay off-chain: the maker gives the terms and salt to the taker privately, for example
///         sealed with ML-KEM-768 through QuantumMailbox (see sdk/src/extras.ts). The taker fills by revealing the
///         terms and salt and paying; the contract checks the commitment and swaps both legs atomically. The maker
///         can cancel at any time; after expiry anyone can return the escrow to the maker.
///
///         What is private and what is not:
///           - Public from creation: maker, the sold asset and amount (the escrow transfer shows them anyway), and
///             the expiry (stored so that anyone can refund after it).
///           - Sealed until fill: the asked asset, the asked amount, the named taker. The fill reveals them.
///           - The salt must be 32 random bytes. A guessable salt lets anyone brute-force the price.
///
///         Open orders (taker = address(0)) can be front-run: the fill transaction reveals the terms, and another
///         account could copy them into its own fill first. The maker still gets the agreed price, but the
///         intended taker may lose the deal. Name the taker for private deals. (Elysium is sequenced first-come,
///         first-served, without a public mempool, which narrows but does not remove this.)
///
///         Token support: plain ERC-20s, including ones that return no bool (SafeERC20). Fee-on-transfer and
///         rebasing tokens are rejected: every leg checks the balance change and reverts unless the exact amount
///         arrived. No admin, no fee, no upgradeability.
contract SealedOTC is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @dev Native HYPE is address(0).
    address public constant NATIVE = address(0);

    enum Status {
        None,
        Open,
        Filled,
        Cancelled,
        Refunded
    }

    /// @notice Everything the commitment binds. The taker reveals it at fill.
    struct Terms {
        address maker;
        address sellToken; // escrowed by the maker; address(0) = HYPE
        uint256 sellAmount;
        address buyToken; // paid by the taker to the maker; address(0) = HYPE
        uint256 buyAmount;
        address taker; // address(0) = anyone who knows the terms
        uint64 expiry; // fills allowed while block.timestamp < expiry
    }

    struct Order {
        address maker;
        uint64 expiry;
        Status status;
        address sellToken;
        uint256 sellAmount;
        bytes32 commitment;
    }

    mapping(uint256 id => Order) public orders;
    uint256 public orderCount;

    event OrderCreated(
        uint256 indexed id,
        address indexed maker,
        address indexed sellToken,
        uint256 sellAmount,
        uint64 expiry,
        bytes32 commitment
    );
    event OrderFilled(
        uint256 indexed id, address indexed taker, address buyToken, uint256 buyAmount, address sellToken, uint256 sellAmount
    );
    event OrderCancelled(uint256 indexed id);
    event OrderRefunded(uint256 indexed id, address indexed by);

    error ZeroAmount();
    error BadExpiry();
    error BadValue();
    error NotOpen();
    error Expired();
    error NotExpired();
    error BadReveal();
    error NotTaker();
    error NotMaker();
    error AmountMismatch(uint256 expected, uint256 actual);
    error NativeTransferFailed();

    // ───────────────────────────── maker ─────────────────────────────

    /// @notice Escrows `sellAmount` of `sellToken` and opens an order bound to `commitment`. For an ERC-20, approve
    ///         this contract first (from a Quantum Account: `approve` + `create` in one `executeBatch`). For HYPE,
    ///         send exactly `sellAmount` as value.
    /// @param commitment `commitment(terms, salt)` where `terms.maker = msg.sender` and the sell side and expiry
    ///                   equal the arguments here. The contract cannot check the hidden part; the taker does, by
    ///                   recomputing it before filling (the SDK's `openOtcTerms` does this).
    function create(address sellToken, uint256 sellAmount, uint64 expiry, bytes32 commitment)
        external
        payable
        nonReentrant
        returns (uint256 id)
    {
        if (sellAmount == 0) revert ZeroAmount();
        if (expiry <= block.timestamp) revert BadExpiry();
        if (sellToken == NATIVE) {
            if (msg.value != sellAmount) revert BadValue();
        } else {
            if (msg.value != 0) revert BadValue();
            _pullExact(IERC20(sellToken), msg.sender, sellAmount);
        }
        id = ++orderCount;
        orders[id] = Order(msg.sender, expiry, Status.Open, sellToken, sellAmount, commitment);
        emit OrderCreated(id, msg.sender, sellToken, sellAmount, expiry, commitment);
    }

    /// @notice The maker takes the escrow back. Allowed while the order is open, before or after expiry.
    function cancel(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.status != Status.Open) revert NotOpen();
        if (msg.sender != o.maker) revert NotMaker();
        o.status = Status.Cancelled;
        emit OrderCancelled(id);
        _send(o.sellToken, o.maker, o.sellAmount);
    }

    /// @notice After expiry, anyone can return the escrow to the maker (no terms needed).
    function refund(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.status != Status.Open) revert NotOpen();
        if (block.timestamp < o.expiry) revert NotExpired();
        o.status = Status.Refunded;
        emit OrderRefunded(id, msg.sender);
        _send(o.sellToken, o.maker, o.sellAmount);
    }

    // ───────────────────────────── taker ─────────────────────────────

    /// @notice Reveals the terms and settles: the taker pays `buyAmount` of `buyToken` straight to the maker and
    ///         receives the escrowed `sellAmount` of `sellToken`. For an ERC-20 ask, approve this contract first.
    ///         For a HYPE ask, send exactly `buyAmount` as value.
    function fill(uint256 id, Terms calldata t, bytes32 salt) external payable nonReentrant {
        Order storage o = orders[id];
        if (o.status != Status.Open) revert NotOpen();
        if (block.timestamp >= o.expiry) revert Expired();
        if (keccak256(abi.encode(t, salt)) != o.commitment) revert BadReveal();
        // The commitment was computed off-chain by the maker: make sure its public half matches the escrow.
        if (t.maker != o.maker || t.sellToken != o.sellToken || t.sellAmount != o.sellAmount || t.expiry != o.expiry) {
            revert BadReveal();
        }
        if (t.taker != address(0) && t.taker != msg.sender) revert NotTaker();

        o.status = Status.Filled;
        emit OrderFilled(id, msg.sender, t.buyToken, t.buyAmount, o.sellToken, o.sellAmount);

        // Leg 1: taker -> maker, exact amount.
        if (t.buyToken == NATIVE) {
            if (msg.value != t.buyAmount) revert BadValue();
            _sendNative(o.maker, t.buyAmount);
        } else {
            if (msg.value != 0) revert BadValue();
            _transferExact(IERC20(t.buyToken), msg.sender, o.maker, t.buyAmount);
        }
        // Leg 2: escrow -> taker.
        _send(o.sellToken, msg.sender, o.sellAmount);
    }

    // ───────────────────────────── views ─────────────────────────────

    /// @notice The commitment a maker posts for `t` and `salt`.
    function commitmentOf(Terms calldata t, bytes32 salt) external pure returns (bytes32) {
        return keccak256(abi.encode(t, salt));
    }

    // ───────────────────────────── transfers ─────────────────────────────

    /// @dev Pulls exactly `amount` into this contract or reverts (rejects fee-on-transfer tokens).
    function _pullExact(IERC20 token, address from, uint256 amount) internal {
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        uint256 got = token.balanceOf(address(this)) - before;
        if (got != amount) revert AmountMismatch(amount, got);
    }

    /// @dev Moves exactly `amount` from `from` to `to` or reverts.
    function _transferExact(IERC20 token, address from, address to, uint256 amount) internal {
        uint256 before = token.balanceOf(to);
        token.safeTransferFrom(from, to, amount);
        uint256 got = token.balanceOf(to) - before;
        if (got != amount) revert AmountMismatch(amount, got);
    }

    function _send(address token, address to, uint256 amount) internal {
        if (token == NATIVE) {
            _sendNative(to, amount);
        } else {
            uint256 before = IERC20(token).balanceOf(to);
            IERC20(token).safeTransfer(to, amount);
            uint256 got = IERC20(token).balanceOf(to) - before;
            if (got != amount) revert AmountMismatch(amount, got);
        }
    }

    function _sendNative(address to, uint256 amount) internal {
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert NativeTransferFailed();
    }
}
