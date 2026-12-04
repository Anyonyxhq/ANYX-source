// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {
    QuantumInheritance, IEntryPointNonce, IQuantumRegistry
} from "../src/inheritance/QuantumInheritance.sol";
import {SealedOTC} from "../src/otc/SealedOTC.sol";

/// Extras: deploys QuantumInheritance (bound to the existing hub and EntryPoint v0.7) and SealedOTC. Both are
/// standalone: the phase-1 contracts are not touched and existing accounts opt in with their own PQ-signed ops.
/// Neither contract has an owner, so the deployer key keeps no power after this script.
///
///   forge script script/DeployExtras.s.sol --rpc-url elysium --broadcast --account deployer --sender $DEPLOYER_ADDRESS
///
/// Env (optional): DEPLOY_TAG reads deployments/<tag>.json (default: chain id) and writes
///                 deployments/<tag>-extras.json. Use a rehearsal tag (e.g. fork-a) on a local fork.
contract DeployExtras is Script {
    using stdJson for string;

    address constant ENTRY_POINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;

    function run() external {
        // With --keystore/--account, pass --sender <address> so msg.sender is the broadcasting wallet.
        require(msg.sender != 0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38, "pass --sender <deployer address>");
        string memory tag = vm.envOr("DEPLOY_TAG", vm.toString(block.chainid));
        string memory dep = vm.readFile(string.concat("deployments/", tag, ".json"));
        require(dep.readUint(".chainId") == block.chainid, "deployment file is for another chain");
        address hub = dep.readAddress(".hub");
        address factory = dep.readAddress(".factory");
        require(hub.code.length > 0 && factory.code.length > 0, "hub/factory not deployed on this chain");
        require(ENTRY_POINT.code.length > 0, "EntryPoint v0.7 missing");
        // The hub must already know the factory, or configure() would refuse every account.
        (bool ok, bytes memory ret) = hub.staticcall(abi.encodeWithSignature("accountFactory()"));
        require(ok && abi.decode(ret, (address)) == factory, "hub.accountFactory != deployment factory");

        vm.startBroadcast();
        QuantumInheritance inheritance =
            new QuantumInheritance(IEntryPointNonce(ENTRY_POINT), IQuantumRegistry(hub));
        SealedOTC otc = new SealedOTC();
        vm.stopBroadcast();

        require(address(inheritance.hub()) == hub && address(inheritance.entryPoint()) == ENTRY_POINT, "wiring");

        string memory o = "extras";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeString(o, "base", tag);
        vm.serializeAddress(o, "hub", hub);
        vm.serializeAddress(o, "entryPoint", ENTRY_POINT);
        vm.serializeAddress(o, "inheritance", address(inheritance));
        string memory json = vm.serializeAddress(o, "sealedOtc", address(otc));
        vm.writeJson(json, string.concat("deployments/", tag, "-extras.json"));

        console2.log("QuantumInheritance ", address(inheritance));
        console2.log("SealedOTC          ", address(otc));
        console2.log("written            ", string.concat("deployments/", tag, "-extras.json"));
    }
}
