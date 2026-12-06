/**
 * The docs: one long page with a sticky table of contents. Sections are addressed as /docs/<id>, a real path that
 * search engines and shared links keep. Facts here follow the contracts; keep them in step with
 * docs/THREAT-MODEL.md and docs/TOKENOMICS.md.
 */
import { useEffect, useState, type ReactNode } from "react";
import { BRAND } from "../brand";
import { DEPLOYMENT } from "../config";
import { getLenis, reducedMotion } from "../motion/motion";
import { Addr, CopyButton } from "../components/ui";

const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const CANARY_ADDRESS = "0xAc7d3B73Af3841dA7E70f753dc8DF6E19779bb08";
/** Room above a section's heading for the floating header (matches .docs-sec scroll-margin-top). */
const HEAD_ROOM = 104;

interface Sec {
  id: string;
  title: string;
}
const GROUPS: { name: string; secs: Sec[] }[] = [
  {
    name: "Start",
    secs: [
      { id: "overview", title: `What ${BRAND.name} is` },
      { id: "open", title: "Open an account" },
      { id: "use", title: "Send, receive, swap, stake" },
    ],
  },
  {
    name: "How it works",
    secs: [
      { id: "keys", title: "One-time keys" },
      { id: "relayer", title: "Who sends your transaction" },
      { id: "browser", title: "Your phrase and this browser" },
    ],
  },
  {
    name: "Safety",
    secs: [
      { id: "guardians", title: "Guardians and recovery" },
      { id: "inheritance", title: "Inheritance" },
      { id: "bots", title: "Bot keys" },
      { id: "sealed", title: "Sealed messages and OTC" },
      { id: "canary", title: "Quantum Canary and Q-Day" },
      { id: "lifeboat", title: "Quantum Lifeboat" },
    ],
  },
  {
    name: BRAND.tickerTag,
    secs: [
      { id: "token", title: "Token and tiers" },
      { id: "fees", title: "Costs and where fees go" },
    ],
  },
  {
    name: "Reference",
    secs: [
      { id: "limits", title: "What it does not protect" },
      { id: "verify", title: "Verify this site" },
      { id: "admin", title: "Admin powers and limits" },
      { id: "contracts", title: "Contract addresses" },
    ],
  },
];
const ALL_SECS = GROUPS.flatMap((g) => g.secs);

function sectionFromHash(): string | undefined {
  const id = location.pathname.split("/")[2];
  return ALL_SECS.some((s) => s.id === id) ? id : undefined;
}

function scrollToSection(id: string, smooth: boolean) {
  const el = document.getElementById(`doc-${id}`);
  if (!el) return;
  // A number, not the element: Lenis would add the element's scroll margin on top of any offset.
  const y = Math.max(0, el.getBoundingClientRect().top + window.scrollY - HEAD_ROOM);
  const lenis = getLenis();
  if (lenis) {
    lenis.resize(); // the lazy page has just grown; Lenis would clamp to the old height
    lenis.scrollTo(y, { immediate: !smooth, force: true });
  } else window.scrollTo({ top: y, behavior: smooth && !reducedMotion() ? "smooth" : "auto" });
}

