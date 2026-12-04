/**
 * Every brand string in the app lives here. Brand: ANYONYX / $ANYX (anyonyx.com, rebranded 2026-12-04 from QUBITVEIL). Rename in this one file.
 */
export const BRAND = {
  /** Product name, used in the header, titles and copy. */
  name: "ANYONYX",
  /** Short name for tight spots (header on small screens). */
  shortName: "ANYONYX",
  /** Utility token ticker without the dollar sign. */
  ticker: "ANYX",
  /** Ticker as written in copy. */
  tickerTag: "$ANYX",
  /** What the smart account is called in copy. */
  accountName: "Quantum Account",
  /** The tier-2 badge. */
  badge: "Q-Secured",
  /** One-line positioning used in the hero and the page title. */
  tagline: "Quantum-safe, private by design.",
  launchpad: { name: "Montra", url: "https://montramarkets.xyz" },
  links: {
    docs: "",
    x: "https://x.com/anyonyxhq",
    source: "https://github.com/Anyonyxhq/ANYX-source",
    telegram: "",
  },
} as const;
