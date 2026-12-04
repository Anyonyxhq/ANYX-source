// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IEntryPoint} from "../interfaces/IERC4337.sol";
import {QuantumHub} from "../hub/QuantumHub.sol";
import {QuantumAccount} from "./QuantumAccount.sol";

/// @title QuantumAccountFactory — deterministic, non-upgradeable Quantum Accounts (EIP-1167 clones)
/// @notice An account's address depends only on its first key tree (root, pubSeed) and a salt, so a user can
///         find their account from the seed phrase alone. Also serves as the registry of genuine accounts
///         (`isAccount`), which the hub, the paymaster and Q-Day guardian rules rely on.
contract QuantumAccountFactory {
    QuantumAccount public immutable implementation;
    mapping(address => bool) public isAccount;

    event AccountCreated(address indexed account, bytes32 indexed root, bytes32 pubSeed, uint256 salt);

    constructor(IEntryPoint entryPoint, QuantumHub hub) {
        implementation = new QuantumAccount(entryPoint, hub, address(this));
    }

    function createAccount(bytes32 root, bytes32 pubSeed, uint256 salt) external returns (QuantumAccount acc) {
        bytes32 s = _salt(root, pubSeed, salt);
        address predicted = Clones.predictDeterministicAddress(address(implementation), s);
        if (predicted.code.length > 0) return QuantumAccount(payable(predicted));
        acc = QuantumAccount(payable(Clones.cloneDeterministic(address(implementation), s)));
        acc.initialize(root, pubSeed);
        isAccount[address(acc)] = true;
        emit AccountCreated(address(acc), root, pubSeed, salt);
    }

    function getAddress(bytes32 root, bytes32 pubSeed, uint256 salt) external view returns (address) {
        return Clones.predictDeterministicAddress(address(implementation), _salt(root, pubSeed, salt));
    }

    function _salt(bytes32 root, bytes32 pubSeed, uint256 salt) internal pure returns (bytes32) {
        return keccak256(abi.encode(root, pubSeed, salt));
    }
}
