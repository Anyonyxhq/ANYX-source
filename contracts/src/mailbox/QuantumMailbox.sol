// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {QuantumHub} from "../hub/QuantumHub.sol";

/// @title QuantumMailbox — post-quantum sealed messages (ML-KEM-768, FIPS 203)
/// @notice Accounts publish an ML-KEM-768 encapsulation key. A sender encapsulates to it client-side, encrypts the
///         payload with the shared secret (AES-256-GCM), and posts the KEM ciphertext and the sealed payload here
///         as an event. Only the holder of the decapsulation key can read it, today and after Q-Day ("harvest now,
///         decrypt later" does not work). Use it for OTC terms, sealed bids, notes and seed-backup shares.
///         Free for tier-1+ stakers. Otherwise a small HYPE fee goes to the FeeCollector.
contract QuantumMailbox {
    uint256 public constant MLKEM768_PK_BYTES = 1184;
    uint256 public constant MLKEM768_CT_BYTES = 1088;
    uint256 public constant MAX_PAYLOAD = 8192;

    QuantumHub public immutable hub;
    mapping(address => bytes) public encapsulationKey;
    uint256 public messageCount;

    event KeyPublished(address indexed owner, bytes encapsulationKey);
    event Sealed(uint256 indexed id, address indexed to, address indexed from, bytes kemCiphertext, bytes payload);

    error BadKey();
    error BadCiphertext();
    error PayloadTooLarge();
    error FeeTooLow(uint256 need);
    error NoRecipientKey();
    error SendFailed();

    constructor(QuantumHub hub_) {
        hub = hub_;
    }

    function publishKey(bytes calldata ek) external {
        if (ek.length != MLKEM768_PK_BYTES) revert BadKey();
        encapsulationKey[msg.sender] = ek;
        emit KeyPublished(msg.sender, ek);
    }

    function send(address to, bytes calldata kemCiphertext, bytes calldata payload) external payable returns (uint256 id) {
        if (encapsulationKey[to].length == 0) revert NoRecipientKey();
        if (kemCiphertext.length != MLKEM768_CT_BYTES) revert BadCiphertext();
        if (payload.length > MAX_PAYLOAD) revert PayloadTooLarge();
        uint256 fee = hub.mailFeeFor(msg.sender);
        if (msg.value < fee) revert FeeTooLow(fee);
        if (msg.value > 0) {
            address fc = hub.feeCollector();
            (bool ok,) = payable(fc == address(0) ? to : fc).call{value: msg.value}("");
            if (!ok) revert SendFailed();
        }
        id = ++messageCount;
        emit Sealed(id, to, msg.sender, kemCiphertext, payload);
    }
}
