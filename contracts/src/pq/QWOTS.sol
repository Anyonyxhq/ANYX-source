// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title QWOTS — hash-based post-quantum signatures (WOTS+ one-time keys under an XMSS-style Merkle tree)
/// @notice Spec "QWOTS-K256 v1". Every primitive is keccak256 with a public seed and a 32-byte tweak, so every
///         hash call in the scheme is domain-separated by (type, position). Security rests only on keccak256:
///         Grover's algorithm leaves ~128-bit security for 256-bit outputs; Shor's algorithm does not apply.
///
///   Parameters: n = 32 bytes, w = 16, len1 = 64 message digits, len2 = 3 checksum digits, len = 67 chains.
///
///   tweak(type, a, b, c) = type << 248 | a << 32 | b << 16 | c         (a: uint32, b,c: uint16)
///   F(x)    = keccak256(pubSeed ‖ tweak(0, leaf, chain, step) ‖ x)                    (chain step)
///   L(pk)   = keccak256(pubSeed ‖ tweak(1, leaf, 0, 0) ‖ pk_0 ‖ … ‖ pk_66)            (leaf compression)
///   H(l,r)  = keccak256(pubSeed ‖ tweak(2, parentIndex, level, 0) ‖ l ‖ r)          (Merkle node, level ≥ 1)
///   D(m)    = keccak256(pubSeed ‖ tweak(3, leaf, 0, 0) ‖ m)                           (message digest)
///
///   Digits: the 64 nibbles of D(m), most significant first, then the checksum Σ(15 − d_i) (≤ 960)
///   as three nibbles, most significant first. sig_i = F^{d_i}(sk_i); pk_i = F^{15 − d_i}(sig_i).
///
///   Each leaf (one-time key) must sign exactly ONE message. Callers MUST track used leaves on-chain.
library QWOTS {
    uint256 internal constant LEN = 67;
    uint256 internal constant SIG_BYTES = 67 * 32; // 2144
    uint256 internal constant MAX_HEIGHT = 20;

    error BadSignatureLength();
    error BadTreeHeight();
    error LeafOutOfRange();

    /// @notice Returns true when `sig` (67 packed 32-byte chain values) and `path` (packed 32-byte Merkle siblings,
    ///         leaf level first) prove that the one-time key
    ///         at `leafIndex` of the tree (`pubSeed`, `root`) signed `message`.
    function verify(
        bytes32 pubSeed,
        bytes32 root,
        bytes32 message,
        uint256 leafIndex,
        bytes calldata sig,
        bytes calldata path
    ) internal pure returns (bool) {
        return computeRoot(pubSeed, computeLeaf(pubSeed, message, leafIndex, sig), leafIndex, path) == root;
    }

    /// @notice Same as `verify`, with `body = sig ‖ path` packed together (what Quantum Accounts receive).
    function verifyPacked(bytes32 pubSeed, bytes32 root, bytes32 message, uint256 leafIndex, bytes calldata body)
        internal
        pure
        returns (bool)
    {
        if (body.length <= SIG_BYTES) return false;
        bytes32 leaf = computeLeaf(pubSeed, message, leafIndex, body[:SIG_BYTES]);
        return computeRoot(pubSeed, leaf, leafIndex, body[SIG_BYTES:]) == root;
    }

    function digest(bytes32 pubSeed, uint256 leafIndex, bytes32 message) internal pure returns (bytes32 d) {
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, pubSeed)
            mstore(add(p, 32), or(shl(248, 3), shl(32, leafIndex)))
            mstore(add(p, 64), message)
            d := keccak256(p, 96)
        }
    }

    /// @notice Recomputes the leaf (compressed WOTS public key) implied by a signature.
    function computeLeaf(bytes32 pubSeed, bytes32 message, uint256 leafIndex, bytes calldata sig)
        internal
        pure
        returns (bytes32 leaf)
    {
        if (sig.length != SIG_BYTES) revert BadSignatureLength();
        if (leafIndex > type(uint32).max) revert LeafOutOfRange();
        bytes32 d = digest(pubSeed, leafIndex, message);
        assembly ("memory-safe") {
            // buf: pubSeed ‖ tweak(1, leaf) ‖ pk_0..pk_66   (64 + 67*32 = 2208 bytes)
            // f  : pubSeed ‖ tweak ‖ x                       (96 bytes scratch for F)
            let buf := mload(0x40)
            let f := add(buf, 2208)
            mstore(buf, pubSeed)
            mstore(add(buf, 32), or(shl(248, 1), shl(32, leafIndex)))
            mstore(f, pubSeed)
            let leafTweak := shl(32, leafIndex)
            let csum := 0
            for { let i := 0 } lt(i, 67) { i := add(i, 1) } {
                let m
                switch lt(i, 64)
                case 1 {
                    m := and(shr(sub(252, mul(i, 4)), d), 15)
                    csum := add(csum, sub(15, m))
                }
                default { m := and(shr(mul(sub(66, i), 4), csum), 15) }

                let x := calldataload(add(sig.offset, mul(i, 32)))
                let tw := or(leafTweak, shl(16, i))
                for { let j := m } lt(j, 15) { j := add(j, 1) } {
                    mstore(add(f, 32), or(tw, j))
                    mstore(add(f, 64), x)
                    x := keccak256(f, 96)
                }
                mstore(add(buf, add(64, mul(i, 32))), x)
            }
            leaf := keccak256(buf, 2208)
        }
    }

    /// @notice Climbs the Merkle path from `leaf` to the root. The path length is the tree height.
    function computeRoot(bytes32 pubSeed, bytes32 leaf, uint256 leafIndex, bytes calldata path)
        internal
        pure
        returns (bytes32 node)
    {
        if (path.length % 32 != 0) revert BadTreeHeight();
        uint256 h = path.length / 32;
        if (h == 0 || h > MAX_HEIGHT) revert BadTreeHeight();
        if (leafIndex >> h != 0) revert LeafOutOfRange();
        node = leaf;
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, pubSeed)
            let idx := leafIndex
            for { let level := 1 } iszero(gt(level, h)) { level := add(level, 1) } {
                let sibling := calldataload(add(path.offset, mul(sub(level, 1), 32)))
                let parent := shr(1, idx)
                mstore(add(p, 32), or(shl(248, 2), or(shl(32, parent), shl(16, level))))
                switch and(idx, 1)
                case 0 {
                    mstore(add(p, 64), node)
                    mstore(add(p, 96), sibling)
                }
                default {
                    mstore(add(p, 64), sibling)
                    mstore(add(p, 96), node)
                }
                node := keccak256(p, 128)
                idx := parent
            }
        }
    }
}
