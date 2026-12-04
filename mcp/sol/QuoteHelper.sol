// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Never deployed. Its runtime code is placed at the quoting address through an `eth_call` state override,
///         so a quote runs the real Montra LaunchRouter swap against live pool state and returns the exact output.
///         Sell quotes override the holder's own address, so its real token balance is used.
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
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

interface IERC20Min {
    function approve(address spender, uint256 amount) external returns (bool);
}

contract QuoteHelper {
    function quote(address router, PoolKey calldata key, bool buy, uint128 amountIn) external returns (uint256 out) {
        if (!buy) IERC20Min(key.currency1).approve(router, amountIn);
        out = IMontraRouter(router).swapExactIn{value: buy ? amountIn : 0}(
            MontraSwap(key, buy, amountIn, 0, address(this), type(uint256).max)
        );
    }

    receive() external payable {}
}
