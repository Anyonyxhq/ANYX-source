/**
 * The plain-language half of the Lifeboat page: a simulation of Q-Day, what the Lifeboat does for a user, a
 * step-by-step guide, what it can and cannot do, and questions people ask.
 */
import { useEffect, useState } from "react";
import { BRAND } from "../brand";
import { Notice, Section } from "../components/ui";

const DEMO_TOKENS = [
  { symbol: "USDC", amount: "1,250.00" },
  { symbol: "WHYPE", amount: "40.00" },
  { symbol: BRAND.ticker, amount: "120,000" },
];
const MOVE_MS = 700;

const PHASES = [
  {
    label: "Today",
    text: "Your tokens stay in your wallet and you use it as usual. The Lifeboat only watches the bait: 1.5 HYPE at an address nobody has the key to.",
  },
  {
    label: "The break",
    text: "Someone with a quantum computer takes the bait's HYPE. Nobody holds that key, so this is public proof that wallet keys like yours can now be broken.",
  },
  {
    label: "Alarm",
    text: "The Lifeboat sees the HYPE missing in the same block and locks Q-Day in for good. Sending the HYPE back cannot undo it.",
  },
  {
    label: "Evacuation",
    text: `Our relayer, or anyone at all, calls the Lifeboat. Every covered token moves from your wallet to your ${BRAND.accountName}, and nowhere else.`,
  },
  {
    label: "Safe",
    text: `Your tokens are in your ${BRAND.accountName}, which signs with hash-based keys a quantum computer cannot forge. Open it and carry on.`,
  },
];

/** An animated walk through Q-Day with example balances. Nothing is sent. */
export function LifeboatDemo() {
  const [phase, setPhase] = useState(0);
  const [moved, setMoved] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (phase < 3) return setMoved(0);
    if (phase > 3) return setMoved(DEMO_TOKENS.length);
    setMoved(0);
    let i = 0;
    const id = setInterval(() => {
      i += 1;
      setMoved(i);
      if (i >= DEMO_TOKENS.length) clearInterval(id);
    }, MOVE_MS);
    return () => clearInterval(id);
  }, [phase]);

  useEffect(() => {
    if (!playing) return;
    if (phase >= PHASES.length - 1) return setPlaying(false);
    const id = setTimeout(() => setPhase((p) => p + 1), phase === 3 ? MOVE_MS * DEMO_TOKENS.length + 700 : 2600);
    return () => clearTimeout(id);
  }, [playing, phase]);

  const play = () => {
    if (phase >= PHASES.length - 1) setPhase(0);
    setPlaying(true);
  };
  const jump = (i: number) => {
    setPlaying(false);
    setPhase(i);
  };
  const broken = phase >= 1;
  const latched = phase >= 2;
  const moving = phase === 3 && moved < DEMO_TOKENS.length;
  const inWallet = DEMO_TOKENS.slice(moved);
  const inAccount = DEMO_TOKENS.slice(0, moved);

  return (
    <figure className={`lb-demo${moving ? " is-moving" : ""}`}>
      <div className="lb-stage">
        <div className="lb-node">
          <h3>Your wallet</h3>
          <p className="lb-node-sub">MetaMask, Rabby or any other</p>
          <ul className="lb-tokens">
            {inWallet.map((t) => (
              <li key={t.symbol}>
                <span>{t.symbol}</span>
                <span>{t.amount}</span>
              </li>
            ))}
            {inWallet.length === 0 && <li className="lb-empty">Empty: everything moved out</li>}
          </ul>
        </div>

        <div className="lb-mid">
          <div className={`lb-bait${broken ? " is-alarm" : ""}`}>
            <span className="lb-bait-k">The bait</span>
            <b>{broken ? "0" : "1.5"} HYPE</b>
            <span className="lb-bait-state">{latched ? "Q-Day locked in" : broken ? "HYPE gone" : "Armed: watching"}</span>
          </div>
          <div className="lb-track" aria-hidden="true">
            <span />
          </div>
          <span className="lb-arrow" aria-hidden="true">
            {latched ? "Moving to your account" : "Nothing moves"}
          </span>
        </div>

        <div className={`lb-node${phase === PHASES.length - 1 ? " is-safe" : ""}`}>
          <h3>Your {BRAND.accountName}</h3>
          <p className="lb-node-sub">Quantum-safe signatures</p>
          <ul className="lb-tokens lb-tokens-in">
            {inAccount.map((t) => (
              <li key={t.symbol}>
                <span>{t.symbol}</span>
                <span>{t.amount}</span>
              </li>
            ))}
            {inAccount.length === 0 && <li className="lb-empty">Waiting: nothing arrives before Q-Day</li>}
          </ul>
        </div>
      </div>

      <ol className="lb-phases" aria-label="Simulation steps">
        {PHASES.map((p, i) => (
          <li key={p.label} className={i < phase ? "is-past" : undefined}>
            <button type="button" aria-current={i === phase ? "step" : undefined} onClick={() => jump(i)}>
              <span className="lb-phase-n">{String(i + 1).padStart(2, "0")}</span> {p.label}
            </button>
          </li>
        ))}
      </ol>
      <p className="lb-caption" aria-live="polite">
        {PHASES[phase].text}
      </p>
      <div className="lb-controls">
        <button type="button" className="btn btn-primary" onClick={play} disabled={playing}>
          {playing ? "Playing" : phase >= PHASES.length - 1 ? "Play again" : phase === 0 ? "Play the simulation" : "Continue"}
        </button>
        <button type="button" className="btn" onClick={() => jump(0)} disabled={phase === 0 && !playing}>
          Reset
        </button>
      </div>
      <figcaption>A simulation with example balances. Nothing is sent and no wallet is touched.</figcaption>
    </figure>
  );
}

