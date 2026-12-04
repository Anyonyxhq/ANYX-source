// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoolKey, V4Lib, IPoolManager} from "../src/interfaces/IUniswapV4.sol";
import {QuantumHub} from "../src/hub/QuantumHub.sol";
import {FeeCollector} from "../src/fees/FeeCollector.sol";
import {QuantumStaking} from "../src/staking/QuantumStaking.sol";
import {IMontraFactory, LaunchParams, Profile, Socials, LaunchPermit} from "../test/utils/MontraTypes.sol";

/// Phase 2: launches the utility token on Montra with the FeeCollector as the creator-fee recipient, then switches
/// on the token utility (staking + tiers) and the buyback-and-burn pool. Run from the hub owner's wallet.
///
///   TOKEN_NAME="..." TOKEN_SYMBOL="..." METADATA_URI="ipfs://..." LOGO_URI="ipfs://..." DESCRIPTION="..." \
///   WEBSITE="https://..." TWITTER="https://x.com/..." TELEGRAM="https://t.me/..." \
///   forge script script/LaunchOnMontra.s.sol --rpc-url elysium --broadcast --private-key $DEPLOYER_KEY
///
/// Env (optional): CONFIG_ID (default 26 = HYPE, 2%, anti-snipe 5 min), FIRST_BUY_WEI (default 0),
///                 SALT (bytes32, default keccak256(symbol)).
/// METADATA MUST BE FINAL: Montra fixes name, symbol, image, description and links at launch.
contract LaunchOnMontra is Script {
    using stdJson for string;

    IMontraFactory constant FACTORY = IMontraFactory(0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15);
    address constant HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);

    function run() external {
        string memory tag = vm.envOr("DEPLOY_TAG", vm.toString(block.chainid));
        string memory dep = vm.readFile(string.concat("deployments/", tag, ".json"));
        QuantumHub hub = QuantumHub(dep.readAddress(".hub"));
        FeeCollector collector = FeeCollector(payable(dep.readAddress(".feeCollector")));
        uint256 firstBuy = vm.envOr("FIRST_BUY_WEI", uint256(0));
        LaunchParams memory p = _params(address(collector), firstBuy);

        vm.startBroadcast();
        (address token, bytes32 poolId) = FACTORY.launch{value: firstBuy}(p);
        PoolKey memory key = PoolKey(address(0), token, 0x800000, 200, HOOK);
        require(V4Lib.poolId(key) == poolId, "unexpected pool key");
        hub.setUtility(token); // the hub creates the staking contract itself
        QuantumStaking staking = QuantumStaking(payable(address(hub.staking())));
        collector.setBuybackPool(key);
        vm.stopBroadcast();

        _write(tag, token, poolId, address(staking));
    }

    /// @dev FeeCollector is the only fee recipient (100%): creator fees are keyless from block one.
    function _params(address collector, uint256 firstBuy) internal view returns (LaunchParams memory p) {
        string memory symbol = vm.envString("TOKEN_SYMBOL");
        address[] memory recipients = new address[](1);
        recipients[0] = collector;
        uint16[] memory shares = new uint16[](1);
        shares[0] = 10_000;
        p.name = vm.envString("TOKEN_NAME");
        p.symbol = symbol;
        p.metadataURI = vm.envString("METADATA_URI");
        p.profile = Profile(
            vm.envOr("LOGO_URI", string("")),
            vm.envOr("DESCRIPTION", string("")),
            Socials(
                vm.envOr("TELEGRAM", string("")),
                vm.envOr("TWITTER", string("")),
                vm.envOr("DISCORD", string("")),
                vm.envOr("WEBSITE", string("")),
                ""
            )
        );
        p.configId = vm.envOr("CONFIG_ID", uint256(26));
        p.supply = 0; // 1,000,000,000 tokens
        p.salt = vm.envOr("SALT", keccak256(bytes(symbol)));
        p.feeRecipients = recipients;
        p.feeShares = shares;
        p.firstBuyAmount = firstBuy;
        p.firstBuyMinOut = 0;
        p.permit = LaunchPermit(0, 0, 0, 0);
    }

    function _write(string memory tag, address token, bytes32 poolId, address staking) internal {
        string memory o = "launch";
        vm.serializeAddress(o, "token", token);
        vm.serializeBytes32(o, "poolId", poolId);
        string memory json = vm.serializeAddress(o, "staking", staking);
        vm.writeJson(json, string.concat("deployments/", tag, "-token.json"));
        console2.log("Token   ", token);
        console2.log("PoolId  ");
        console2.logBytes32(poolId);
        console2.log("Staking ", staking);
    }
}
