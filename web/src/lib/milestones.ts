/**
 * Public post-quantum milestones for the Q-Day Clock. Every entry was checked against the linked source on
 * 2026-12-03; the claim states only what that source says. Add an entry only with a source you have read, and
 * leave out anything you cannot date exactly.
 */
export interface Milestone {
  /** YYYY-MM-DD, or YYYY-MM when the source gives no day. */
  date: string;
  title: string;
  claim: string;
  source: string;
  sourceName: string;
  kind: "research" | "standard" | "policy" | "bitcoin" | "ethereum" | "hardware";
}

export const MILESTONES_CHECKED = "2026-12-03";

export const MILESTONES: Milestone[] = [
  {
    date: "1994-11",
    title: "Shor's algorithm",
    claim:
      "Peter Shor presents polynomial-time quantum algorithms for factoring and discrete logarithms at FOCS 1994 (Santa Fe, Nov. 20–22). Discrete logarithms are what secp256k1 security rests on.",
    source: "https://arxiv.org/abs/quant-ph/9508027",
    sourceName: "arXiv (expanded version, 1995)",
    kind: "research",
  },
  {
    date: "2016-12-20",
    title: "NIST opens its post-quantum competition",
    claim: "NIST issues a call for quantum-resistant public-key algorithms, with proposals due by Nov. 30, 2017.",
    source: "https://www.nist.gov/news-events/news/2016/12/nist-asks-public-help-future-proof-electronic-information",
    sourceName: "NIST",
    kind: "standard",
  },
  {
    date: "2022-07-05",
    title: "NIST picks the first four algorithms",
    claim: "CRYSTALS-Kyber for encryption; CRYSTALS-Dilithium, FALCON and SPHINCS+ for digital signatures.",
    source: "https://www.nist.gov/news-events/news/2022/07/nist-announces-first-four-quantum-resistant-cryptographic-algorithms",
    sourceName: "NIST",
    kind: "standard",
  },
  {
    date: "2024-03-09",
    title: "Ethereum's quantum-emergency plan",
    claim:
      "Vitalik Buterin outlines a hard fork to save most users' funds after a sudden quantum attack: roll back to before large-scale theft, disable plain EOA transactions, and let users move to quantum-resistant validation by proving knowledge of a private preimage.",
    source: "https://ethresear.ch/t/how-to-hard-fork-to-save-most-users-funds-in-a-quantum-emergency/18901",
    sourceName: "ethresear.ch",
    kind: "ethereum",
  },
  {
    date: "2024-08-13",
    title: "FIPS 203, 204 and 205 published",
    claim:
      "NIST finalizes its first three post-quantum standards: ML-KEM (FIPS 203), ML-DSA (FIPS 204) and SLH-DSA (FIPS 205). This site's sealed messages use ML-KEM-768.",
    source: "https://www.nist.gov/news-events/news/2024/08/nist-releases-first-3-finalized-post-quantum-encryption-standards",
    sourceName: "NIST",
    kind: "standard",
  },
  {
    date: "2024-11-12",
    title: "NIST proposes 2030 and 2035 deadlines",
    claim:
      "The draft of NIST IR 8547 marks RSA, ECDSA and EdDSA as deprecated after 2030 and disallowed after 2035. (Superseded by the final version in October 2026.)",
    source: "https://csrc.nist.gov/pubs/ir/8547/ipd",
    sourceName: "NIST CSRC",
    kind: "standard",
  },
  {
    date: "2024-12-09",
    title: "Google Willow",
    claim:
      "Google announces Willow, a 105-qubit chip it calls the first system below the error-correction threshold: logical errors roughly halved as the encoded array grew from 3×3 to 5×5 to 7×7.",
    source: "https://blog.google/technology/research/google-willow-quantum-chip/",
    sourceName: "Google",
    kind: "hardware",
  },
  {
    date: "2024-12-18",
    title: "Bitcoin's quantum proposal gets a number: BIP-360",
    claim: "The proposal for a quantum-resistant Bitcoin output type, then called P2QRH, is assigned BIP 360.",
    source: "https://github.com/bitcoin/bips/blob/master/bip-0360.mediawiki",
    sourceName: "bitcoin/bips",
    kind: "bitcoin",
  },
  {
    date: "2025-03-11",
    title: "NIST adds HQC",
    claim: "NIST selects HQC, a code-based algorithm, as a backup to ML-KEM, expecting a final standard in 2027.",
    source: "https://www.nist.gov/news-events/news/2025/03/nist-selects-hqc-fifth-algorithm-post-quantum-encryption",
    sourceName: "NIST",
    kind: "standard",
  },
  {
    date: "2025-05-21",
    title: "RSA-2048 with under a million qubits",
    claim: "Craig Gidney estimates that 2048-bit RSA could be factored in under a week by a quantum computer with fewer than a million noisy qubits.",
    source: "https://arxiv.org/abs/2505.15917",
    sourceName: "arXiv",
    kind: "research",
  },
  {
    date: "2026-01",
    title: "Ethereum Foundation forms a Post-Quantum team",
    claim:
      "Per ethereum.org, an Ethereum Foundation Post-Quantum Security team formed in January 2026. The roadmap targets 2029 for full post-quantum protection and lists EIP-8141 (account-level signature agility) as under consideration. These are planning milestones, not commitments.",
    source: "https://ethereum.org/roadmap/future-proofing/quantum-resistance/",
    sourceName: "ethereum.org",
    kind: "ethereum",
  },
  {
    date: "2026-02-11",
    title: "BIP-360 (P2MR) merged as a Draft",
    claim:
      "The bitcoin/bips repository merges BIP 360, now named Pay-to-Merkle-Root (P2MR), with status Draft. Merged means published for review, not activated.",
    source: "https://github.com/bitcoin/bips/pull/1670",
    sourceName: "bitcoin/bips",
    kind: "bitcoin",
  },
  {
    date: "2026-05-14",
    title: "More signature schemes reach round 3",
    claim: "NIST advances 9 candidates to the third round of its additional post-quantum signature process.",
    source: "https://csrc.nist.gov/projects/pqc-dig-sig",
    sourceName: "NIST CSRC",
    kind: "standard",
  },
  {
    date: "2026-06-22",
    title: "US Executive Order 14412",
    claim:
      "Federal high-value and high-impact systems must use post-quantum key establishment by Dec. 31, 2030 and post-quantum signatures by Dec. 31, 2031.",
    source: "https://www.whitehouse.gov/presidential-actions/2026/06/securing-the-nation-against-advanced-cryptographic-attacks/",
    sourceName: "The White House",
    kind: "policy",
  },
  {
    date: "2026-10-27",
    title: "NIST IR 8547 final: ECDSA's end date",
    claim:
      "NIST's final transition plan: quantum-vulnerable public-key cryptography, ECDSA included, is deprecated after 2030 and disallowed under NIST standards after 2035.",
    source: "https://csrc.nist.gov/pubs/ir/8547/final",
    sourceName: "NIST CSRC",
    kind: "standard",
  },
];

/** Dated deadlines for the countdowns. "After 2030" is read as from Jan 1, 2031 (UTC). */
export const DEADLINES = [
  {
    label: "NIST deprecates ECDSA",
    detail: "IR 8547: deprecated after 2030",
    at: Date.UTC(2031, 0, 1),
    source: "https://csrc.nist.gov/pubs/ir/8547/final",
  },
  {
    label: "NIST disallows ECDSA",
    detail: "IR 8547: disallowed after 2035",
    at: Date.UTC(2036, 0, 1),
    source: "https://csrc.nist.gov/pubs/ir/8547/final",
  },
];
