// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title QuantumCanary — an on-chain, unforgeable Q-Day alarm
/// @notice The canary is an Ethereum-style address whose secp256k1 public key is a "nothing-up-my-sleeve" point:
///         its x-coordinate is SHA-256 of a public tag (plus a counter), so NOBODY knows its private key.
///         This contract derives that point itself, on-chain, at deployment, so no one can have planted an address
///         they control.
///
///         HYPE sent to the canary can only ever leave it if someone solves the elliptic-curve discrete log for that
///         point: a cryptographically relevant quantum computer (Shor) or a classical break of secp256k1.
///         A native-balance decrease is therefore public, verifiable proof that ECDSA is broken. When that happens
///         anyone may call `trigger()`, and every contract that reads `isQDay()` switches to quantum-only mode.
///
///         The same tag gives the same address on every EVM chain (the derivation ignores chainid).
contract QuantumCanary {
    string public constant TAG = "QUANTUM-CANARY/secp256k1/v1";
    uint256 internal constant P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;

    address public immutable canary;
    uint256 public immutable pubX;
    uint256 public immutable pubY;
    uint32 public immutable counter;

    /// @notice Highest native balance ever observed at the canary. It only ever goes up.
    uint256 public floor;
    bool public triggered;
    uint64 public triggeredAt;
    address public reporter;

    event Funded(address indexed from, uint256 amount, uint256 newFloor);
    event Poked(uint256 newFloor);
    event QDay(uint256 balance, uint256 floor, address indexed reporter);

    error NotBroken();
    error ForwardFailed();

    constructor() {
        (canary, pubX, pubY, counter) = derive(TAG);
    }

    /// @notice Derives the NUMS point for `tag`: x = SHA256(tag ‖ uint32 counter) for the first counter where x is
    ///         a valid x-coordinate; y is the even square root. Address = last 20 bytes of keccak256(x ‖ y).
    function derive(string memory tag) public view returns (address addr, uint256 x, uint256 y, uint32 ctr) {
        for (ctr = 0; ctr < 256; ctr++) {
            x = uint256(sha256(abi.encodePacked(tag, ctr)));
            if (x >= P) continue;
            uint256 rhs = addmod(mulmod(mulmod(x, x, P), x, P), 7, P);
            y = _modexp(rhs, (P + 1) / 4, P);
            if (mulmod(y, y, P) != rhs) continue;
            if (y & 1 == 1) y = P - y;
            addr = address(uint160(uint256(keccak256(abi.encodePacked(x, y)))));
            return (addr, x, y, ctr);
        }
        revert("no point");
    }

    /// @notice Grows the bounty: forwards HYPE to the canary and raises the floor.
    function fund() external payable {
        (bool ok,) = canary.call{value: msg.value}("");
        if (!ok) revert ForwardFailed();
        _poke();
        emit Funded(msg.sender, msg.value, floor);
    }

    /// @notice Records the current balance as the floor if it is higher (e.g. after a direct transfer).
    function poke() external {
        _poke();
        emit Poked(floor);
    }

    /// @notice Anyone can call this once the canary's balance has dropped, or once code has appeared at the
    ///         canary address (an EIP-7702 delegation, which only its private key can sign): either is proof the
    ///         key was broken.
    function trigger() external {
        uint256 bal = canary.balance;
        if (triggered || (bal >= floor && canary.code.length == 0)) revert NotBroken();
        triggered = true;
        triggeredAt = uint64(block.timestamp);
        reporter = msg.sender;
        emit QDay(bal, floor, msg.sender);
    }

    /// @notice True if Q-Day has been triggered, or if the evidence is already on-chain and nobody has called
    ///         `trigger()` yet. Dependents read this, so they react in the same block as the theft.
    ///         Evidence is a balance below the floor, or any code at the canary address: nobody can deploy a
    ///         contract to it, so code there means someone signed an EIP-7702 authorization with its key.
    function isQDay() public view returns (bool) {
        return triggered || canary.balance < floor || canary.code.length > 0;
    }

    function bounty() external view returns (uint256) {
        return canary.balance;
    }

    function _poke() internal {
        uint256 bal = canary.balance;
        if (bal > floor) floor = bal;
    }

    function _modexp(uint256 b, uint256 e, uint256 m) internal view returns (uint256 r) {
        (bool ok, bytes memory out) = address(0x05).staticcall(abi.encodePacked(uint256(32), uint256(32), uint256(32), b, e, m));
        require(ok && out.length == 32, "modexp");
        r = abi.decode(out, (uint256));
    }
}
