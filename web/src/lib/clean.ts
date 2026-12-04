/**
 * Keeps crude token names off our pages. Launchpad tokens are permissionless, so the lists we show (leaderboards,
 * marquee, pickers) skip names that match these stems. Totals computed by the indexer are not affected.
 */
const CRUDE = [
  "anal", "anus", "arse", "asshole", "bitch", "blowjob", "boob", "bollock", "cock", "cum", "cunt", "dick", "dildo",
  "ejacul", "fag", "fuck", "horny", "jizz", "milf", "nazi", "nigg", "nude", "orgasm", "penis", "porn", "precum",
  "pussy", "rape", "retard", "scrot", "semen", "sex", "shit", "slut", "sperm", "testic", "tits", "twat", "vagina",
  "wank", "whore",
];
const RE = new RegExp(`^(${CRUDE.join("|")})`, "i");
const SAFE = /^(scum|cumulat|circum|document|cucumber|analy|canal|sextant|essex|sussex|shitake|cockpit|cocktail|cockroach|cumbia|analog|dickens|sexton)/i;

/** True when a token's symbol or name reads as crude. */
export function isCrude(t: { symbol?: string; name?: string }): boolean {
  // the fields come from the index file, built from another party's API: never assume they are strings
  return [t.symbol, t.name].map((v) => (typeof v === "string" ? v : "")).some((s) => {
    const words = s.split(/[^a-z0-9]+/i).filter(Boolean);
    return words.some((w) => RE.test(w) && !SAFE.test(w));
  });
}

export const clean = <T extends { symbol?: string; name?: string }>(list: T[]): T[] => list.filter((t) => !isCrude(t));
