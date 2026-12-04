import type { Address } from "viem";

/**
 * Associated data bound into every sealed message: sender and recipient. A ciphertext lifted from one
 * conversation will not open under another pair of addresses.
 */
export const mailAad = (from: Address | string, to: Address | string) =>
  new TextEncoder().encode(`QuantumMailbox/v1|${from.toLowerCase()}|${to.toLowerCase()}`);

export const MAX_MESSAGE_BYTES = 8192 - 12 - 16; // contract MAX_PAYLOAD minus AES-GCM iv and tag
