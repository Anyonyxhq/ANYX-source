// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Minimal Uniswap v4 types used to buy the utility token directly from its Montra pool.
/// PoolManager on Elysium: 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1

struct PoolKey {
    address currency0; // native HYPE = address(0)
    address currency1;
    uint24 fee; // 0x800000 = dynamic fee (Montra)
    int24 tickSpacing; // 200 (Montra)
    address hooks; // Montra LaunchHook
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified; // negative = exact input
    uint160 sqrtPriceLimitX96;
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 swapDelta);
    function settle() external payable returns (uint256 paid);
    function sync(address currency) external;
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32 value);
}

interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

library V4Lib {
    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));
    uint160 internal constant MIN_SQRT_PRICE = 4295128739;
    uint160 internal constant MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342;

    function poolId(PoolKey memory key) internal pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    /// @notice sqrtPriceX96 from slot0, read through PoolManager.extsload (same layout as v4 StateLibrary).
    function sqrtPriceX96(IPoolManager pm, bytes32 id) internal view returns (uint160) {
        bytes32 stateSlot = keccak256(abi.encodePacked(id, POOLS_SLOT));
        return uint160(uint256(pm.extsload(stateSlot)));
    }

    function amount0(int256 delta) internal pure returns (int128) {
        return int128(delta >> 128);
    }

    function amount1(int256 delta) internal pure returns (int128) {
        return int128(delta);
    }
}
