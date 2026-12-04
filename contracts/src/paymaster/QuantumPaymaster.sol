// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IEntryPoint, IPaymaster, PackedUserOperation} from "../interfaces/IERC4337.sol";
import {QuantumHub} from "../hub/QuantumHub.sol";

/// @title QuantumPaymaster — gasless Quantum Accounts for tier-3 stakers
/// @notice Pays EntryPoint gas for genuine Quantum Accounts whose staked utility token puts them at tier 3,
///         up to a daily HYPE budget per account. Anyone can top up its EntryPoint deposit (the FeeCollector's
///         ops share is meant to fund it).
///         Note: validation reads block.timestamp, the hub/staking and tx.origin, so this paymaster serves only the
///         bundlers the admin lists (the project's relayer), not the public ERC-7562 mempool. That is also what
///         stops a sponsored account from bundling its own ops: a self-bundler keeps whatever the EntryPoint pays
///         the beneficiary beyond the gas it really used (preVerificationGas, the penalty on unused gas).
contract QuantumPaymaster is IPaymaster {
    IEntryPoint public immutable entryPoint;
    QuantumHub public immutable hub;

    uint256 public dailyBudget = 0.02 ether; // HYPE of gas per account per day
    mapping(uint256 day => mapping(address account => uint256 spent)) public spent;

    // Whoever bundles a sponsored op is paid by the EntryPoint out of this paymaster's deposit, at the op's own
    // gas price, plus its preVerificationGas and a 10% penalty on unused execution gas. A tier-3 account that
    // bundles its own ops could turn those into a payout to itself, so sponsored ops must be plainly priced:
    // no priority fee (Elysium's sequencer does not take one anyway) and bounded gas limits.
    uint256 public maxPriorityFeePerGas = 0;
    uint256 public maxPreVerificationGas = 160_000; // the SDK sends 150k; a bundle's real overhead is about 80k
    uint256 public maxOpGas = 4_000_000; // all gas limits of the op together, the paymaster's own included

    uint256 public constant PRIORITY_FEE_CAP = 1 gwei;
    uint256 public constant PRE_VERIFICATION_GAS_CAP = 1_000_000;
    uint256 public constant OP_GAS_CAP = 10_000_000;

    event BudgetSet(uint256 dailyBudget);
    event LimitsSet(uint256 maxPriorityFeePerGas, uint256 maxPreVerificationGas, uint256 maxOpGas);
    event BundlerSet(address indexed bundler, bool allowed);

    /// Bundlers whose bundles may be sponsored (checked as tx.origin).
    mapping(address => bool) public bundlers;
    event Sponsored(address indexed account, uint256 actualGasCost);

    error NotEntryPoint();
    error NotAdmin();
    error NotEligible();
    error OverBudget();
    error PriorityFeeTooHigh();
    error GasTooHigh();
    error NotBundler();

    constructor(IEntryPoint entryPoint_, QuantumHub hub_) {
        entryPoint = entryPoint_;
        hub = hub_;
    }

    modifier onlyEntryPoint() {
        if (msg.sender != address(entryPoint)) revert NotEntryPoint();
        _;
    }

    modifier onlyAdmin() {
        if (!hub.isAdmin(msg.sender)) revert NotAdmin();
        _;
    }

    function eligible(address account) public view returns (bool) {
        return hub.isQuantumAccount(account) && hub.tierOf(account) >= hub.GASLESS_TIER();
    }

    function remainingToday(address account) external view returns (uint256) {
        uint256 s = spent[block.timestamp / 1 days][account];
        return s >= dailyBudget ? 0 : dailyBudget - s;
    }

    function validatePaymasterUserOp(PackedUserOperation calldata userOp, bytes32, uint256 maxCost)
        external
        onlyEntryPoint
        returns (bytes memory context, uint256 validationData)
    {
        address sender = userOp.sender;
        if (!bundlers[tx.origin]) revert NotBundler();
        if (!eligible(sender)) revert NotEligible();
        if (uint256(userOp.gasFees) >> 128 > maxPriorityFeePerGas) revert PriorityFeeTooHigh();
        if (userOp.preVerificationGas > maxPreVerificationGas) revert GasTooHigh();
        uint256 limits = uint256(userOp.accountGasLimits);
        uint256 gas = (limits >> 128) + uint128(limits) + userOp.preVerificationGas
            + uint128(bytes16(userOp.paymasterAndData[20:36])) + uint128(bytes16(userOp.paymasterAndData[36:52]));
        if (gas > maxOpGas) revert GasTooHigh();
        uint256 day = block.timestamp / 1 days;
        uint256 s = spent[day][sender] + maxCost;
        if (s > dailyBudget) revert OverBudget();
        spent[day][sender] = s; // reserve the maximum, settle in postOp
        uint256 postOpGas = uint128(bytes16(userOp.paymasterAndData[36:52]));
        return (abi.encode(sender, day, maxCost, uint256(uint128(limits)), postOpGas), 0);
    }

    /// @dev `actualGasCost` is what the EntryPoint has measured BEFORE this call. Afterwards it also charges this
    ///      deposit for postOp's own gas and a 10% penalty on unused callGasLimit + postOpGasLimit, and pays all of
    ///      it to the bundler. The budget books the upper bound of both (never more than the reserved maxCost), so
    ///      what leaves the deposit for an account in a day never exceeds `dailyBudget`.
    function postOp(PostOpMode, bytes calldata context, uint256 actualGasCost, uint256 actualUserOpFeePerGas)
        external
        onlyEntryPoint
    {
        (address sender, uint256 day, uint256 maxCost, uint256 callGas, uint256 postOpGas) =
            abi.decode(context, (address, uint256, uint256, uint256, uint256));
        uint256 charged = actualGasCost + postOpGas * actualUserOpFeePerGas
            + ((callGas + postOpGas) * actualUserOpFeePerGas) / 10;
        if (charged > maxCost) charged = maxCost;
        spent[day][sender] = spent[day][sender] - maxCost + charged;
        emit Sponsored(sender, charged);
    }

    // ───────────────────────────── funding ─────────────────────────────

    receive() external payable {
        entryPoint.depositTo{value: msg.value}(address(this));
    }

    function deposit() external payable {
        entryPoint.depositTo{value: msg.value}(address(this));
    }

    function depositBalance() external view returns (uint256) {
        return entryPoint.balanceOf(address(this));
    }

    function setLimits(uint256 priorityFee, uint256 preVerificationGas, uint256 opGas) external onlyAdmin {
        if (priorityFee > PRIORITY_FEE_CAP) revert PriorityFeeTooHigh();
        if (preVerificationGas > PRE_VERIFICATION_GAS_CAP || opGas > OP_GAS_CAP) revert GasTooHigh();
        maxPriorityFeePerGas = priorityFee;
        maxPreVerificationGas = preVerificationGas;
        maxOpGas = opGas;
        emit LimitsSet(priorityFee, preVerificationGas, opGas);
    }

    function setDailyBudget(uint256 budget) external onlyAdmin {
        if (budget > 1 ether) revert OverBudget();
        dailyBudget = budget;
        emit BudgetSet(budget);
    }

    /// @notice Withdrawals can only go to the FeeCollector, so sponsorship funds stay inside the system.
    function withdrawToCollector(uint256 amount) external onlyAdmin {
        entryPoint.withdrawTo(payable(hub.feeCollector()), amount);
    }

    function setBundler(address bundler, bool allowed) external onlyAdmin {
        bundlers[bundler] = allowed;
        emit BundlerSet(bundler, allowed);
    }

    function addStake(uint32 unstakeDelaySec) external payable onlyAdmin {
        entryPoint.addStake{value: msg.value}(unstakeDelaySec);
    }

    /// @notice Starts the EntryPoint's unstake delay. After it, `withdrawStake` returns the stake to the FeeCollector.
    function unlockStake() external onlyAdmin {
        entryPoint.unlockStake();
    }

    function withdrawStake() external onlyAdmin {
        entryPoint.withdrawStake(payable(hub.feeCollector()));
    }
}
