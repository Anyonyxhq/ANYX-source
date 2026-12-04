// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {SpendVerifier} from "../../src/shield/SpendVerifier.sol";
import {SpendVerifierDeploy} from "../../src/shield/SpendVerifierDeploy.sol";
import {SpendAirEval0} from "../../src/shield/SpendAirEval0.sol";
import {SpendAirEval1} from "../../src/shield/SpendAirEval1.sol";

/// Run with: FOUNDRY_PROFILE=shield forge test -vv
/// The vector is produced by shield/scripts/gen-solidity.ts (a real 2-in-2-out spend at the production depth).
contract SpendVerifierTest is Test {
    SpendVerifier verifier;
    bytes proof;
    uint256[] publics;
    bytes32 extra;

    uint256 constant P = 2013265921;

    function setUp() public {
        verifier = SpendVerifierDeploy.deploy();
        string memory json = vm.readFile("test/vectors/shield-spend.json");
        proof = vm.parseJsonBytes(json, ".proof");
        publics = abi.decode(vm.parseJson(json, ".publics"), (uint256[]));
        extra = vm.parseJsonBytes32(json, ".extra");
    }

    function test_validProof() public view {
        bytes memory p = proof; // out of storage first, so the measurement covers the verifier only
        uint256[] memory pubs = publics;
        uint256 g = gasleft();
        assertTrue(verifier.verify(p, pubs, extra));
        uint256 used = g - gasleft();
        uint256 cd = calldataGas(abi.encodeCall(SpendVerifier.verify, (proof, publics, extra)));
        console.log("proof bytes          ", proof.length);
        console.log("verify execution gas ", used);
        console.log("calldata gas (EIP-2028)", cd);
        console.log("tx total (approx.)   ", used + cd + 21000);
    }

    /// The verifier refuses evaluators that are not the code generated for this circuit.
    function test_pinsItsEvaluators() public {
        address[8] memory airs;
        for (uint256 i = 0; i < 8; i++) {
            airs[i] = address(uint160(uint256(keccak256(abi.encode(i)))));
        }
        airs[0] = verifier.AIR0();
        airs[1] = verifier.AIR1();
        airs[2] = verifier.AIR2();
        airs[3] = verifier.AIR3();
        airs[4] = verifier.AIR4();
        airs[5] = verifier.AIR5();
        airs[6] = verifier.AIR6();
        airs[7] = verifier.AIR7();
        new SpendVerifier(airs); // the right set deploys

        address[8] memory swapped = copy8(airs);
        (swapped[0], swapped[1]) = (airs[1], airs[0]);
        vm.expectRevert(abi.encodeWithSelector(SpendVerifier.WrongEvaluator.selector, 0));
        new SpendVerifier(swapped);

        address[8] memory empty = copy8(airs);
        empty[5] = address(0x1234);
        vm.expectRevert(abi.encodeWithSelector(SpendVerifier.WrongEvaluator.selector, 5));
        new SpendVerifier(empty);

        // an evaluator with different code (another chunk's code placed at a fresh address)
        address[8] memory forged = copy8(airs);
        address fake = address(0xFA4E);
        vm.etch(fake, address(new SpendAirEval1()).code);
        forged[0] = fake;
        vm.expectRevert(abi.encodeWithSelector(SpendVerifier.WrongEvaluator.selector, 0));
        new SpendVerifier(forged);
        vm.etch(fake, address(new SpendAirEval0()).code); // identical code passes the pin, as intended
        new SpendVerifier(forged);
    }

    function copy8(address[8] memory a) internal pure returns (address[8] memory b) {
        for (uint256 i = 0; i < 8; i++) {
            b[i] = a[i];
        }
    }

    function calldataGas(bytes memory data) internal pure returns (uint256 g) {
        for (uint256 i = 0; i < data.length; i++) {
            g += data[i] == 0 ? 4 : 16;
        }
    }

    function expectFail(bytes memory p, uint256[] memory pubs, bytes32 ex) internal {
        (bool ok,) = address(verifier).call(abi.encodeCall(SpendVerifier.verify, (p, pubs, ex)));
        assertFalse(ok, "a corrupted statement or proof was accepted");
    }

    function test_rejectsWrongStatement() public {
        for (uint256 i = 0; i < publics.length; i += 7) {
            uint256[] memory pubs = publics;
            pubs[i] = (pubs[i] + 1) % P;
            expectFail(proof, pubs, extra);
        }
        // the token and the leaf index too (not on the stride above)
        uint256[3] memory named = [uint256(44), 53, 41];
        for (uint256 k = 0; k < named.length; k++) {
            uint256[] memory pubs = publics;
            pubs[named[k]] = (pubs[named[k]] + 1) % P;
            expectFail(proof, pubs, extra);
        }
        // a real element plus P: the same value mod P, but not canonical
        uint256[] memory alias_ = publics;
        alias_[8] = alias_[8] + P;
        expectFail(proof, alias_, extra);
        uint256[] memory big = publics;
        big[3] = P; // non-canonical
        expectFail(proof, big, extra);
        expectFail(proof, publics, bytes32(uint256(extra) ^ 1));
        uint256[] memory short = new uint256[](publics.length - 1);
        expectFail(proof, short, extra);
    }

    /// Flip one byte at many offsets across every section of the proof.
    function test_rejectsTamperedProof() public {
        uint256 n = proof.length;
        uint256[24] memory offs = [
            uint256(0),
            31,
            32,
            63,
            64,
            100,
            1500,
            2200,
            2223,
            2300,
            2400,
            2500,
            2510,
            2560,
            2600,
            3000,
            5000,
            10_000,
            20_000,
            40_000,
            60_000,
            n - 1000,
            n - 33,
            n - 1
        ];
        for (uint256 k = 0; k < offs.length; k++) {
            bytes memory p = proof;
            p[offs[k]] = bytes1(uint8(p[offs[k]]) ^ 0x01);
            expectFail(p, publics, extra);
        }
        // truncated and extended
        bytes memory t = new bytes(n - 1);
        for (uint256 i = 0; i < n - 1; i++) {
            t[i] = proof[i];
        }
        expectFail(t, publics, extra);
        expectFail(bytes.concat(proof, hex"00"), publics, extra);
    }

    /// The Merkle sibling stream must be used up exactly: no sibling missing, none extra.
    function test_rejectsWrongSiblingCount() public {
        uint256 n = proof.length;
        assertEq((n - verifier.HEAD_LENGTH()) % 32, 0);
        assertLe(n, verifier.MAX_PROOF_LENGTH());
        bytes memory shorter = new bytes(n - 32);
        for (uint256 i = 0; i < n - 32; i++) {
            shorter[i] = proof[i];
        }
        expectFail(shorter, publics, extra);
        expectFail(bytes.concat(proof, new bytes(32)), publics, extra);
        expectFail(bytes.concat(proof, bytes32(keccak256("sibling"))), publics, extra);
        // only the head, no siblings
        bytes memory head = new bytes(verifier.HEAD_LENGTH());
        for (uint256 i = 0; i < head.length; i++) {
            head[i] = proof[i];
        }
        expectFail(head, publics, extra);
    }

    /// Random single-bit flips anywhere in the proof.
    function testFuzz_rejectsBitFlip(uint256 pos, uint8 bit) public {
        pos = bound(pos, 0, proof.length - 1);
        bytes memory p = proof;
        p[pos] = bytes1(uint8(p[pos]) ^ uint8(1 << (bit % 8)));
        expectFail(p, publics, extra);
    }
}
