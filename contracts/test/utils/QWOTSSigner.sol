// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Test-only QWOTS key generation and signing in Solidity (small trees). Mirrors sdk/src/qwots.ts.
///   skSeed and pubSeed are derived from a 32-byte master secret:
///     skSeed  = keccak256("QWOTS/sk"  ‖ master ‖ uint256 epoch)
///     pubSeed = keccak256("QWOTS/pub" ‖ master ‖ uint256 epoch)
///     sk(leaf, i) = keccak256(skSeed ‖ uint256(leaf << 8 | i))
library QWOTSSigner {
    struct Key {
        bytes32 skSeed;
        bytes32 pubSeed;
        uint256 height;
        bytes32[][] levels; // levels[0] = leaves, levels[h] = [root]
    }

    function derive(bytes32 master, uint256 epoch, uint256 height) internal pure returns (Key memory k) {
        k.skSeed = keccak256(abi.encodePacked("QWOTS/sk", master, epoch));
        k.pubSeed = keccak256(abi.encodePacked("QWOTS/pub", master, epoch));
        k.height = height;
        uint256 n = 1 << height;
        k.levels = new bytes32[][](height + 1);
        k.levels[0] = new bytes32[](n);
        for (uint256 l; l < n; l++) {
            k.levels[0][l] = leafOf(k, l);
        }
        for (uint256 lv = 1; lv <= height; lv++) {
            uint256 m = n >> lv;
            k.levels[lv] = new bytes32[](m);
            for (uint256 j; j < m; j++) {
                k.levels[lv][j] = node(k.pubSeed, lv, j, k.levels[lv - 1][2 * j], k.levels[lv - 1][2 * j + 1]);
            }
        }
    }

    function root(Key memory k) internal pure returns (bytes32) {
        return k.levels[k.height][0];
    }

    function tweak(uint256 t, uint256 a, uint256 b, uint256 c) internal pure returns (bytes32) {
        return bytes32((t << 248) | (a << 32) | (b << 16) | c);
    }

    function F(bytes32 pubSeed, uint256 leaf, uint256 chainIdx, uint256 step, bytes32 x) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(pubSeed, tweak(0, leaf, chainIdx, step), x));
    }

    function chain(bytes32 pubSeed, uint256 leaf, uint256 chainIdx, bytes32 x, uint256 start, uint256 steps)
        internal
        pure
        returns (bytes32)
    {
        for (uint256 j = start; j < start + steps; j++) {
            x = F(pubSeed, leaf, chainIdx, j, x);
        }
        return x;
    }

    function sk(Key memory k, uint256 leaf, uint256 i) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(k.skSeed, (leaf << 8) | i));
    }

    function leafOf(Key memory k, uint256 leaf) internal pure returns (bytes32) {
        bytes memory buf = abi.encodePacked(k.pubSeed, tweak(1, leaf, 0, 0));
        for (uint256 i; i < 67; i++) {
            buf = bytes.concat(buf, chain(k.pubSeed, leaf, i, sk(k, leaf, i), 0, 15));
        }
        return keccak256(buf);
    }

    function node(bytes32 pubSeed, uint256 level, uint256 index, bytes32 l, bytes32 r) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(pubSeed, tweak(2, index, level, 0), l, r));
    }

    function digits(bytes32 pubSeed, uint256 leaf, bytes32 message) internal pure returns (uint256[67] memory d) {
        uint256 m = uint256(keccak256(abi.encodePacked(pubSeed, tweak(3, leaf, 0, 0), message)));
        uint256 csum;
        for (uint256 i; i < 64; i++) {
            d[i] = (m >> (252 - 4 * i)) & 15;
            csum += 15 - d[i];
        }
        d[64] = (csum >> 8) & 15;
        d[65] = (csum >> 4) & 15;
        d[66] = csum & 15;
    }

    /// @return body packed: 67 chain values ‖ Merkle path (leaf level first)
    function sign(Key memory k, uint256 leaf, bytes32 message) internal pure returns (bytes memory body) {
        uint256[67] memory d = digits(k.pubSeed, leaf, message);
        for (uint256 i; i < 67; i++) {
            body = bytes.concat(body, chain(k.pubSeed, leaf, i, sk(k, leaf, i), 0, d[i]));
        }
        uint256 idx = leaf;
        for (uint256 lv; lv < k.height; lv++) {
            body = bytes.concat(body, k.levels[lv][idx ^ 1]);
            idx >>= 1;
        }
    }

    /// @notice Full Quantum Account signature (master key).
    function accountSig(Key memory k, uint256 leaf, bytes32 message) internal pure returns (bytes memory) {
        return bytes.concat(bytes1(0), bytes4(uint32(leaf)), sign(k, leaf, message));
    }

    /// @notice Full Quantum Account signature (session key).
    function sessionSig(Key memory k, uint256 leaf, bytes32 message) internal pure returns (bytes memory) {
        return bytes.concat(bytes1(uint8(1)), bytes4(uint32(leaf)), root(k), sign(k, leaf, message));
    }
}
