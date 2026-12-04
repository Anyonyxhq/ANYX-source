// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IEntryPoint, PackedUserOperation} from "../../src/interfaces/IERC4337.sol";
import {IPoolManager, PoolKey, V4Lib} from "../../src/interfaces/IUniswapV4.sol";
import {IMontraRouter, MontraSwap} from "../../src/interfaces/IMontra.sol";
import {QuantumCanary} from "../../src/canary/QuantumCanary.sol";
import {QuantumHub} from "../../src/hub/QuantumHub.sol";
import {QuantumAccount} from "../../src/account/QuantumAccount.sol";
import {QuantumAccountFactory} from "../../src/account/QuantumAccountFactory.sol";
import {QuantumStaking} from "../../src/staking/QuantumStaking.sol";
import {FeeCollector} from "../../src/fees/FeeCollector.sol";
import {QuantumPaymaster} from "../../src/paymaster/QuantumPaymaster.sol";
import {QuantumMailbox} from "../../src/mailbox/QuantumMailbox.sol";
import {QWOTSSigner} from "./QWOTSSigner.sol";
import {IMontraFactory, LaunchParams, Profile, Socials, LaunchPermit} from "./MontraTypes.sol";

/// Fork of Elysium mainnet with the whole system deployed and our token launched on Montra.
abstract contract SystemBase is Test {
    using QWOTSSigner for QWOTSSigner.Key;

    uint256 internal constant FORK_BLOCK = 16250154;
    IEntryPoint internal constant EP = IEntryPoint(0x0000000071727De22E5E9d8BAf0edAc6f37da032);
    IPoolManager internal constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    IMontraFactory internal constant MONTRA_FACTORY = IMontraFactory(0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15);
    IMontraRouter internal constant MONTRA_ROUTER = IMontraRouter(0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157);
    address internal constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    uint256 internal constant CONFIG_HYPE_2PCT_SNIPE_5M = 26;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    QuantumCanary canary;
    QuantumHub hub;
    QuantumAccountFactory factory;
    QuantumStaking staking;
    FeeCollector collector;
    QuantumPaymaster paymaster;
    QuantumMailbox mailbox;

    address token;
    bytes32 poolId;
    PoolKey key;

    address ops = makeAddr("opsTreasury");
    address bundler = makeAddr("bundler");

    // Per-account signing state for tests: next free leaf per tree root.
    mapping(bytes32 => uint256) internal nextLeaf;

    function setUp() public virtual {
        vm.createSelectFork("elysium", _forkBlock());

        canary = new QuantumCanary();
        hub = new QuantumHub(
            canary,
            address(this),
            QuantumHub.Params({
                opFee: 0.0001 ether,
                mailFee: 0.00005 ether,
                tier1DiscountBps: 5_000,
                tier1: 100_000 ether,
                tier2: 1_000_000 ether,
                tier3: 5_000_000 ether
            })
        );
        factory = new QuantumAccountFactory(EP, hub);
        hub.setAccountFactory(address(factory));
        collector = new FeeCollector(hub, PM, 3_000, 1_000, 1_000, ops);
        hub.setFeeCollector(address(collector));
        paymaster = new QuantumPaymaster(EP, hub);
        paymaster.setBundler(bundler, true);
        mailbox = new QuantumMailbox(hub);

        _launchToken();
        hub.setUtility(token);
        staking = QuantumStaking(payable(address(hub.staking())));
        collector.setBuybackPool(key);

        vm.deal(bundler, 10 ether);
    }

    function _forkBlock() internal view virtual returns (uint256) {
        return FORK_BLOCK;
    }

    function _launchToken() internal virtual {
        address[] memory recipients = new address[](1);
        recipients[0] = address(collector);
        uint16[] memory shares = new uint16[](1);
        shares[0] = 10_000;
        LaunchParams memory p = LaunchParams({
            name: "Quantum Test",
            symbol: "QTEST",
            metadataURI: "ipfs://quantum-test",
            profile: Profile("", "test", Socials("", "", "", "", "")),
            configId: CONFIG_HYPE_2PCT_SNIPE_5M,
            supply: 0,
            salt: keccak256("quantum-test"),
            feeRecipients: recipients,
            feeShares: shares,
            firstBuyAmount: 0,
            firstBuyMinOut: 0,
            permit: LaunchPermit(0, 0, 0, 0)
        });
        (token, poolId) = MONTRA_FACTORY.launch(p);
        key = PoolKey(address(0), token, 0x800000, 200, MONTRA_HOOK);
        assertEq(V4Lib.poolId(key), poolId, "pool key");
        vm.warp(block.timestamp + 301); // past the 5-minute anti-snipe window
    }

    // ───────────────────────────── market helpers ─────────────────────────────

    function _buy(address who, uint256 hypeIn) internal returns (uint256 out) {
        vm.deal(who, who.balance + hypeIn);
        vm.prank(who);
        out = MONTRA_ROUTER.swapExactIn{value: hypeIn}(
            MontraSwap(key, true, uint128(hypeIn), 0, who, block.timestamp + 60)
        );
    }

    function _sell(address who, uint256 amount) internal returns (uint256 out) {
        vm.startPrank(who);
        IERC20(token).approve(address(MONTRA_ROUTER), amount);
        out = MONTRA_ROUTER.swapExactIn(MontraSwap(key, false, uint128(amount), 0, who, block.timestamp + 60));
        vm.stopPrank();
    }

    // ───────────────────────────── account helpers ─────────────────────────────

    function _key(string memory name, uint256 epoch) internal pure returns (QWOTSSigner.Key memory) {
        return QWOTSSigner.derive(keccak256(bytes(name)), epoch, 4);
    }

    function _addr(QWOTSSigner.Key memory k) internal view returns (address) {
        return factory.getAddress(k.root(), k.pubSeed, 0);
    }

    function _initCode(QWOTSSigner.Key memory k) internal view returns (bytes memory) {
        return abi.encodePacked(address(factory), abi.encodeCall(factory.createAccount, (k.root(), k.pubSeed, 0)));
    }

    function _op(address sender, bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op.sender = sender;
        op.nonce = EP.getNonce(sender, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(1_000_000) << 128) | uint256(3_000_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
    }

    function _sign(PackedUserOperation memory op, QWOTSSigner.Key memory k) internal returns (PackedUserOperation memory) {
        bytes32 h = EP.getUserOpHash(op);
        uint256 leaf = nextLeaf[k.root()]++;
        op.signature = k.accountSig(leaf, h);
        return op;
    }

    function _signWithLeaf(PackedUserOperation memory op, QWOTSSigner.Key memory k, uint256 leaf)
        internal
        view
        returns (PackedUserOperation memory)
    {
        op.signature = k.accountSig(leaf, EP.getUserOpHash(op));
        return op;
    }

    function _submit(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops_ = new PackedUserOperation[](1);
        ops_[0] = op;
        vm.prank(bundler, bundler);
        EP.handleOps(ops_, payable(bundler));
    }

    /// Signs with the master key and submits. Creates the account on first use.
    function _run(QWOTSSigner.Key memory k, bytes memory callData) internal returns (address acc) {
        acc = _addr(k);
        PackedUserOperation memory op = _op(acc, callData);
        if (acc.code.length == 0) op.initCode = _initCode(k);
        _submit(_sign(op, k));
    }

    function _exec(address target, uint256 value, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(QuantumAccount.execute, (target, value, data));
    }

    function _batch(QuantumAccount.Call[] memory calls) internal pure returns (bytes memory) {
        return abi.encodeCall(QuantumAccount.executeBatch, (calls));
    }
}
