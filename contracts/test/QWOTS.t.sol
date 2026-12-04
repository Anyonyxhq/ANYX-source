// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {QWOTS} from "../src/pq/QWOTS.sol";
import {QWOTSSigner} from "./utils/QWOTSSigner.sol";

contract QWOTSHarness {
    function verify(bytes32 pubSeed, bytes32 root, bytes32 message, uint256 leaf, bytes calldata body)
        external
        pure
        returns (bool)
    {
        return QWOTS.verifyPacked(pubSeed, root, message, leaf, body);
    }

    function leafOf(bytes32 pubSeed, bytes32 message, uint256 leaf, bytes calldata sig) external pure returns (bytes32) {
        return QWOTS.computeLeaf(pubSeed, message, leaf, sig);
    }
}

contract QWOTSTest is Test {
    using QWOTSSigner for QWOTSSigner.Key;

    QWOTSHarness h;
    QWOTSSigner.Key key;

    function setUp() public {
        h = new QWOTSHarness();
        key = QWOTSSigner.derive(keccak256("master"), 0, 3);
    }

    function test_signVerify_allLeaves() public view {
        for (uint256 leaf; leaf < 8; leaf++) {
            bytes32 msg_ = keccak256(abi.encode("op", leaf));
            assertTrue(h.verify(key.pubSeed, key.root(), msg_, leaf, key.sign(leaf, msg_)));
        }
    }

    function test_onChainLeafMatchesSignerLeaf() public view {
        bytes32 msg_ = keccak256("hello");
        bytes memory body = key.sign(5, msg_);
        bytes memory sig = new bytes(2144);
        for (uint256 i; i < 2144; i++) sig[i] = body[i];
        assertEq(h.leafOf(key.pubSeed, msg_, 5, sig), key.levels[0][5]);
    }

    function test_rejectsOtherMessage() public view {
        bytes memory body = key.sign(2, keccak256("a"));
        assertFalse(h.verify(key.pubSeed, key.root(), keccak256("b"), 2, body));
    }

    function test_rejectsWrongLeafIndex() public view {
        bytes32 m = keccak256("a");
        bytes memory body = key.sign(2, m);
        assertFalse(h.verify(key.pubSeed, key.root(), m, 3, body));
    }

    function test_rejectsOtherPubSeed() public view {
        bytes32 m = keccak256("a");
        bytes memory body = key.sign(2, m);
        assertFalse(h.verify(keccak256("other"), key.root(), m, 2, body));
    }

    function testFuzz_rejectsAnyBitFlip(uint256 pos, uint8 bit) public view {
        bytes32 m = keccak256("fuzz");
        bytes memory body = key.sign(6, m);
        pos = bound(pos, 0, body.length - 1);
        body[pos] = body[pos] ^ bytes1(uint8(1) << (bit % 8));
        assertFalse(h.verify(key.pubSeed, key.root(), m, 6, body));
    }

    function test_rejectsTruncatedPath() public view {
        bytes32 m = keccak256("a");
        bytes memory body = key.sign(1, m);
        bytes memory shorter = new bytes(body.length - 32);
        for (uint256 i; i < shorter.length; i++) shorter[i] = body[i];
        assertFalse(h.verify(key.pubSeed, key.root(), m, 1, shorter));
    }

    function test_gas_verifyHeight10Equivalent() public {
        // Height only adds 10 cheap node hashes; measure the WOTS part on height 3.
        bytes32 m = keccak256("gas");
        bytes memory body = key.sign(4, m);
        uint256 g = gasleft();
        h.verify(key.pubSeed, key.root(), m, 4, body);
        emit log_named_uint("verify gas (h=3, incl. call)", g - gasleft());
    }
}
