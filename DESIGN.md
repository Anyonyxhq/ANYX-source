# ANYONYX design system: "Interference"

The site for ANYONYX / $ANYX at <https://anyonyx.com>. One idea runs through everything: **waves interfering**, the
picture of superposition that quantum computing rests on, drawn as **dot-matrix pixels**. Anything private is shown as a
**blue redaction bar**. Every claim on the landing page comes with something that runs: a real one-time signature in the
hero, the live exposure table, the attack demo. Values live in `web/src/styles.css` (`:root`, then the "Interference layer"
at the end) and `web/src/landing/landing.css`; pages use the variable names, never raw values.

## Colour

| Token | Value | Role |
| --- | --- | --- |
| `--paper` | `#050506` | Page: black, with a faint 24px dot grid that fades down the page. |
| `--paper-2` / `--paper-3` | `#111115` / `#0B0B0E` | Inputs, panels, the device mockup. |
| `--ink` | `#F1F1EE` | Text and the disc of the mark. |
| `--ink-2` / `--ink-3` | `#B4B4BB` / `#7E7E88` | Body copy / labels (5:1 on paper). |
| `--rule` / `--rule-soft` | `#222228` / `#16161B` | Hairlines. Sections and grids are drawn with rules. |
| `--accent` | `#3D49FF` | Electric blue: primary buttons, redaction bars, the mark's bar, the field, the token panel. White text on it is 5.8:1. |
| `--accent-ink` | `#858EFF` | Blue for text on black: the second line of every headline, links, numbers. |
| `--signal` | `#FF4D3D` | Only "exposed", danger and the attack that succeeds. |
| `--ok` | `#6FE0A0` | Live dots, "untouched", "safe". |

No gradients on text, no purple-to-blue washes, no glass. The Q-Day theme (`data-theme="qday"`) turns every emphasis red.

## Type

- **Bitcount Grid Double** (dot matrix, self-hosted from `@fontsource-variable`, all axes including `ELSH` / `ELXP`) for display lines and big
  numbers, uppercase. Hero `clamp(2.35rem, 5.5vw, 6rem)`, section heads `clamp(1.9rem, 4.3vw, 4rem)`, the token panel's
  `$ANYX` up to 12rem. Headlines are two-tone: the first sentence in ink, the second in `--accent-ink`.
- Words rise in and their dots grow (weight 100 to 500) as they enter. Hovering a row or card squares the dots
  (`ELSH` 0 to 50).
- **Geist** for text (16px / 1.6, lead paragraphs about 1.1rem), **Geist Mono** for labels (uppercase, +0.1em), hashes,
  addresses and table numbers.

## The mark

**The sealed state** (`web/src/components/Mark.tsx`): a solid disc, a qubit or a stone of onyx, whose middle band is
cut away and covered by a blue bar that runs past both edges. It reads as θ, the angle that describes a qubit's state,
with the readout redacted. Files: `web/public/favicon.svg`, `design/brand/anyonyx/` (mark for dark and light backgrounds,
the token logo as SVG and 512 / 1024 px PNG for the Montra launch: the mark inside concentric dot-matrix rings),
`web/public/og.png` (link preview, taken from the live hero). Wordmark: ANYONYX in Bitcount, +0.04em. On hover the bar
draws in.

## The field

`web/src/landing/Interference.tsx`: two (or three, with the pointer) wave sources drawn on a plain 2D canvas, no WebGL.
Each source draws thin crests; where crests cross they add up to white. The canvas is low resolution with an 8×8 ordered
dither and three tones (black, blue, ivory); a CSS mask turns every pixel into a round dot to match the type. It
renders only while on screen at about 30 frames a second, and draws one still frame under reduced motion. Used behind
the hero demo (the rings radiate from it; on portrait screens the field moves below the copy), inside the app preview
and the token panel (tonal blue), and as the closing band.

## Layout and components

- Sharp corners everywhere (`--radius` 2px). Grids are hairline cells, not floating cards.
- Section heads: a blue index chip (01 to 11) and a mono label that decrypts itself on entry, then the two-tone headline,
  and a lede on the right when there is one.
- Hero: copy on the left (kicker, headline, lede, two buttons, the `$ANYX` launch box), the signature demo on the right.
  A live bar follows (Elysium block read every 2.5s, canary, exposure, keys, fee), then the exposure marquee.
- Demos: the signature demo shows the 67 real QWOTS digits for whatever is typed (`@sdk/qwots.js`, demo seed); the
  attack demo is labelled as an illustration.
- Buttons: primary is solid blue with white text and turns white on hover; secondary is a hairline box. Focus: 2px
  `--accent-ink` outline.
- Tables: mono numbers, striped red bars for exposure. The comparison table's Quantum Account column is solid blue.
- Red is only for exposure and danger; green only for "untouched" and "safe".

## Motion

Headlines rise word by word while their dots grow; labels decrypt; blocks fade up (`[data-reveal]`); counters count;
bars fill cell by cell; redaction bars sweep over private values; the hero's second line is redacted once and lifted;
the app preview plays its tabs; the step list follows the scroll. Never set `className` from React on an element that
has `data-reveal` (it would wipe the observer's `is-in`); use a `data-*` attribute for state instead. Everything has a
reduced-motion fallback that keeps the content and drops the movement.

## Voice

Plain, exact, calm. Claims stay honest: the account is not a mixer; balances and transfers are public until the
post-quantum shielded pool ships, and the site says so. Demos say what is real (the signature digits) and what is an
illustration (the attack).
