import { useEffect, useRef, useState, type CSSProperties } from "react";
import { formatUnits } from "viem";
import { BRAND } from "../brand";
import { useApp } from "../state";
import { useAsync } from "../lib/hooks";
import { useData } from "../lib/data";
import { readHubParams } from "../lib/reads";
import { fmtBps, fmtHype, fmtUsd } from "../lib/format";
import { DEPLOYMENT } from "../config";
import { reducedMotion } from "../motion/motion";
import { CountUp, Split, useInView, useReveals } from "../motion/reveal";
import { AddressCheck } from "../components/AddressCheck";
import { CopyButton } from "../components/ui";
import { Interference } from "../landing/Interference";
import { AttackDemo, LiveBar, SignDemo, TokenTable } from "../landing/Demos";
import "../landing/landing.css";

/*
 * Landing, direction "Interference": black page, one electric blue, and a dot-matrix display face (Bitcount Grid
 * Double). The picture is a field of interfering waves drawn as dithered dots (superposition, the quantum idea); private
 * values are blue redaction bars. Every claim comes with something that runs: a real one-time signature in the hero,
 * the live exposure table, the attack demo. Sharp corners, hairline grids. See DESIGN.md.
 */

const compact = (v: bigint) => {
  const n = Number(formatUnits(v, 18));
  return n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}K` : String(n);
};

const pad4 = (n: number) => String(n).padStart(4, "0");

/* ───────── small pieces ───────── */

const GLYPHS = {
  device: ["M7 2.5h10v19H7z", "M11 18.5h2"],
  mail: ["M3 6h18v12H3z", "m3.5 7 8.5 6 8.5-6"],
  lock: ["M5.5 11h13v10h-13z", "M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11", "M12 15v2.5"],
  scan: ["M4 8.5V4h4.5", "M15.5 4H20v4.5", "M20 15.5V20h-4.5", "M8.5 20H4v-4.5", "M4 12h16"],
} as const;
type GlyphId = keyof typeof GLYPHS;

function Glyph({ id }: { id: GlyphId }) {
  return (
    <span className="glyph" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square">
        {GLYPHS[id].map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
    </span>
  );
}

const NOISE = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#%&*+/<=>";

/** Text that decrypts itself, left to right, the first time it scrolls into view. Screen readers get the text. */
function Scramble({ text, className, delay = 0 }: { text: string; className?: string; delay?: number }) {
  const [ref, inView] = useInView<HTMLSpanElement>();
  const [out, setOut] = useState(() => text.replace(/\S/g, "·"));
  useEffect(() => {
    if (!inView) return;
    if (reducedMotion()) {
      setOut(text);
      return;
    }
    let raf = 0;
    const t0 = performance.now() + delay;
    const dur = Math.max(450, text.length * 32);
    const tick = (now: number) => {
      const p = (now - t0) / dur;
      if (p >= 1) {
        setOut(text);
        return;
      }
      const n = Math.max(0, Math.floor(p * text.length));
      let s = "";
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        s += i < n || c === " " ? c : p < 0 ? "·" : NOISE[(Math.random() * NOISE.length) | 0];
      }
      setOut(s);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [inView, text, delay]);
  return (
    <span ref={ref} className={className}>
      <span aria-hidden="true">{out}</span>
      <span className="sr-only">{text}</span>
    </span>
  );
}

/** A private value: a blue bar is drawn over it when it scrolls in. Screen readers hear "sealed". */
function Sealed({ w, label, i = 0 }: { w: string; label?: string; i?: number }) {
  return (
    <span className="seal" style={{ "--w": w, "--i": i } as CSSProperties}>
      <span className="seal-bar" aria-hidden="true">
        {label && <span className="seal-l">{label}</span>}
      </span>
      <span className="sr-only">sealed</span>
    </span>
  );
}

/* ───────── copy ───────── */

const PAINS: { tag: string; title: string; text: string }[] = [
  {
    tag: "Exposed",
    title: "Your key is already out",
    text: "The first transaction you send publishes your public key, permanently. A large quantum computer can turn that public key back into your private key.",
  },
  {
    tag: "Archived",
    title: "Harvest now, crack later",
    text: "Nobody needs a quantum computer today. Public keys can be collected now and cracked the day one exists. Blocks are never deleted.",
  },
  {
    tag: "No safety net",
    title: "One key, one mistake",
    text: "Lose the phrase and the funds are gone. Pass away and they are stuck. Give a trading bot your key and it can spend everything.",
  },
  {
    tag: "Public",
    title: "Deals in plain sight",
    text: "Quotes, OTC terms and notes sent on-chain can be read by anyone, including whoever wants to trade ahead of you.",
  },
];

const UTILS: { title: string; text: string; href: string; cta: string }[] = [
  { title: "Wallet scanner", text: "Paste any address and see whether its key is already exposed, across 5 chains.", href: "/scanner", cta: "Check a wallet" },
  { title: "Exposure index", text: `How much of each ${BRAND.launchpad.name} token sits behind exposed keys, updated every 30 minutes.`, href: "/index", cta: "See the index" },
  { title: "Quantum Canary", text: "A public alarm on-chain. If it fires, admin keys freeze and only quantum-safe guardians count.", href: "/canary", cta: "Watch it" },
  { title: "Sealed OTC", text: "Trade big without moving the market: escrow with the price and buyer hidden until it fills.", href: "/otc", cta: "Open a deal" },
  { title: "Gasless transactions", text: `Stake enough ${BRAND.tickerTag} and the paymaster covers your gas, within a daily allowance.`, href: "/docs/token", cta: "See the tiers" },
  { title: "Q-Day clock", text: "Expert forecasts and the real milestones, so you can judge the timing yourself.", href: "/qday", cta: "Open the clock" },
];

const PRIVACY: { glyph: GlyphId; title: string; text: string }[] = [
  { glyph: "device", title: "No sign-up, no server", text: "No email, no login, no tracking. Your 24 words are encrypted in your own browser and never leave the device." },
  {
    glyph: "mail",
    title: "Sealed messages",
    text: "Notes only the recipient can open, encrypted with ML-KEM-768, the post-quantum standard NIST chose. Recording them today won't let a quantum computer read them later.",
  },
  { glyph: "lock", title: "Sealed deals", text: "OTC price and counterparty stay hidden until the trade fills. Nobody can front-run a quote they can't read." },
  { glyph: "scan", title: "Checks that don't watch you", text: "The wallet scanner reads public data and stores nothing. Nothing is signed, nothing is saved." },
];

const COMPARE: [string, string, string][] = [
  ["What signs", "One secp256k1 key, for life", "1,024 one-time hash keys, then a fresh set"],
  ["After your first send", "The public key is on-chain for good", "Each key signs once and is retired"],
  ["Against a quantum computer", "The private key can be rebuilt from the public key", "Nothing to rebuild: hashes have no such shortcut"],
  ["Lose the recovery phrase", "Funds are gone", "Guardians you chose can move it to a new key"],
  ["You go silent for good", "Funds are stuck", "Your heir takes over after the timeout you set"],
  ["Letting a bot trade", "It holds your key, with no limits", "Its own key, with a cap, allowed contracts and an expiry"],
  ["Warning before Q-Day", "None: you find out when funds move", "A public canary trips first and freezes curve-key admins"],
];

const FAQ: [string, string][] = [
  [
    `What do I get from ${BRAND.tickerTag}?`,
    `Utility inside the account. Staked ${BRAND.tickerTag} lowers or removes the transaction fee, unlocks bot keys and gasless transactions, and earns a share of protocol fees in HYPE. Half of all fees buy ${BRAND.tickerTag} back and burn it. Its price can still fall; nothing here is investment advice.`,
  ],
  [
    "Is my activity private?",
    "Your keys, sealed messages and OTC terms are. Balances and transfers are public, as on every blockchain: the account is a wallet, not a mixer. A shielded pool built only on hashes, with no elliptic curves, is in development and will be announced when it is audited and live.",
  ],
  [
    `Why the name ${BRAND.name}?`,
    "Anyons are particles whose paths braid around each other; a topological quantum computer computes by braiding them. We took the idea of strands crossed until nothing traces back, which is also what a hash function does to its input. The account itself relies on hashes only, not on anyons.",
  ],
  [
    "Is a quantum computer a real threat today?",
    "Not yet. No machine today can break secp256k1. The concern is that public keys published now stay published, so funds sitting behind them become a target the day such a machine exists. The Q-Day clock collects expert estimates.",
  ],
  ["Do I need another wallet to pay gas?", "No. A relayer submits your transaction and the account repays the gas from its own balance. You only need HYPE in the account."],
  ["What happens when the 1,024 keys run low?", "The app warns you when 32 are left and moves the account to a fresh set in one signed step. The address stays the same."],
  [
    "Has the code been audited?",
    "Not by an outside firm yet. The contracts went through an internal security review and every finding is fixed in the live version. Treat it as new software and start small.",
  ],
  [
    "Where is my recovery phrase stored?",
    "Only in this browser, encrypted with your passphrase. It never leaves the device. Write the 24 words on paper: they are the only way back in on another device.",
  ],
];

/* ───────── live data pieces ───────── */

function Marquee({ rows }: { rows: { symbol: string; pct: number }[] }) {
  if (!rows.length) return null;
  const items = rows.map((r) => (
    <span key={r.symbol} className="mq-item">
      <b>{r.symbol}</b>
      <span className="mq-pct">{r.pct.toFixed(1)}%</span>
      <i aria-hidden="true">exposed</i>
    </span>
  ));
  return (
    <div className="mq" aria-label="Share of each token's value behind exposed keys">
      <a href="/index" className="mq-tag">
        <span className="live-dot is-alarm" aria-hidden="true" />
        Exposure index · live
      </a>
      <div className="mq-track">
        <div className="mq-run">
          {items}
          <span aria-hidden="true" className="mq-dup">
            {items}
          </span>
        </div>
      </div>
    </div>
  );
}

/** The stacked bar fills from the left, cell by cell, the first time it is seen. */
function ExposureBar({ segs }: { segs: { k: string; label: string; v: number }[] }) {
  const [ref, inView] = useInView<HTMLDivElement>();
  return (
    <div ref={ref} className={`xbar ${inView ? "is-in" : ""}`} role="img" aria-label={segs.map((s) => `${s.label} ${s.v.toFixed(1)}%`).join(", ")}>
      {segs.map((s, i) =>
        s.v > 0 ? <span key={s.k} className={`b-${s.k}`} style={{ width: `${Math.min(100, s.v)}%`, "--i": i } as CSSProperties} /> : null,
      )}
    </div>
  );
}

/** A row of cells, `n` of them lit, used to give each staking tier a visible weight. */
function Cells({ n, total = 24 }: { n: number; total?: number }) {
  return (
    <span className="cells" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <i key={i} className={i < n ? "on" : undefined} style={{ "--i": i } as CSSProperties} />
      ))}
    </span>
  );
}

/* ───────── the app: a tabbed, self-playing preview of the account ───────── */

function Icon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

const ICON = {
  send: "M5 12h14M13 6l6 6-6 6",
  receive: "M12 5v14M6 13l6 6 6-6",
  swap: "M7 7h11l-3-3M17 17H6l3 3",
  stake: "M4 17l5-5 4 4 7-7M14 9h6v6",
};

const TABS = [
  { id: "send", label: "Send", title: "Checks before it signs", text: "If the balance can't cover the amount, gas and fee, nothing is signed and no key is used." },
  { id: "guard", label: "Guardians", title: "Lose the words, keep the money", text: "People you chose can move the account to a new key after a delay you set." },
  { id: "heir", label: "Inheritance", title: "Pass it on if you go quiet", text: "Your heir takes over only after the account stays silent past your timeout." },
  { id: "bot", label: "Bot keys", title: "Let a bot trade, on a leash", text: "A separate key with a spending cap, allowed contracts and an expiry, enforced on-chain." },
] as const;
type TabId = (typeof TABS)[number]["id"];

function DeviceScreen({ tab, tick }: { tab: TabId; tick: number }) {
  const sends = tick % 6;
  const balance = 41.208 - sends * 1.5;
  const left = 1019 - sends;
  if (tab === "send")
    return (
      <div className="dv-body" key="send">
        <p className="dv-k">Balance</p>
        <p className="dv-bal">
          {balance.toFixed(3)}
          <small>HYPE</small>
        </p>
        <div className="dv-acts">
          {(["send", "receive", "swap", "stake"] as const).map((k) => (
            <span key={k} className={k === "send" ? "is-on" : ""}>
              <Icon d={ICON[k]} />
              {k[0].toUpperCase() + k.slice(1)}
            </span>
          ))}
        </div>
        <div className="dv-toast" key={tick}>
          <span className="dv-ok" aria-hidden="true">
            <Icon d="M6.5 12.5l3.5 3.5 7.5-8" />
          </span>
          <span>
            Sent 1.500 HYPE
            <small>key #{pad4(4 + sends)} retired · fee 0.0001</small>
          </span>
        </div>
        <div className="dv-meter">
          <div>
            <span>Signatures left</span>
            <strong>{left.toLocaleString("en-US")}</strong>
          </div>
          <div className="dv-mini">
            {Array.from({ length: 96 }, (_, i) => (
              <i key={i} className={i < 5 + sends ? "u" : i === 5 + sends ? "n" : undefined} />
            ))}
          </div>
        </div>
      </div>
    );
  if (tab === "guard")
    return (
      <div className="dv-body" key="guard">
        <p className="dv-h">Guardians</p>
        <p className="dv-k">2 of 3 must approve</p>
        <ul className="dv-list">
          {["Quantum Account · Sister", "Quantum Account · Partner", "Hardware wallet · Lawyer"].map((g, i) => (
            <li key={g} style={{ "--i": i } as CSSProperties}>
              <span className="dv-av">{g.split("· ")[1][0]}</span>
              {g.split(" · ")[1]}
              <small>{g.split(" · ")[0]}</small>
            </li>
          ))}
        </ul>
        <div className="dv-note">Recovery waits 3 days, so you can cancel it.</div>
      </div>
    );
  if (tab === "heir")
    return (
      <div className="dv-body" key="heir">
        <p className="dv-h">Inheritance</p>
        <p className="dv-k">Heir takes over after</p>
        <p className="dv-bal">
          180<small>days silent</small>
        </p>
        <div className="dv-track">
          <i style={{ width: "23%" }} />
        </div>
        <div className="dv-note">Last activity 41 days ago. Any transaction resets the clock.</div>
      </div>
    );
  return (
    <div className="dv-body" key="bot">
      <p className="dv-h">Bot key · trading</p>
      <ul className="dv-rows">
        <li>
          <span>Spending cap</span>
          <b>5 HYPE / day</b>
        </li>
        <li>
          <span>Allowed</span>
          <b>Montra router</b>
        </li>
        <li>
          <span>Expires</span>
          <b>in 14 days</b>
        </li>
        <li>
          <span>Used today</span>
          <b>1.2 / 5</b>
        </li>
      </ul>
      <div className="dv-track">
        <i style={{ width: "24%" }} />
      </div>
    </div>
  );
}

function AppPreview() {
  const [tab, setTab] = useState<TabId>("send");
  const [auto, setAuto] = useState(true);
  const [tick, setTick] = useState(0);
  const [ref, inView] = useInView<HTMLDivElement>();

  // The demo plays only while on screen; any click hands control to the reader.
  useEffect(() => {
    if (!inView) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 2200);
    return () => window.clearInterval(t);
  }, [inView]);
  useEffect(() => {
    if (!auto || !inView || reducedMotion()) return;
    const t = window.setInterval(() => setTab((cur) => TABS[(TABS.findIndex((x) => x.id === cur) + 1) % TABS.length].id), 6600);
    return () => window.clearInterval(t);
  }, [auto, inView]);

  return (
    <div className="app" ref={ref}>
      <div className="app-tabs" role="tablist" aria-label="What the account does">
        {TABS.map((t, i) => (
          <button
            key={t.id}
            role="tab"
            type="button"
            aria-selected={tab === t.id}
            className={auto && tab === t.id ? "is-auto" : ""}
            onClick={() => {
              setAuto(false);
              setTab(t.id);
            }}
          >
            <span className="app-tab-n">0{i + 1}</span>
            <span className="app-tab-text">
              <span className="app-tab-l">{t.label}</span>
              <strong>{t.title}</strong>
              <em>{t.text}</em>
            </span>
            <span className="app-tab-bar" aria-hidden="true" />
          </button>
        ))}
      </div>
      <div className="app-stage">
        <Interference className="app-field" fade="panel" seed={3} px={5} gain={0.8} speed={0.7} />
        <div className="app-device" role="img" aria-label="Preview of the account, with sample numbers">
          <div className="app-screen">
            <div className="dv-top">
              <span>0x4e1f…a93D</span>
              <span className="dv-safe">
                <i aria-hidden="true" />
                Quantum-safe
              </span>
            </div>
            <DeviceScreen tab={tab} tick={tick} />
          </div>
        </div>
        <p className="app-note">Sample numbers</p>
      </div>
    </div>
  );
}

/* ───────── section head: an index, a label that decrypts, and a two-tone dot-matrix headline ───────── */

function Head({ id, n, label, a, b, lede }: { id: string; n: string; label: string; a: string; b?: string; lede?: string }) {
  return (
    <header className={`sx ${lede ? "has-lede" : ""}`}>
      <p className="sx-k">
        <span className="sx-n">{n}</span>
        <Scramble text={label} />
      </p>
      <h2 id={id} className="sx-h" data-reveal="">
        <Split text={a} />
        {b && (
          <>
            {" "}
            <span className="sx-b">
              <Split text={b} delay={140} />
            </span>
          </>
        )}
      </h2>
      {lede && (
        <p className="sx-lede" data-reveal="" style={{ "--rd": "180ms" } as CSSProperties}>
          {lede}
        </p>
      )}
    </header>
  );
}

/* ───────── utility cards: each with a small working-looking panel ───────── */

function UtilMock({ i, top }: { i: number; top: { symbol: string; pct: number }[] }) {
  if (i === 0)
    return (
      <div className="um um-scan">
        <span className="um-input">0x8c1f…77e2</span>
        <span className="um-verdict">
          <i />
          Exposed on Elysium, Base
        </span>
      </div>
    );
  if (i === 1)
    return (
      <div className="um um-index">
        {(top.length ? top.slice(0, 4) : [
          { symbol: "MONTRA", pct: 61 },
          { symbol: "BLOB", pct: 44 },
          { symbol: "LONGCAT", pct: 37 },
          { symbol: "YTR", pct: 22 },
        ]).map((t, k) => (
          <span key={t.symbol} style={{ "--w": `${Math.min(100, t.pct)}%`, "--i": k } as CSSProperties}>
            <b>{t.symbol}</b>
            <i />
            <em>{t.pct.toFixed(0)}%</em>
          </span>
        ))}
      </div>
    );
  if (i === 2)
    return (
      <div className="um um-canary">
        <span className="live-dot" aria-hidden="true" />
        <strong>Untouched</strong>
        <span>balance unchanged · every block</span>
      </div>
    );
  if (i === 3)
    return (
      <div className="um um-otc">
        <span>
          Price <Sealed w="62%" i={0} />
        </span>
        <span>
          Buyer <Sealed w="48%" i={1} />
        </span>
        <span className="um-otc-s">Sealed until it fills</span>
      </div>
    );
  if (i === 4)
    return (
      <div className="um um-gas">
        <span>
          Gas <s>0.00008 HYPE</s>
        </span>
        <strong>Paid by the paymaster</strong>
        <span className="um-gas-b">
          <i />
        </span>
      </div>
    );
  return (
    <div className="um um-clock">
      <span className="um-clock-y">Q-Day: not yet</span>
      <span className="um-clock-t" aria-hidden="true">
        {Array.from({ length: 22 }, (_, k) => (
          <i key={k} className={k === 1 ? "is-now" : k > 5 && k < 18 ? "is-band" : undefined} />
        ))}
      </span>
      <span className="um-clock-l">
        <span>Now</span>
        <span>Where expert estimates fall</span>
      </span>
    </div>
  );
}

/* ───────── how it works: the step list stays put while the panels scroll past ───────── */

const STEPS = [
  {
    t: "Write down 24 words",
    p: "Your browser turns them into 1,024 one-time keys and folds them into one public root. No elliptic-curve key is ever made.",
  },
  { t: "Send HYPE to your address", p: "From any wallet or exchange on Elysium. You don't need a second wallet for gas: the account repays the relayer itself." },
  { t: "Send, swap and stake", p: "Each action uses one key and retires it. The app counts what's left and moves you to a fresh set in one signed step." },
];

function StepArt({ i }: { i: number }) {
  if (i === 0)
    return (
      <div className="st-art art-words" aria-hidden="true">
        {["orbit", "lamp", "quiet", "river", "atlas", "frost", "ember", "noble", "tide", "salt", "wolf", "dune", "mint", "oak", "pearl"].map((w, k) => (
          <span key={w} style={{ "--i": k } as CSSProperties}>
            <b>{k + 1}</b>
            {k % 6 === 0 ? w : <i />}
          </span>
        ))}
      </div>
    );
  if (i === 1)
    return (
      <div className="st-art art-fund" aria-hidden="true">
        <span>0x4e1f…a93D · incoming</span>
        <strong>
          +<CountUp value={25} format={(v) => v.toFixed(1)} duration={1800} />
        </strong>
        <span>HYPE · confirmed in 1 block</span>
      </div>
    );
  return (
    <div className="st-art art-keys" aria-hidden="true">
      {Array.from({ length: 128 }, (_, k) => (
        <i key={k} className={k < 9 ? "u" : k === 9 ? "n" : undefined} style={{ "--i": k } as CSSProperties} />
      ))}
    </div>
  );
}

function Steps() {
  const [on, setOn] = useState(0);
  const refs = useRef<(HTMLLIElement | null)[]>([]);
  useEffect(() => {
    const o = new IntersectionObserver(
      (es) => {
        for (const e of es) if (e.isIntersecting) setOn(Number((e.target as HTMLElement).dataset.i));
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    refs.current.forEach((el) => el && o.observe(el));
    return () => o.disconnect();
  }, []);
  return (
    <div className="hw">
      <ol className="hw-nav" aria-hidden="true">
        {STEPS.map((s, i) => (
          <li key={s.t} className={on === i ? "is-on" : undefined}>
            <span>0{i + 1}</span>
            {s.t}
          </li>
        ))}
      </ol>
      <ol className="hw-list">
        {STEPS.map((s, i) => (
          <li key={s.t} data-i={i} ref={(el) => void (refs.current[i] = el)} data-on={on === i ? "1" : "0"} data-reveal="">
            <span className="st-n">0{i + 1}</span>
            <h3>{s.t}</h3>
            <p>{s.p}</p>
            <StepArt i={i} />
          </li>
        ))}
      </ol>
    </div>
  );
}

export function Home() {
  useReveals();
  const { canary } = useApp();
  const hub = useAsync(readHubParams, [], { enabled: !!DEPLOYMENT.hub });
  const exposure = useData("exposure");
  const ex = exposure.data?.totals;
  const p = hub.data;

  const segs = ex
    ? [
        { k: "exposed", label: "Behind exposed keys", v: ex.exposedPct },
        { k: "hidden", label: "Keys not revealed yet", v: ex.hiddenPct },
        { k: "contract", label: "Other contracts", v: ex.contractPct },
        { k: "pool", label: "Liquidity pool", v: ex.poolPct },
        { k: "quantum", label: `${BRAND.accountName}s`, v: ex.quantumPct },
        { k: "rest", label: "Below the scanned holders", v: ex.unscannedPct },
      ]
    : [];
  const byCap = (exposure.data?.tokens ?? []).slice().sort((a, b) => b.marketCapUsd - a.marketCapUsd);
  const ticker = byCap.slice(0, 24).map((t) => ({ symbol: t.symbol, pct: t.exposedPct }));
  const table = byCap.slice(0, 8);

  const isQDay = !!canary.data?.contract?.isQDay;
  const opFee = p ? +formatUnits(p.opFee, 18) : 0.0001;
  const live = [
    {
      k: "Quantum Canary",
      v: canary.data ? (isQDay ? "Fired" : "Untouched") : "reading…",
      tone: canary.data ? (isQDay ? ("bad" as const) : ("ok" as const)) : undefined,
    },
    { k: "Value behind exposed keys", v: ex ? `${ex.exposedPct.toFixed(1)}%` : "–", tone: "bad" as const },
    { k: "One-time keys per set", v: "1,024" },
    { k: "Fee per transaction", v: `${opFee} HYPE` },
  ];
  const tiers = [
    {
      n: "Tier 1",
      stake: p ? compact(p.tier1) : "–",
      cells: 6,
      gets: `${p ? fmtBps(p.tier1DiscountBps) : "–"} off every operation, and sealed messages are free.`,
    },
    { n: "Tier 2", stake: p ? compact(p.tier2) : "–", cells: 14, gets: `No operation fees, agent keys for bots, and the ${BRAND.badge} badge.` },
    { n: "Tier 3", stake: p ? compact(p.tier3) : "–", cells: 24, gets: "The paymaster pays your gas, within a daily allowance." },
  ];

  return (
    <div className="lx">
      {/* ───────── hero ───────── */}
      <section className="hx" aria-labelledby="hero-h">
        <Interference className="hx-field" fade="hero" follow seed={1} px={6} sources={[[0.7, 0.38], [0.86, 0.72]]} waves={44} gain={1.3} />
        <div className="wrap hx-in">
          <div className="hx-copy">
            <p className="hx-k hero-in" style={{ "--d": "0ms" } as CSSProperties}>
              <span className="sx-n">Q</span>
              <Scramble text="Quantum-safe account · live on Elysium" />
            </p>
            <h1 id="hero-h" className="hx-h is-in">
              <span className="hx-l1">
                <Split text="No curve key" delay={150} step={110} />
              </span>
              <span className="hx-l2">
                <Split text="to crack." delay={420} step={130} />
              </span>
            </h1>
            <p className="hx-lede hero-in" style={{ "--d": "700ms" } as CSSProperties}>
              Every wallet on Elysium hangs on one elliptic-curve key, the exact thing a quantum computer is built to break.{" "}
              {BRAND.name} signs with one-time hash keys instead, so there is no curve key to break, and your phrase, messages and deal terms
              stay sealed.
            </p>
            <p className="hx-risk hero-in" style={{ "--d": "780ms" } as CSSProperties}>
              New software: the contracts are not audited by an outside firm yet. Start with amounts you can afford to lose.
            </p>
            <div className="ctas hero-in" style={{ "--d": "850ms" } as CSSProperties}>
              <a className="bx bx-solid" href="/account">
                Open a {BRAND.accountName}
                <span aria-hidden="true">→</span>
              </a>
              <a className="bx" href="/scanner">
                Check my wallet
              </a>
            </div>
            <div className="hx-token hero-in" style={{ "--d": "1000ms" } as CSSProperties}>
              <b>{BRAND.tickerTag}</b>
              <a href={BRAND.token.trade} target="_blank" rel="noreferrer">
                Trade on {BRAND.launchpad.name} <span aria-hidden="true">↗</span>
              </a>
              <span className="hx-token-ca">
                <span className="sr-only">Official contract address: </span>
                {BRAND.token.address}
              </span>
              <CopyButton value={BRAND.token.address} label="Copy CA" />
            </div>
          </div>
          <div className="hx-demo hero-in" style={{ "--d": "500ms" } as CSSProperties}>
            <SignDemo />
          </div>
        </div>
      </section>

      <LiveBar cells={live} />

      <Marquee rows={ticker} />

      {/* ───────── the problem ───────── */}
      <section className="sec wrap" id="problem" aria-labelledby="exp-h">
        <Head id="exp-h" n="01" label="The problem" a="Your wallet is a public target." b="The chain never forgets." />
        <ol className="rows pains">
          {PAINS.map((x, i) => (
            <li key={x.title} className="row" data-reveal="" style={{ "--rd": `${i * 70}ms` } as CSSProperties}>
              <span className="row-n">0{i + 1}</span>
              <span className="row-tag">{x.tag}</span>
              <h3 className="row-t">{x.title}</h3>
              <p className="row-p">{x.text}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* ───────── exposure, live ───────── */}
      <section className="sec wrap" aria-labelledby="now-h">
        <Head
          id="now-h"
          n="02"
          label="On Elysium, right now"
          a="Keys already public."
          b="Value already exposed."
          lede={`We scan the holders of every ${BRAND.launchpad.name} token and check whose public key is already on-chain. This is the value a quantum computer could take first. Refreshed every 30 minutes.`}
        />
        {ex && (
          <div className="xnow" data-reveal="">
            <div className="xnow-main">
              <CountUp className="xnow-n" value={ex.exposedUsd} format={(v) => fmtUsd(v)} duration={2400} />
              <p className="xnow-cap">
                of {BRAND.launchpad.name} token value sits behind exposed keys:{" "}
                <CountUp value={ex.exposedPct} format={(v) => `${v.toFixed(1)}%`} /> of the top {ex.tokens} tokens,{" "}
                <CountUp value={ex.addresses} format={(v) => Math.round(v).toLocaleString("en-US")} /> holder addresses checked.
              </p>
              <ExposureBar segs={segs} />
              <ul className="xbar-legend">
                {segs.map((s) => (
                  <li key={s.k}>
                    <i className={`b-${s.k}`} aria-hidden="true" />
                    {s.label} <span>{s.v.toFixed(1)}%</span>
                  </li>
                ))}
              </ul>
              <dl className="xstats">
                <div>
                  <dd>{ex.medianExposedPct.toFixed(1)}%</dd>
                  <dt>Exposed, the median token</dt>
                </div>
                <div>
                  <dd>
                    {ex.addressesExposed.toLocaleString("en-US")}
                    <small>/{ex.addresses.toLocaleString("en-US")}</small>
                  </dd>
                  <dt>Holder addresses with a public key on-chain</dt>
                </div>
                <div>
                  <dd className="is-q">{ex.quantumPct.toFixed(1)}%</dd>
                  <dt>Held in {BRAND.accountName}s so far</dt>
                </div>
              </dl>
            </div>
            {table.length > 0 && (
              <div className="xnow-side">
                <TokenTable rows={table} />
                <a className="arrow" href="/index">
                  All {ex.tokens} tokens
                </a>
              </div>
            )}
          </div>
        )}
        <div className="qc" data-reveal="">
          <div className="qc-copy">
            <h3 className="qc-h">Is your public key already on-chain?</h3>
            <p>
              An address that has never sent a transaction keeps its public key folded behind a hash. The first send writes the key on
              chain for anyone to read, for good.
            </p>
            <dl className="qc-def">
              <div>
                <dt>Hidden</dt>
                <dd>No signature yet: the key still sits behind its hash.</dd>
              </div>
              <div>
                <dt className="is-bad">Exposed</dt>
                <dd>The key is readable on-chain: a good moment to move funds into a {BRAND.accountName}.</dd>
              </div>
            </dl>
          </div>
          <div className="qc-card">
            <p className="qc-card-k">
              <span className="live-dot" aria-hidden="true" />
              Live check · 5 chains
            </p>
            <AddressCheck id="hero-addr" label="Paste any EVM address" />
          </div>
        </div>
      </section>

      {/* ───────── run the attack ───────── */}
      <section className="sec wrap" aria-labelledby="atk-h">
        <Head
          id="atk-h"
          n="03"
          label="Harvest now, crack later"
          a="Same attack."
          b="Two different keys."
          lede="Shor's algorithm rebuilds an elliptic-curve private key from its public key. A hash-based key gives it nothing to work on. Press the button and watch both."
        />
        <div data-reveal="">
          <AttackDemo />
        </div>
      </section>

      {/* ───────── how it works ───────── */}
      <section className="sec wrap" id="how" aria-labelledby="how-h">
        <Head
          id="how-h"
          n="04"
          label="How it works"
          a="An account that can't be cracked."
          b="Three steps."
          lede={`A ${BRAND.accountName} is a smart wallet that only accepts hash-based, one-time signatures. Hold HYPE and any ${BRAND.launchpad.name} token in it.`}
        />
        <Steps />
      </section>

      {/* ───────── compare ───────── */}
      <section className="sec wrap" aria-labelledby="cmp-h">
        <Head
          id="cmp-h"
          n="05"
          label="What changes"
          a="Switch once."
          b="Stop worrying."
          lede="A hardware wallet or a multisig still guards the same breakable kind of key. The fix is a different key, not a better safe."
        />
        <div className="vs" data-reveal="">
          <table>
            <caption className="sr-only">A normal wallet compared with a {BRAND.accountName}</caption>
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">Situation</span>
                </th>
                <th scope="col">Normal wallet</th>
                <th scope="col" className="vs-good-h">
                  {BRAND.accountName}
                </th>
              </tr>
            </thead>
            <tbody>
              {COMPARE.map(([t, a, b], i) => (
                <tr key={t} style={{ "--i": i } as CSSProperties}>
                  <th scope="row">{t}</th>
                  <td className="vs-bad" data-label="Normal wallet">
                    {a}
                  </td>
                  <td className="vs-good" data-label={BRAND.accountName}>
                    {b}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* ───────── the app ───────── */}
      <section className="sec wrap" aria-labelledby="app-h">
        <Head id="app-h" n="06" label="The account" a="Feels like your wallet." b="With safety nets." />
        <div data-reveal="">
          <AppPreview />
        </div>
      </section>

      {/* ───────── utility ───────── */}
      <section className="sec wrap" aria-labelledby="util-h">
        <Head id="util-h" n="07" label="Utility" a="More than a wallet." b="Six tools, live now." />
        <ul className="uc">
          {UTILS.map((u, i) => (
            <li key={u.title} data-reveal="" style={{ "--rd": `${(i % 3) * 80}ms` } as CSSProperties}>
              <a className="uc-card" href={u.href}>
                <UtilMock i={i} top={ticker} />
                <span className="uc-n">0{i + 1}</span>
                <h3>{u.title}</h3>
                <p>{u.text}</p>
                <span className="arrow">{u.cta}</span>
              </a>
            </li>
          ))}
        </ul>
      </section>

      {/* ───────── privacy ───────── */}
      <section className="sec wrap" aria-labelledby="priv-h">
        <Head id="priv-h" n="08" label="Privacy" a="Private where it counts." b="Even after Q-Day." />
        <div className="pv">
          <figure className="doc" data-reveal="">
            <figcaption className="doc-top">
              <span>Account record</span>
              <span>0x4e1f…a93D</span>
            </figcaption>
            <dl className="doc-rows">
              <div>
                <dt>Recovery phrase</dt>
                <dd>
                  <Sealed w="92%" label="24 words · this device only" i={0} />
                </dd>
              </div>
              <div>
                <dt>Signing keys</dt>
                <dd>
                  <Sealed w="70%" label="× 1,024 one-time" i={1} />
                </dd>
              </div>
              <div>
                <dt>Sealed note</dt>
                <dd>
                  <Sealed w="80%" label="ML-KEM-768" i={2} />
                </dd>
              </div>
              <div>
                <dt>OTC price and buyer</dt>
                <dd>
                  <Sealed w="56%" label="until it fills" i={3} />
                </dd>
              </div>
            </dl>
            <p className="doc-split">Public, as on every blockchain</p>
            <dl className="doc-rows is-public">
              <div>
                <dt>Balance</dt>
                <dd>41.208 HYPE</dd>
              </div>
              <div>
                <dt>Transfers</dt>
                <dd>0x4e1f… → 0x91ab…</dd>
              </div>
            </dl>
            <p className="doc-note">
              {BRAND.name} keeps your keys, messages and deal terms private. Balances and transfers stay public until the shielded pool
              ships. Sample values.
            </p>
          </figure>
          <ul className="pv-list">
            {PRIVACY.map((x, i) => (
              <li key={x.title} data-reveal="" style={{ "--rd": `${i * 80}ms` } as CSSProperties}>
                <Glyph id={x.glyph} />
                <h3>{x.title}</h3>
                <p>{x.text}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* ───────── proof ───────── */}
      <section className="sec wrap" aria-labelledby="proof-h">
        <Head id="proof-h" n="09" label="Proof" a="Don't trust us." b="Check it on-chain." />
        <div className="pf">
          <a className="pf-cell" data-state={isQDay ? "alarm" : "ok"} href="/canary" data-reveal="">
            <span className="pf-k">Quantum Canary</span>
            <strong className="pf-big">
              <span className={`live-dot ${isQDay ? "is-alarm" : ""}`} aria-hidden="true" />
              {canary.data ? (isQDay ? "Fired" : "Untouched") : "Reading"}
            </strong>
            <p>
              {canary.data ? `${fmtHype(canary.data.bounty, 2)} that no one holds a key to.` : "An address no one holds a key to."} If it
              ever moves, elliptic-curve keys have been broken.
            </p>
            <span className="arrow">See the proof</span>
          </a>
          <a className="pf-cell" href="/qday" data-reveal="" style={{ "--rd": "100ms" } as CSSProperties}>
            <span className="pf-k">Q-Day clock</span>
            <strong className="pf-big">When?</strong>
            <p>Published expert estimates of when a quantum computer could break today's keys, and the milestones to watch.</p>
            <span className="arrow">Open the clock</span>
          </a>
          <a className="pf-cell" href="/flywheel" data-reveal="" style={{ "--rd": "200ms" } as CSSProperties}>
            <span className="pf-k">Keyless treasury</span>
            <strong className="pf-big">No owner</strong>
            <p>
              {BRAND.tickerTag} fees go to a contract nobody holds a key to, split by fixed rules: buyback and burn, HYPE for stakers, the
              canary bounty and operations.
            </p>
            <span className="arrow">Follow the money</span>
          </a>
        </div>
      </section>

      {/* ───────── token ───────── */}
      <section className="sec wrap" aria-labelledby="tok-h">
        <div className="tok" data-reveal="">
          <Interference className="tok-field" fade="panel" seed={5} px={7} gain={1.1} speed={0.6} sources={[[0.62, 0.2], [0.9, 0.8]]} waves={40} />
          <div className="tok-head">
            <div>
              <p className="sx-k">
                <span className="sx-n">10</span>
                <Scramble text="The token" />
              </p>
              <h2 id="tok-h" className="tok-t">
                {BRAND.tickerTag}
              </h2>
            </div>
            <p className="tok-lede">
              Stake it from inside the account: each tier cuts fees and unlocks more. Stakers share 30% of protocol fees in HYPE, and 50%
              of fees buy {BRAND.tickerTag} back and burn it. It trades on {BRAND.launchpad.name}, paired with HYPE; the account works fully
              without it.
            </p>
          </div>
          <ol className="tiers">
            {tiers.map((t, i) => (
              <li key={t.n} className={i === 2 ? "is-top" : undefined}>
                <span className="tier-k">{t.n}</span>
                <strong className="tier-n">{t.stake}</strong>
                <span className="tier-k">{BRAND.tickerTag} staked</span>
                <Cells n={t.cells} />
                <p>{t.gets}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* ───────── faq ───────── */}
      <section className="sec wrap faq-sec" aria-labelledby="faq-h">
        <Head id="faq-h" n="11" label="FAQ" a="What people" b="ask first." />
        <div className="faq" data-reveal="">
          {FAQ.map(([q, a], i) => (
            <details key={q}>
              <summary>
                <span className="faq-n">{String(i + 1).padStart(2, "0")}</span>
                <span className="faq-q">{q}</span>
                <span className="faq-x" aria-hidden="true" />
              </summary>
              <p>{a}</p>
            </details>
          ))}
        </div>
      </section>

      {/* ───────── close ───────── */}
      <section className="cl" aria-labelledby="close-h">
        <div className="wrap cl-in" data-reveal="">
          <h2 id="close-h" className="cl-h">
            <Split text="Move what" />
            <span className="sx-b">
              {" "}
              <Split text="you plan to keep." delay={160} />
            </span>
          </h2>
          <div className="cl-row">
            <p className="cl-p">Opening an account costs nothing up front. Each transaction pays its own gas and a small fee, in HYPE.</p>
            <div className="ctas">
              <a className="bx bx-solid" href="/account">
                Open a {BRAND.accountName}
                <span aria-hidden="true">→</span>
              </a>
              <a className="bx" href="/scanner">
                Check a wallet first
              </a>
            </div>
          </div>
        </div>
        <Interference className="cl-field" fade="band" seed={8} px={6} />
      </section>
    </div>
  );
}
