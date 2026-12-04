// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Montra factory launch ABI (selector 0x579ba2d5, verified on-chain).
struct Socials {
    string telegram;
    string twitter;
    string discord;
    string website;
    string extra;
}

struct Profile {
    string logo;
    string description;
    Socials socials;
}

struct LaunchPermit {
    uint256 deadline;
    uint8 v;
    bytes32 r;
    bytes32 s;
}

struct LaunchParams {
    string name;
    string symbol;
    string metadataURI;
    Profile profile;
    uint256 configId;
    uint256 supply;
    bytes32 salt;
    address[] feeRecipients;
    uint16[] feeShares;
    uint256 firstBuyAmount;
    uint256 firstBuyMinOut;
    LaunchPermit permit;
}

interface IMontraFactory {
    function launch(LaunchParams calldata p) external payable returns (address token, bytes32 poolId);
    function predictTokenAddress(address sender, bytes32 salt, uint256 configId) external view returns (address);
}
