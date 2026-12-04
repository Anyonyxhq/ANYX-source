// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title QuantumStaking — stake the utility token to unlock tiers and earn real HYPE yield
/// @notice Stake from your Quantum Account: the staked amount sets the account's tier in QuantumHub (fee-free ops,
///         agent sessions, gasless ops). The FeeCollector streams a share of all protocol revenue (Montra creator
///         fees, per-operation fees, sealed-message fees) here as HYPE, split pro rata.
///         Unstaking has a 7-day cooldown. Cooling-down tokens neither count for tiers nor earn yield, which stops
///         flash-staking.
contract QuantumStaking is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant COOLDOWN = 7 days;
    uint256 internal constant ACC = 1e36;

    struct Pending {
        uint128 amount;
        uint64 unlockAt;
    }

    IERC20 public immutable token;

    mapping(address => uint256) public stakedOf;
    uint256 public totalStaked;
    mapping(address => Pending) public pending;

    uint256 public rewardPerToken; // HYPE wei per token unit, scaled by ACC
    uint256 public queuedRewards; // received while nothing was staked
    uint256 public totalRewards;
    mapping(address => uint256) public paidPerToken;
    mapping(address => uint256) public owed;

    event Staked(address indexed account, uint256 amount);
    event UnstakeRequested(address indexed account, uint256 amount, uint64 unlockAt);
    event Withdrawn(address indexed account, uint256 amount);
    event RewardAdded(uint256 amount, uint256 rewardPerToken);
    event RewardClaimed(address indexed account, uint256 amount);

    error ZeroAmount();
    error Insufficient();
    error Locked();
    error SendFailed();

    constructor(IERC20 token_) {
        token = token_;
    }

    receive() external payable {
        _addReward(msg.value);
    }

    function notifyReward() external payable {
        _addReward(msg.value);
    }

    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _update(msg.sender);
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - before;
        stakedOf[msg.sender] += received;
        totalStaked += received;
        if (queuedRewards > 0) {
            uint256 q = queuedRewards;
            queuedRewards = 0;
            _addReward(q);
        }
        emit Staked(msg.sender, received);
    }

    function requestUnstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (amount > stakedOf[msg.sender]) revert Insufficient();
        _update(msg.sender);
        stakedOf[msg.sender] -= amount;
        totalStaked -= amount;
        Pending storage p = pending[msg.sender];
        p.amount += uint128(amount);
        p.unlockAt = uint64(block.timestamp + COOLDOWN);
        emit UnstakeRequested(msg.sender, amount, p.unlockAt);
    }

    function withdraw() external nonReentrant {
        Pending memory p = pending[msg.sender];
        if (p.amount == 0) revert ZeroAmount();
        if (block.timestamp < p.unlockAt) revert Locked();
        delete pending[msg.sender];
        token.safeTransfer(msg.sender, p.amount);
        emit Withdrawn(msg.sender, p.amount);
    }

    function claim() external nonReentrant returns (uint256 amount) {
        _update(msg.sender);
        amount = owed[msg.sender];
        if (amount == 0) return 0;
        owed[msg.sender] = 0;
        (bool ok,) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert SendFailed();
        emit RewardClaimed(msg.sender, amount);
    }

    function earned(address account) public view returns (uint256) {
        return owed[account] + (stakedOf[account] * (rewardPerToken - paidPerToken[account])) / ACC;
    }

    function _update(address account) internal {
        owed[account] = earned(account);
        paidPerToken[account] = rewardPerToken;
    }

    function _addReward(uint256 amount) internal {
        if (amount == 0) return;
        totalRewards += amount;
        if (totalStaked == 0) {
            queuedRewards += amount;
            return;
        }
        rewardPerToken += (amount * ACC) / totalStaked;
        emit RewardAdded(amount, rewardPerToken);
    }
}
