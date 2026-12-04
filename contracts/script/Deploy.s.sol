// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IEntryPoint} from "../src/interfaces/IERC4337.sol";
import {IPoolManager} from "../src/interfaces/IUniswapV4.sol";
import {QuantumCanary} from "../src/canary/QuantumCanary.sol";
import {QuantumHub} from "../src/hub/QuantumHub.sol";
import {QuantumAccountFactory} from "../src/account/QuantumAccountFactory.sol";
import {FeeCollector} from "../src/fees/FeeCollector.sol";
import {QuantumPaymaster} from "../src/paymaster/QuantumPaymaster.sol";
import {QuantumMailbox} from "../src/mailbox/QuantumMailbox.sol";

/// Phase 1: deploys the system BEFORE the token exists. The FeeCollector address it prints is what the token's
/// Montra launch must name as fee recipient.
///
///   forge script script/Deploy.s.sol --rpc-url elysium --broadcast --account deployer --sender $DEPLOYER_ADDRESS
///
/// Env (optional): DEPLOY_TAG (output deployments/<tag>.json, default chain id; use "local-fork" for rehearsals),
///                 OPS_TREASURY (default: deployer), OP_FEE_WEI, TIER1/TIER2/TIER3 (whole tokens),
///                 STAKERS_BPS, CANARY_BPS, OPS_BPS, RELAYER_ADDRESS (the one bundler whose bundles the paymaster
///                 sponsors; more can be added with setBundler).
contract Deploy is Script {
    IEntryPoint constant EP = IEntryPoint(0x0000000071727De22E5E9d8BAf0edAc6f37da032);
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);

    function run() external {
        // With --keystore/--account, pass --sender <address> so msg.sender is the broadcasting wallet.
        require(msg.sender != 0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38, "pass --sender <deployer address>");
        vm.startBroadcast();
        address deployer = msg.sender;
        address ops = vm.envOr("OPS_TREASURY", deployer);

        QuantumCanary canary = new QuantumCanary();
        QuantumHub hub = new QuantumHub(
            canary,
            deployer,
            QuantumHub.Params({
                opFee: uint128(vm.envOr("OP_FEE_WEI", uint256(0.0001 ether))),
                mailFee: uint128(vm.envOr("MAIL_FEE_WEI", uint256(0.00005 ether))),
                tier1DiscountBps: 5_000,
                tier1: uint96(vm.envOr("TIER1", uint256(100_000)) * 1e18),
                tier2: uint96(vm.envOr("TIER2", uint256(1_000_000)) * 1e18),
                tier3: uint96(vm.envOr("TIER3", uint256(5_000_000)) * 1e18)
            })
        );
        QuantumAccountFactory factory = new QuantumAccountFactory(EP, hub);
        hub.setAccountFactory(address(factory));
        FeeCollector collector = new FeeCollector(
            hub,
            PM,
            uint16(vm.envOr("STAKERS_BPS", uint256(3_000))),
            uint16(vm.envOr("CANARY_BPS", uint256(1_000))),
            uint16(vm.envOr("OPS_BPS", uint256(1_000))),
            ops
        );
        hub.setFeeCollector(address(collector));
        QuantumPaymaster paymaster = new QuantumPaymaster(EP, hub);
        // sponsored ops are bundled only by the project's relayer (RELAYER_ADDRESS); none are sponsored without it
        address relayer = vm.envOr("RELAYER_ADDRESS", address(0));
        if (relayer != address(0)) paymaster.setBundler(relayer, true);
        QuantumMailbox mailbox = new QuantumMailbox(hub);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "canary", address(canary));
        vm.serializeAddress(o, "canaryAddress", canary.canary());
        vm.serializeAddress(o, "hub", address(hub));
        vm.serializeAddress(o, "factory", address(factory));
        vm.serializeAddress(o, "accountImplementation", address(factory.implementation()));
        vm.serializeAddress(o, "feeCollector", address(collector));
        vm.serializeAddress(o, "paymaster", address(paymaster));
        string memory json = vm.serializeAddress(o, "mailbox", address(mailbox));
        vm.writeJson(json, string.concat("deployments/", vm.envOr("DEPLOY_TAG", vm.toString(block.chainid)), ".json"));

        console2.log("QuantumCanary      ", address(canary));
        console2.log("  canary (NUMS)    ", canary.canary());
        console2.log("QuantumHub         ", address(hub));
        console2.log("AccountFactory     ", address(factory));
        console2.log("FeeCollector       ", address(collector), "<- Montra fee recipient");
        console2.log("QuantumPaymaster   ", address(paymaster));
        console2.log("QuantumMailbox     ", address(mailbox));
    }
}