function D({ id, children }: { id: string; children: ReactNode }) {
  const title = ALL_SECS.find((s) => s.id === id)?.title;
  return (
    <section id={`doc-${id}`} className="docs-sec" aria-labelledby={`doc-${id}-h`}>
      <h2 id={`doc-${id}-h`} tabIndex={-1}>
        {title}
      </h2>
      {children}
    </section>
  );
}

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="table-scroll">
      <table className="data docs-table">
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function Docs() {
  const [active, setActive] = useState(() => sectionFromHash() ?? "overview");

  // A link to another section while the docs are open (in-page links, back and forward).
  useEffect(() => {
    const on = () => {
      const id = sectionFromHash();
      if (!id) return;
      setActive(id);
      requestAnimationFrame(() => scrollToSection(id, true));
    };
    window.addEventListener("anyx:navigate", on);
    window.addEventListener("popstate", on);
    return () => {
      window.removeEventListener("anyx:navigate", on);
      window.removeEventListener("popstate", on);
    };
  }, []);

  // Deep link: /docs/<id> scrolls there once the page has rendered.
  useEffect(() => {
    const id = sectionFromHash();
    if (!id) return;
    // Align now, then again once fonts and late layout settle, unless the reader has started scrolling.
    let stop = false;
    const align = () => !stop && scrollToSection(id, false);
    const quit = () => (stop = true);
    const evs = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    evs.forEach((e) => window.addEventListener(e, quit, { passive: true, once: true }));
    let raf = requestAnimationFrame(() => (raf = requestAnimationFrame(align)));
    document.fonts?.ready.then(align);
    const t1 = setTimeout(align, 400);
    const t2 = setTimeout(align, 1200);
    return () => {
      stop = true;
      cancelAnimationFrame(raf);
      clearTimeout(t1);
      clearTimeout(t2);
      evs.forEach((e) => window.removeEventListener(e, quit));
    };
  }, []);

  // Scroll spy: the section whose top has passed the upper third of the screen is the current one.
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const els = ALL_SECS.map((s) => document.getElementById(`doc-${s.id}`)).filter((e): e is HTMLElement => !!e);
    const o = new IntersectionObserver(
      (entries) => {
        const hit = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (hit) setActive(hit.target.id.replace(/^doc-/, ""));
      },
      { rootMargin: "-20% 0px -70% 0px", threshold: 0 },
    );
    els.forEach((e) => o.observe(e));
    return () => o.disconnect();
  }, []);

  const go = (id: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    history.replaceState(null, "", `/docs/${id}`);
    setActive(id);
    scrollToSection(id, true);
    document.getElementById(`doc-${id}-h`)?.focus({ preventScroll: true });
  };

  const addr = (a?: string) => (a ? <Addr a={a} full copy /> : <span className="muted">Switching on soon</span>);

  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">Docs</h1>
        <p className="lede">
          How a {BRAND.accountName} works, what it protects and what it does not, in plain words. Every number on this page
          comes from the contracts on Elysium.
        </p>
      </header>

      <div className="docs">
        <nav className="docs-toc" aria-label="Docs contents">
          {GROUPS.map((g) => (
            <div key={g.name}>
              <p className="docs-toc-group">{g.name}</p>
              <ul>
                {g.secs.map((s) => (
                  <li key={s.id}>
                    <a href={`/docs/${s.id}`} onClick={go(s.id)} aria-current={active === s.id ? "location" : undefined}>
                      {s.title}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <article className="docs-body">
          {/* ───────────── start ───────────── */}
          <D id="overview">
            <p>
              An ordinary wallet is one elliptic-curve key. The first time it sends a transaction, its public key becomes public
              for good, and a large enough quantum computer could work the private key back out of it. Every EVM chain shares
              this weakness.
            </p>
            <p>
              A {BRAND.accountName} has no elliptic-curve key at all. It is a smart contract wallet on Elysium (chain 99901, gas
              in HYPE) that only accepts <strong>hash-based one-time signatures</strong>. Breaking those needs a break of the
              hash function itself, which quantum computers are not known to do.
            </p>
            <ul className="docs-list">
              <li>No owner key, no backup key, no EIP-7702 delegation. The signature check is the only way in.</li>
              <li>The address never changes, even when the account moves to a new set of keys.</li>
              <li>Works with any token on Elysium, including every {BRAND.launchpad.name} token.</li>
            </ul>
          </D>

          <D id="open">
            <ol className="docs-steps">
              <li>
                <strong>Write down 24 words.</strong> They are your account. Anyone with them controls it, and nobody, including
                us, can recover them for you. Write them on paper; never paste them into a site or a chat.
              </li>
              <li>
                <strong>Confirm a few of them</strong>, so a typo is caught now and not on the day you need them.
              </li>
              <li>
                <strong>Choose a passphrase</strong> (10 characters or more). It encrypts the words in this browser so you do not
                type them again. It is not a backup: if you forget it, restore from the 24 words.
              </li>
              <li>
                <strong>Wait for your keys.</strong> The browser builds 1,024 one-time keys from the words. This takes a few
                seconds and happens once per device.
              </li>
              <li>
                <strong>Fund it.</strong> Send HYPE on Elysium to the address shown. The contract is created by your first
                transaction; until then the address already receives funds.
              </li>
            </ol>
            <p>
              <a className="link-arrow" href="/account">
                Open a {BRAND.accountName}
              </a>
            </p>
          </D>

          <D id="use">
            <ul className="docs-list">
              <li>
                <strong>Receive:</strong> share the address. Send to it on <strong>Elysium only</strong>; the same address on
                another chain is not your account.
              </li>
              <li>
                <strong>Send:</strong> HYPE or any token, to any address. Each send uses one of your one-time keys.
              </li>
              <li>
                <strong>Swap:</strong> buy and sell {BRAND.launchpad.name} tokens straight from the account.
              </li>
              <li>
                <strong>Stake:</strong> stake {BRAND.tickerTag} from the account to unlock tiers (see{" "}
                <a href="/docs/token" onClick={go("token")}>
                  Token and tiers
                </a>
                ).
              </li>
            </ul>
            <p>
              Each transaction pays its own gas in HYPE, plus a small protocol fee (see{" "}
              <a href="/docs/fees" onClick={go("fees")}>
                Costs
              </a>
              ).
            </p>
          </D>

          {/* ───────────── how it works ───────────── */}
          <D id="keys">
            <p>
              Your 24 words produce a <strong>tree of 1,024 one-time keys</strong> (WOTS+, a hash-based signature, under a Merkle
              root). The account stores only the root. Each transaction is signed with the next unused key, and the contract
              checks the signature with keccak256 hashes, about 97,000 gas.
            </p>
            <ul className="docs-list">
              <li>
                <strong>A key signs once.</strong> Signing two different messages with the same key would leak enough to forge
                a third. The contract keeps a record of used keys and rejects a key that was already used.
              </li>
              <li>
                <strong>When the 1,024 run low</strong>, the account moves to a fresh tree built from the same 24 words. The
                address and funds stay where they are.
              </li>
              <li>
                <strong>Why it holds up:</strong> forging a signature means inverting a hash function. The best known quantum
                attack on that only halves the security level, leaving about 128 bits.
              </li>
            </ul>
          </D>

          <D id="relayer">
            <p>
              The account follows ERC-4337: your browser signs an operation, a relayer sends it to the EntryPoint contract (
              <span className="mono">{ENTRY_POINT.slice(0, 10)}…</span>), and the EntryPoint checks your signature before
              anything moves.
            </p>
            <ul className="docs-list">
              <li>The relayer pays the network gas and is paid back from the account. Its own key has no power over your funds.</li>
              <li>Anyone may hand a signed operation to the EntryPoint, so no single relayer can block an account for good.</li>
              <li>A relayer can delay an operation, but cannot change it: any change breaks the signature.</li>
            </ul>
          </D>

          <D id="browser">
            <ul className="docs-list">
              <li>
                The 24 words are stored <strong>encrypted</strong> in this browser: AES-256-GCM, with the key derived from your
                passphrase by PBKDF2-SHA256 (600,000 rounds). They never leave the device.
              </li>
              <li>While unlocked, the keys live in memory only. Locking wipes them.</li>
              <li>
                The account <strong>locks itself after 15 minutes</strong> without input.
              </li>
              <li>
                <strong>One tab at a time.</strong> While the account is open in one tab, other tabs of the same browser
                refuse to unlock it, so two tabs can never pick the same one-time key.
              </li>
              <li>
                <strong>One device at a time.</strong> A browser cannot see another device, so do not use the same 24 words in
                two places at once; lock one before you open the other. As a backstop, the app compares the keys the chain
                has seen with the ones this browser reserved: if another device signed, it warns you and skips 16 keys
                before signing, so it never reuses a key the other device may still hold in a dropped transaction.
              </li>
              <li>
                Malware or a malicious browser extension on the device can still read what you type. Keep the device clean, and
                keep large amounts behind guardians.
              </li>
            </ul>
          </D>

          {/* ───────────── safety ───────────── */}
          <D id="guardians">
            <p>
              Guardians let you get the account back if you lose the 24 words. You pick up to 7 guardian addresses and how many
              of them must agree.
            </p>
            <ul className="docs-list">
              <li>When enough guardians approve a new key tree, a <strong>3-day delay</strong> starts.</li>
              <li>
                During those 3 days, <strong>any transaction you sign cancels it</strong>. A guardian cannot take an account
                whose owner is still active.
              </li>
              <li>A proposal still collecting approvals cannot be replaced for 1 day, so one guardian cannot wipe the others' work.</li>
              <li>
                <strong>Pick guardians that are {BRAND.accountName}s.</strong> Ordinary wallets work today, but after Q-Day (see
                below) only {BRAND.accountName} guardians count.
              </li>
            </ul>
          </D>

          <D id="inheritance">
            <p>
              A dead-man switch. You name an heir's key tree and a quiet period between 30 days and 10 years. If the account sends
              nothing for that long, anyone can start a recovery to the heir, and the normal 3-day delay applies.
            </p>
            <ul className="docs-list">
              <li>
                <strong>Being quiet is enough to trigger it.</strong> If you are alive but idle for the whole period, a recovery
                will be proposed. Any transaction you sign within the 3 days cancels it. Keep the period long.
              </li>
              <li>The module holds no funds and can only propose the one heir you configured.</li>
              <li>Heirs claim on the <a href="/inherit">inheritance page</a> with the heir words you gave them.</li>
            </ul>
          </D>

          <D id="bots">
            <p>
              A bot key lets a trading bot or AI agent act for the account within limits, without ever holding your 24 words.
              It is its own post-quantum key tree. Requires tier 2.
            </p>
            <ul className="docs-list">
              <li>Only the contracts you whitelist, never the account itself.</li>
              <li>A cap per transaction and a cap over its lifetime, in HYPE, and an expiry date.</li>
              <li>Revoked at once when you revoke it, rotate keys, or recover the account.</li>
              <li>
                It is an allowance, not a sandbox: a whitelisted swap router can send its output anywhere. Whitelist only
                contracts you trust the bot with, and keep the budget small.
              </li>
            </ul>
          </D>

          <D id="sealed">
            <ul className="docs-list">
              <li>
                <strong>Sealed messages:</strong> encrypted to the recipient with ML-KEM-768 (a post-quantum standard) and
                AES-GCM, stored on-chain. Only the recipient's browser can open them.
              </li>
              <li>
                <strong>Sealed OTC:</strong> escrow a trade whose price and counterparty stay hidden until it fills. Both sides
                settle in one transaction; the maker can cancel any time. What you sell and how much is public from the start.{" "}
                <a href="/otc">Open Sealed OTC</a>
              </li>
            </ul>
          </D>

          <D id="canary">
            <p>
              The Quantum Canary is an address whose private key nobody has: its public key is derived on-chain from a fixed
              string (<span className="mono">{CANARY_ADDRESS.slice(0, 10)}…</span>, the same on every EVM chain). It holds HYPE
              as a bounty. The only way to move it is to break secp256k1, the curve every ordinary wallet uses.
            </p>
            <p>
              If its balance ever drops below its recorded floor, anyone can report it and the system enters <strong>Q-Day
              mode</strong>:
            </p>
            <ul className="docs-list">
              <li>Admin powers held by ordinary keys freeze.</li>
              <li>Guardians that are ordinary wallets stop counting.</li>
              <li>{BRAND.accountName}s keep working exactly as before.</li>
            </ul>
            <p>
              <strong>Limits.</strong> A quiet canary does not mean no quantum computer exists. A serious attacker would drain
              large wallets first and leave a small, public bounty alone, so the canary can stay untouched after Q-Day. Treat
              the freeze and the guardian rule as a backstop: pick {BRAND.accountName} guardians now and move funds early.
            </p>
            <p>
              <a className="link-arrow" href="/canary">
                Watch the canary
              </a>
            </p>
          </D>

          <D id="lifeboat">
            <p>
              The Lifeboat covers an ordinary wallet you keep using. You register it with a {BRAND.accountName} as its
              haven and approve the tokens to cover. When the canary shows that secp256k1 is broken, anyone can call the
              Lifeboat, and the covered tokens move to the haven in the same block. Our relayer watches for this.
            </p>
            <p>
              The Lifeboat detects Q-Day by itself and does not rely on anyone poking the canary. It fires on any of: HYPE
              leaving the canary's address below the Lifeboat's own floor (recorded at deployment and raised by every
              Lifeboat transaction), code appearing at that address, or the hub's Q-Day signal. Once it sees evidence it
              latches Q-Day for good, so sending the HYPE back cannot undo it.
            </p>
            <ul className="docs-list">
              <li>Tokens can only ever go to the wallet's haven. A haven change waits 3 days and is impossible after Q-Day.</li>
              <li>Before Q-Day the wallet itself can evacuate at any time. Nothing else can move its tokens.</li>
              <li>Native HYPE cannot be approved. Wrap it to WHYPE to cover it.</li>
              <li>The contract has no owner, no fee and no upgrade path.</li>
            </ul>
            <p>
              <strong>Limits.</strong> It is a head start, not a guarantee. It acts only when the canary fires, and an
              attacker can break your wallet's key before the canary's, or move faster than the Lifeboat. The safest place
              for funds is a {BRAND.accountName}.
            </p>
            <p>
              <a className="link-arrow" href="/lifeboat">
                Open the Lifeboat
              </a>
            </p>
          </D>

          {/* ───────────── token ───────────── */}
          <D id="token">
            <p>
              {BRAND.tickerTag} trades on{" "}
              <a href={BRAND.token.trade} target="_blank" rel="noreferrer">
                {BRAND.launchpad.name}
              </a>
              , paired with HYPE. The official contract is <span className="mono">{BRAND.token.address}</span>{" "}
              <CopyButton value={BRAND.token.address} label="Copy" />; any other address using the name is not ours. The account
              works fully without it; staking it from inside the account makes the account cheaper and unlocks extras. Tier
              thresholds below are the current settings; they can only change through a 48-hour public timelock.
            </p>
            <Table
              head={["Tier", "Stake", "What it unlocks"]}
              rows={[
                ["0", "–", "The full account. 0.0001 HYPE fee per transaction."],
                ["1", "100,000", "50% off the transaction fee; sealed messages are free."],
                ["2", "1,000,000", `No transaction fee, bot keys, the ${BRAND.badge} badge.`],
                ["3", "5,000,000", "Gasless: the paymaster pays up to 0.02 HYPE of gas per day."],
              ]}
            />
            <ul className="docs-list">
              <li>Unstaking takes 7 days. Tokens cooling down count for no tier and earn nothing, so a flash stake does not work.</li>
              <li>Stakers share 30% of protocol revenue, paid in HYPE.</li>
            </ul>
          </D>

          <D id="fees">
            <Table
              head={["Cost", "Amount", "Notes"]}
              rows={[
                ["Network gas", "about 0.00003–0.00012 HYPE", "Per transaction, measured on Elysium"],
                ["Transaction fee", "0.0001 HYPE", "Hard cap 0.001 in the contract; half at tier 1, none at tier 2+"],
                ["Sealed message", "0.00005 HYPE", "Free at tier 1+"],
              ]}
            />
            <p>
              Account fees go to a fee contract that <strong>nobody holds a key to</strong>: it has no withdraw function, only
              fixed rules that anyone can trigger. {BRAND.tickerTag}'s {BRAND.launchpad.name} creator fees are not part of it:
              they go to the wallet that launched the pool.
            </p>
            <Table
              head={["Share", "Goes to"]}
              rows={[
                ["50%", `Buys ${BRAND.tickerTag} on its own pool and burns it`],
                ["30%", "Stakers, in HYPE"],
                ["10%", "The Quantum Canary bounty"],
                ["10%", "Operations: audits, infrastructure, relayer gas"],
              ]}
            />
            <p className="muted">
              Code caps: stakers at most 60%, canary at most 20%, operations at most 30%; any change waits 48 hours. Buybacks are
              at most 1 HYPE per 12 seconds and stop if they would move the price more than 1%.{" "}
              <a href="/flywheel">Live numbers</a>
            </p>
          </D>

          {/* ───────────── reference ───────────── */}
          <D id="limits">
            <ul className="docs-list">
              <li>
                <strong>The contracts are not audited yet.</strong> Do not put in more than you can afford to lose until an
                external review is published.
              </li>
              <li>
                <strong>Elysium itself</strong> (its sequencer and bridges) runs on ordinary keys operated by Kinetiq. A
                compromised chain operator is outside what an account can defend against.
              </li>
              <li>
                <strong>Your other wallets.</strong> Only what sits inside the {BRAND.accountName} is protected. Use{" "}
                <a href="/scanner">Check a wallet</a> to see whether an old wallet has already exposed its key.
              </li>
              <li>
                <strong>Your device.</strong> See{" "}
                <a href="/docs/browser" onClick={go("browser")}>
                  Your phrase and this browser
                </a>
                .
              </li>
              <li>
                <strong>Off-chain signatures.</strong> One-time keys cannot safely sign arbitrary messages, so permit-style
                signatures (Permit2, off-chain orders) are not supported. Approvals happen on-chain instead.
              </li>
            </ul>
          </D>

          <D id="admin">
            <p>
              The accounts have no admin at all: they cannot be upgraded or paused by anyone. The shared contracts around them
              have narrow, capped settings.
            </p>
            <Table
              head={["Contract", "Admin can", "Limit"]}
              rows={[
                ["Hub", "Set fees and tier thresholds", "Fee cap 0.001 HYPE; 48-hour timelock; wiring set once"],
                ["Fee contract", "Change the split and buyback limits; lower the Montra fee", "Capped shares; 48-hour timelock; fee only goes down"],
                ["Paymaster", "Set the daily gas budget, withdraw", "At most 1 HYPE per account per day; withdrawals only to the fee contract"],
                [`${BRAND.accountName}`, "Nothing", "No admin, no upgrade"],
              ]}
            />
            <p className="muted">On Q-Day every admin power held by an ordinary key freezes.</p>
          </D>

          <D id="verify">
            <p>
              Your 24 words are typed into a page this server sends you. The contracts cannot protect a phrase that a
              tampered page sends somewhere else, so the page itself has to be checked, not trusted.
            </p>
            <ul className="docs-list">
              <li>
                <strong>Build hashes.</strong> Every release lists the SHA-256 of each file the site serves at{" "}
                <a href="/SHA256SUMS">/SHA256SUMS</a>. Compare it with the copy posted on{" "}
                <a href={BRAND.links.x} target="_blank" rel="noreferrer">
                  X (@anyonyxhq)
                </a>{" "}
                with each release, outside this server; a file that differs was changed after the release.
              </li>
              <li>
                <strong>What your browser loads.</strong> The page loads code only from this domain (the Content Security
                Policy blocks scripts from anywhere else) and talks only to the Elysium and scanner RPCs, the{" "}
                {BRAND.launchpad.name} API and our relayer. Fonts are served from here too.
              </li>
              <li>
                <strong>Source code.</strong> Everything that runs here is public at{" "}
                <a href={BRAND.links.source} target="_blank" rel="noreferrer">
                  github.com/Anyonyxhq/ANYX-source
                </a>
                . Build the release commit yourself and compare your <code>dist/SHA256SUMS</code> with the live one.
              </li>
              <li>
                <strong>Not there yet.</strong> Builds are not yet guaranteed to be byte-for-byte reproducible on every
                machine, and there is no IPFS mirror. Until there is, keep large amounts behind {BRAND.accountName}{" "}
                guardians, and never type the phrase into a copy of this site on another domain.
              </li>
            </ul>
          </D>

          <D id="contracts">
            <Table
              head={["Contract", "Address on Elysium"]}
              rows={[
                ["Account factory", addr(DEPLOYMENT.factory)],
                ["Hub", addr(DEPLOYMENT.hub)],
                ["Fee contract", addr(DEPLOYMENT.feeCollector)],
                ["Paymaster", addr(DEPLOYMENT.paymaster)],
                ["Quantum Canary (contract)", addr(DEPLOYMENT.canary)],
                ["Canary address", addr(CANARY_ADDRESS)],
                ["Sealed messages", addr(DEPLOYMENT.mailbox)],
                ["Inheritance", addr(DEPLOYMENT.inheritance)],
                ["Sealed OTC", addr(DEPLOYMENT.sealedOtc)],
                ["Quantum Lifeboat", addr(DEPLOYMENT.lifeboat)],
                ["EntryPoint v0.7", addr(ENTRY_POINT)],
                [BRAND.tickerTag, addr(BRAND.token.address)],
                ["Staking", addr(DEPLOYMENT.staking)],
              ]}
            />
          </D>
        </article>
      </div>
    </>
  );
}