export function PlainWords() {
  return (
    <Section id="plain" title="In plain words">
      <dl className="lb-terms">
        <dt>Your wallet</dt>
        <dd>A house with an old kind of lock. It is fine today, but a quantum computer could one day pick that lock.</dd>
        <dt>Your {BRAND.accountName}</dt>
        <dd>A safe with a new kind of lock that quantum computers cannot pick.</dd>
        <dt>The bait</dt>
        <dd>
          A box holding 1.5 HYPE, locked with the old lock, and nobody has its key. If it is ever opened, the old locks are
          broken. That is the alarm.
        </dd>
        <dt>The Lifeboat</dt>
        <dd>
          A moving crew you book today. When the alarm goes off, it moves your things from the house to your safe, and only
          to your safe.
        </dd>
      </dl>
    </Section>
  );
}

export function WhatYouGet() {
  return (
    <Section id="why" title="What you get">
      <div className="panel-stack">
        <ul className="lb-gets">
          <li>
            <strong>Keep your wallet</strong>
            <span>Nothing to migrate today. Your tokens stay where they are, and you trade, send and connect to apps as usual.</span>
          </li>
          <li>
            <strong>Covered while you sleep</strong>
            <span>You do not need to be online or follow the news. The move happens on its own.</span>
          </li>
          <li>
            <strong>No guessing</strong>
            <span>It ignores rumours and headlines. It acts only on proof on the chain, and in the same block.</span>
          </li>
          <li>
            <strong>Ahead of the rush</strong>
            <span>On Q-Day everyone tries to move at once. Your wallet is already on the list when it starts.</span>
          </li>
          <li>
            <strong>Only ever to you</strong>
            <span>Tokens can go to your own {BRAND.accountName} and nowhere else. Not even {BRAND.name} can redirect them.</span>
          </li>
          <li>
            <strong>Free</strong>
            <span>No fee and no subscription. Signing up costs a little network gas, once.</span>
          </li>
        </ul>
        <Notice kind="warn" title="A head start, not a guarantee">
          Whoever breaks your own wallet's key first can still move its funds directly, before the alarm goes off. The
          Lifeboat moves your tokens at the first public sign of a break. For funds you want fully safe from quantum
          computers, keep them in your {BRAND.accountName}.
        </Notice>
      </div>
    </Section>
  );
}

export function StepByStep() {
  return (
    <Section id="steps" title="Step by step" aside={<p>About two minutes, and two or three confirmations in your wallet.</p>}>
      <ol className="docs-steps lb-steps">
        <li>
          <strong>Have a {BRAND.accountName}.</strong> It is free.{" "}
          <a className="link-arrow" href="/account">
            Create or open yours
          </a>{" "}
          and copy its address. If it is open in this browser, the form below fills it in for you.
        </li>
        <li>
          <strong>Connect the wallet you want to protect</strong> with the button below. It needs a little HYPE for gas: well
          under 0.01 HYPE covers signing up.
        </li>
        <li>
          <strong>Set your haven:</strong> the address of your {BRAND.accountName}. Anything else is refused, so a typo cannot
          send your tokens to a stranger.
        </li>
        <li>
          <strong>Tick the tokens to cover.</strong> Tokens you hold are ticked for you. Plain HYPE cannot be covered as it
          is: wrap some into WHYPE with one click in the form. It unwraps 1:1 any time.
        </li>
        <li>
          <strong>Press Approve and register.</strong> Your wallet asks you to confirm once per token, then once more to sign
          up.
        </li>
        <li>
          <strong>Done.</strong> The form shows “On board”. Keep using your wallet as before. Tokens of a covered kind that
          you receive later are covered too.
        </li>
      </ol>
    </Section>
  );
}

