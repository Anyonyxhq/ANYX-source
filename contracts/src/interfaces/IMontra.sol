// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PoolKey} from "./IUniswapV4.sol";

/// Montra (montramarkets.xyz) on Elysium. Live addresses are read from the registry
/// 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7 (get(bytes32)). At the time of writing:
///   LaunchHook   0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC
///   LaunchRouter 0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157
///   Factory      0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15

interface IMontraLaunchHook {
    /// @notice Pays the creator tab of `poolId` to `to`. Callable only by the pool's current recipient.
    function claim(bytes32 poolId, address to) external returns (uint256 amount);
    /// @notice Permissionless: moves pool fees into the creator tab.
    function sweep(bytes32 poolId) external returns (uint256 creatorAmount, uint256 protocolAmount);
    /// @notice Recipient only. Strictly lower, never below the tier floor, not once locked.
    function lowerTotalFee(bytes32 poolId, uint24 totalFee) external;
    function lockFee(bytes32 poolId) external;
    function pendingCreator(bytes32 poolId) external view returns (uint256);
    /// @notice The address that receives the pool's creator fees (the only one that can claim them).
    function recipientOf(bytes32 poolId) external view returns (address);
}

struct MontraSwap {
    PoolKey key;
    bool zeroForOne;
    uint128 amountIn;
    uint128 minAmountOut;
    address recipient;
    uint256 deadline;
}

interface IMontraRouter {
    function swapExactIn(MontraSwap calldata p) external payable returns (uint256 amountOut);
}

interface IMontraRegistry {
    function get(bytes32 key) external view returns (address);
    function isKnownHook(address hook) external view returns (bool);
}
