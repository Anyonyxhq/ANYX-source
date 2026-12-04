// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Read-only import of the production library (not modified): measures today's QWOTS verify on the same node.
import {QWOTS} from "@qwots/QWOTS.sol"; // remapped to ../../contracts/src/pq/ (foundry.toml)

contract QWOTSHarness {
    event Measured(bool ok, uint256 gasUsed);

    function measure(bytes32 pubSeed, bytes32 root, bytes32 message, uint256 leaf, bytes calldata body)
        external
        returns (bool ok, uint256 used)
    {
        uint256 g = gasleft();
        ok = QWOTS.verifyPacked(pubSeed, root, message, leaf, body);
        used = g - gasleft();
        emit Measured(ok, used);
    }
}
