// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {QWOTSSigner} from "./utils/QWOTSSigner.sol";
import {QWOTSHarness} from "./QWOTS.t.sol";

/// Cross-language parity: signatures produced by sdk/src/qwots.ts (see sdk/scripts/gen-vectors.ts) must verify
/// on-chain, and key generation must give the same root in both languages.
contract ParityTest is Test {
    using stdJson for string;
    using QWOTSSigner for QWOTSSigner.Key;

    QWOTSHarness h;
    string json;

    function setUp() public {
        h = new QWOTSHarness();
        json = vm.readFile("test/vectors/qwots.json");
    }

    function _checkTree(uint256 t) internal view {
        string memory base = string.concat(".trees[", vm.toString(t), "]");
        bytes32 pubSeed = json.readBytes32(string.concat(base, ".pubSeed"));
        bytes32 root = json.readBytes32(string.concat(base, ".root"));
        for (uint256 i; i < 3; i++) {
            string memory s = string.concat(base, ".sigs[", vm.toString(i), "]");
            uint256 leaf = json.readUint(string.concat(s, ".leaf"));
            bytes32 message = json.readBytes32(string.concat(s, ".message"));
            bytes memory body = json.readBytes(string.concat(s, ".body"));
            assertTrue(h.verify(pubSeed, root, message, leaf, body), "TS signature verifies on-chain");
            assertFalse(h.verify(pubSeed, root, keccak256(abi.encode(message)), leaf, body), "other message fails");
        }
    }

    function test_tsSignaturesVerify_height4() public view {
        _checkTree(0);
    }

    function test_tsSignaturesVerify_height10() public view {
        _checkTree(1);
    }

    function test_keygenParity_sameRootAsSolidity() public view {
        QWOTSSigner.Key memory k = QWOTSSigner.derive(keccak256("alice"), 0, 4);
        assertEq(k.root(), json.readBytes32(".trees[0].root"), "root");
        assertEq(k.pubSeed, json.readBytes32(".trees[0].pubSeed"), "pubSeed");
    }
}