export function SafeByDesign() {
  return (
    <Section id="safety" title="Safe by design">
      <div className="lb-cancant">
        <div>
          <h3 className="lb-can-h">The Lifeboat can</h3>
          <ul className="lb-can">
            <li>Move your covered tokens to your {BRAND.accountName} once Q-Day is proven</li>
            <li>Let you move them yourself at any time with “Evacuate now”</li>
            <li>Let you add tokens, change your haven (after a 3-day wait) or leave</li>
          </ul>
        </div>
        <div>
          <h3 className="lb-cannot-h">The Lifeboat cannot</h3>
          <ul className="lb-cannot">
            <li>Send your tokens anywhere except your own haven</li>
            <li>Move anything before Q-Day unless you ask it to</li>
            <li>Be paused, changed or upgraded by anyone, {BRAND.name} included</li>
            <li>Charge a fee</li>
          </ul>
        </div>
      </div>
    </Section>
  );
}

const FAQ: { q: string; a: string }[] = [
  {
    q: "Do my tokens leave my wallet when I sign up?",
    a: "No. Nothing moves until Q-Day, unless you press “Evacuate now” yourself. You keep full use of your wallet.",
  },
  {
    q: "Can I still trade, send or spend my tokens?",
    a: "Yes, exactly as before. On Q-Day the Lifeboat moves whatever of the covered tokens is in the wallet at that moment.",
  },
  {
    q: "What does it cost?",
    a: "There is no fee. You pay network gas once to approve each token and to sign up, which is well under 0.01 HYPE.",
  },
  {
    q: `Can ${BRAND.name} or anyone else take my tokens?`,
    a: `No. The contract has no owner and cannot be upgraded. It can only send your tokens to the ${BRAND.accountName} you chose, and changing that choice takes 3 days.`,
  },
  {
    q: "What exactly is the bait?",
    a: "An address holding 1.5 HYPE whose private key was never created. The only way to move that HYPE is to break the kind of key every ordinary wallet uses. If it moves, that is the proof.",
  },
  {
    q: "What if someone steals my own wallet's key first?",
    a: "Then they can move your tokens before the alarm, and the Lifeboat cannot stop that. It is a head start, not a guarantee. They also cannot point your Lifeboat at themselves, because a haven change waits 3 days and is blocked after Q-Day.",
  },
  {
    q: `I don't have a ${BRAND.accountName} yet.`,
    a: `Create one for free on the account page, then come back. Your ${BRAND.accountName} is where your tokens land, so you need it first.`,
  },
  {
    q: "Why can't I cover plain HYPE?",
    a: "Plain HYPE cannot be approved to a contract. Wrap it into WHYPE in the form: it is the same HYPE in token form, and it unwraps 1:1 at any time.",
  },
  {
    q: "What about tokens I receive later?",
    a: "Tokens of a kind you already cover are covered automatically, because the approval has no limit. For a new kind of token, use “Cover more tokens”.",
  },
  {
    q: "What if your relayer is down on Q-Day?",
    a: "Anyone can trigger the evacuation, not just us. The watcher is open source, and you can always press “Evacuate now” yourself.",
  },
  {
    q: "How do I leave?",
    a: "Press “Leave the lifeboat” in the form. Then revoke the token approvals in your wallet or with a revoke tool if you like.",
  },
  {
    q: "Has the contract been audited?",
    a: "Not yet. The source is public, it has no owner and no fee, and it is covered by automated tests, including runs on a copy of the live chain. Use it with that in mind.",
  },
];

export function LifeboatFaq() {
  return (
    <Section id="faq" title="Questions">
      <div className="lb-faq">
        {FAQ.map((f) => (
          <details key={f.q}>
            <summary>{f.q}</summary>
            <p>{f.a}</p>
          </details>
        ))}
        <p className="lb-faq-more">
          <a className="link-arrow" href="/docs#lifeboat">
            The technical details are in the Docs
          </a>
        </p>
      </div>
    </Section>
  );
}
