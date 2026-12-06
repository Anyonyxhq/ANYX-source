// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {QuantumLifeboat, ILifeboatHub} from "../src/lifeboat/QuantumLifeboat.sol";

/// Deploys QuantumLifeboat, bound to the existing hub (which answers isCoreAccount and isQDay). It is standalone:
/// no existing contract changes, and it has no owner, so the deployer key keeps no power after this script.
///
///   forge script script/DeployLifeboat.s.sol --rpc-url elysium --broadcast --account deployer --sender $DEPLOYER_ADDRESS
///
/// Env (optional): DEPLOY_TAG reads deployments/<tag>.json (default: chain id) and writes
///                 deployments/<tag>-lifeboat.json. Use a rehearsal tag (e.g. fork-a) on a local fork.
contract DeployLifeboat is Script {
    using stdJson for string;

    function run() external {
        require(msg.sender != 0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38, "pass --sender <deployer address>");
        string memory tag = vm.envOr("DEPLOY_TAG", vm.toString(block.chainid));
        string memory dep = vm.readFile(string.concat("deployments/", tag, ".json"));
        require(dep.readUint(".chainId") == block.chainid, "deployment file is for another chain");
        address hub = dep.readAddress(".hub");
        address canary = dep.readAddress(".canary");
        require(hub.code.length > 0 && canary.code.length > 0, "hub/canary not deployed on this chain");
        (bool ok, bytes memory ret) = hub.staticcall(abi.encodeWithSignature("canary()"));
        require(ok && abi.decode(ret, (address)) == canary, "hub.canary != deployment canary");

        vm.startBroadcast();
        QuantumLifeboat lifeboat = new QuantumLifeboat(ILifeboatHub(hub));
        vm.stopBroadcast();

        require(address(lifeboat.hub()) == hub, "wiring");

        string memory o = "lifeboat";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeString(o, "base", tag);
        vm.serializeAddress(o, "hub", hub);
        vm.serializeAddress(o, "canary", canary);
        vm.serializeUint(o, "deployBlock", block.number);
        string memory json = vm.serializeAddress(o, "lifeboat", address(lifeboat));
        vm.writeJson(json, string.concat("deployments/", tag, "-lifeboat.json"));

        console2.log("QuantumLifeboat ", address(lifeboat));
        console2.log("written         ", string.concat("deployments/", tag, "-lifeboat.json"));
    }
}
