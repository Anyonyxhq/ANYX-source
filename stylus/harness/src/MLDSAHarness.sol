// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice The Stylus ML-DSA verifier (stylus/mldsa-verifier). One deployment per parameter set.
interface IMLDSAVerifier {
    /// FIPS 204 ML-DSA.Verify(pk, msg, sig, ctx). Malformed input returns false; it does not revert.
    function verify(bytes calldata pk, bytes calldata msg_, bytes calldata ctx, bytes calldata sig)
        external
        view
        returns (bool);
}

/// @notice Measures what one verification costs a Solidity caller (ABI encoding, STATICCALL, Stylus execution).
contract MLDSAHarness {
    event Measured(bool ok, uint256 gasUsed);

    IMLDSAVerifier public immutable verifier;

    constructor(IMLDSAVerifier v) {
        verifier = v;
    }

    function measure(bytes calldata pk, bytes calldata m, bytes calldata ctx, bytes calldata sig)
        external
        returns (bool ok, uint256 used)
    {
        uint256 g = gasleft();
        (bool s, bytes memory r) = address(verifier).staticcall(abi.encodeCall(IMLDSAVerifier.verify, (pk, m, ctx, sig)));
        ok = s && r.length == 32 && abi.decode(r, (bool));
        used = g - gasleft();
        emit Measured(ok, used);
    }
}

/// @notice Integration sketch for a v2 Quantum Account (stateless ML-DSA). Only the signature check is shown.
///         validateUserOp would call `_mldsaValid(userOpHash, userOp.signature)` and map false to
///         SIG_VALIDATION_FAILED. It needs no leaf bookkeeping, no used-leaf SSTORE and no tree rotation.
///         Two ways to hold the 1312-byte public key are measured:
///           A: the key is in an SSTORE2 data contract (EXTCODECOPY), and the signature is just the 2420-byte sig;
///           B: only keccak256(pk) is stored, and the signature carries pk ‖ sig (3732 bytes).
contract MLDSAAccountSketch {
    bytes public constant CTX = "QWOTS/account/v2"; // FIPS 204 context string: domain separation
    IMLDSAVerifier public immutable verifier;
    uint256 public immutable pkLen;
    address public immutable pkPointer; // SSTORE2: runtime code = 0x00 ‖ pk
    bytes32 public immutable pkHash; // a real account (proxy clone) keeps this in storage; see report

    event Validated(bool ok, uint256 gasUsed);

    constructor(IMLDSAVerifier v, bytes memory pk) {
        verifier = v;
        pkLen = pk.length;
        pkHash = keccak256(pk);
        // init code: copy (0x00 ‖ pk) into memory and return it as runtime code
        bytes memory init = abi.encodePacked(hex"61", uint16(pk.length + 1), hex"80600c6000396000f3", hex"00", pk);
        address p;
        assembly ("memory-safe") {
            p := create(0, add(init, 32), mload(init))
        }
        require(p != address(0), "pointer");
        pkPointer = p;
    }

    function validateA(bytes32 userOpHash, bytes calldata sig) external returns (bool ok) {
        uint256 g = gasleft();
        bytes memory pk = new bytes(pkLen);
        address p = pkPointer;
        assembly ("memory-safe") {
            extcodecopy(p, add(pk, 32), 1, mload(pk))
        }
        ok = _verify(pk, userOpHash, sig);
        emit Validated(ok, g - gasleft());
    }

    function validateB(bytes32 userOpHash, bytes calldata pkSig) external returns (bool ok) {
        uint256 g = gasleft();
        if (pkSig.length > pkLen && keccak256(pkSig[:pkLen]) == pkHash) {
            ok = _verify(pkSig[:pkLen], userOpHash, pkSig[pkLen:]);
        }
        emit Validated(ok, g - gasleft());
    }

    function _verify(bytes memory pk, bytes32 h, bytes calldata sig) internal view returns (bool) {
        (bool s, bytes memory r) =
            address(verifier).staticcall(abi.encodeCall(IMLDSAVerifier.verify, (pk, abi.encodePacked(h), CTX, sig)));
        return s && r.length == 32 && abi.decode(r, (bool));
    }
}
