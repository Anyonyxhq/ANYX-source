// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {PoolKey, V4Lib, IPoolManager} from "../src/interfaces/IUniswapV4.sol";
import {QuantumHub} from "../src/hub/QuantumHub.sol";
import {FeeCollector} from "../src/fees/FeeCollector.sol";

/// Switches the utility on for a token that already trades on Montra (instead of launching one): the hub creates
/// the staking contract for it, and the FeeCollector buys back and burns it from its Montra pool. Run from the hub
/// owner's wallet.
///
///   TOKEN=0x... forge script script/AdoptToken.s.sol --rpc-url elysium --broadcast --account <keystore>
///
/// Env: TOKEN (required), DEPLOY_TAG (default the chain id). Writes deployments/<tag>-token.json.
/// The token's creator fees stay with its pool's recipient; the collector is funded by account fees.
contract AdoptToken is Script {
    using stdJson for string;

    address constant HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);

    function run() external {
        string memory tag = vm.envOr("DEPLOY_TAG", vm.toString(block.chainid));
        string memory dep = vm.readFile(string.concat("deployments/", tag, ".json"));
        QuantumHub hub = QuantumHub(dep.readAddress(".hub"));
        FeeCollector collector = FeeCollector(payable(dep.readAddress(".feeCollector")));
        address token = vm.envAddress("TOKEN");

        PoolKey memory key = PoolKey(address(0), token, 0x800000, 200, HOOK);
        bytes32 poolId = V4Lib.poolId(key);
        require(V4Lib.sqrtPriceX96(PM, poolId) != 0, "no Montra HYPE pool for this token");
        console2.log("Adopting", IERC20Metadata(token).symbol(), token);

        vm.startBroadcast();
        hub.setUtility(token); // the hub creates the staking contract itself
        collector.setBuybackPool(key);
        vm.stopBroadcast();

        string memory o = "adopt";
        vm.serializeAddress(o, "token", token);
        vm.serializeBytes32(o, "poolId", poolId);
        string memory json = vm.serializeAddress(o, "staking", address(hub.staking()));
        vm.writeJson(json, string.concat("deployments/", tag, "-token.json"));
        console2.log("Staking ", address(hub.staking()));
        console2.logBytes32(poolId);
    }
}
