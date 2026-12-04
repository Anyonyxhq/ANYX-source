import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { hexToBytes, keccak256, toBytes } from "viem";
import { digits, LEN, SIG_BYTES, W_MAX } from "@sdk/qwots.js";
import { publicClient } from "../lib/clients";
import { fmtUsd } from "../lib/format";
import { useInView } from "../motion/reveal";
import { reducedMotion } from "../motion/motion";

const KEYS = 1024;
const pad4 = (n: number) => String(n).padStart(4, "0");
const short = (h: string, a = 10, b = 8) => `${h.slice(0, a)}…${h.slice(-b)}`;

/* A fixed demo seed: the digits are real QWOTS digits, the keys are not anyone's. */
const DEMO_SEED = hexToBytes(keccak256(toBytes("ANYONYX/demo/pubSeed")));

/**
 * The account at work: type a message and see the 67 base-16 digits a QWOTS one-time signature reveals for it, computed
 * in this browser with the same code the account uses. "Sign" spends the key: the counter moves on and that key is
 * retired for good.
 */
export function SignDemo() {
  const [text, setText] = useState("Send 1.5 HYPE to 0x91ab…3f0c");
  const [leaf, setLeaf] = useState(7);
  const [flash, setFlash] = useState(0);
  const msg = useMemo(() => toBytes(text), [text]);
  const d = useMemo(() => digits(DEMO_SEED, leaf, msg), [leaf, msg]);
  const digest = useMemo(() => keccak256(msg), [msg]);

  const sign = () => {
    setLeaf((l) => (l + 1) % KEYS);
    setFlash((f) => f + 1);
  };

  return (
    <div className="sd" role="group" aria-label="Signature demo">
      <div className="sd-top">
        <span className="sd-dot" aria-hidden="true" />
        <span>One-time signature</span>
        <span className="sd-top-r">QWOTS · keccak-256</span>
      </div>
      <label className="sd-l" htmlFor="sd-msg">
        Message to sign
      </label>
      <input
        id="sd-msg"
        className="sd-in"
        value={text}
        maxLength={64}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setText(e.target.value)}
      />
      <div className="sd-chains" aria-hidden="true">
        {d.map((v, i) => (
          <span key={i} className={i >= 64 ? "is-ck" : undefined} style={{ "--v": v / W_MAX } as CSSProperties}>
            <i />
          </span>
        ))}
      </div>
      <div className="sd-axis" aria-hidden="true">
        <span>chain 1</span>
        <span>64 message chains · 3 checksum</span>
        <span>{LEN}</span>
      </div>
      <dl className="sd-rows">
        <div>
          <dt>Digest</dt>
          <dd>{short(digest, 12, 10)}</dd>
        </div>
        <div>
          <dt>Signature</dt>
          <dd>
            {LEN} × 32 bytes = {SIG_BYTES.toLocaleString("en-US")} B
          </dd>
        </div>
        <div>
          <dt>Key</dt>
          <dd>
            #{pad4(leaf)} of {KEYS.toLocaleString("en-US")}
          </dd>
        </div>
      </dl>
      <div className="sd-foot">
        <button type="button" className="sd-btn" onClick={sign}>
          Sign it
          <span aria-hidden="true">→</span>
        </button>
        <p className="sd-msg" key={flash} aria-live="polite">
          {flash ? (
            <>
              Key #{pad4((leaf + KEYS - 1) % KEYS)} retired. It can never sign again.
            </>
          ) : (
            <>Type anything: every letter changes every chain.</>
          )}
        </p>
      </div>
      <p className="sd-cap">
        Real one-time signature digits for your text, computed in this browser by the account's own code. Each column is a hash chain;
        the signature opens it at that height. Demo keys only.
      </p>
    </div>
  );
}

/* ───────── run the attack ───────── */

const EC_PUB = "0x04" + keccak256(toBytes("demo/ec/x")).slice(2) + keccak256(toBytes("demo/ec/y")).slice(2);
const EC_PRIV = keccak256(toBytes("demo/ec/priv"));
const Q_ROOT = keccak256(toBytes("demo/qwots/root"));

const EC_STEPS = ["Reading the public key from the chain", "Shor's algorithm: finding the period", "Period found: solving the discrete log", "Private key rebuilt"];
const Q_STEPS = ["Reading the public key from the chain", "Shor's algorithm: looking for a group to attack", "keccak-256 has no group structure", "Best known attack: brute force, about 2¹²⁸ tries"];

/**
 * An illustration of Shor's algorithm against both kinds of key. Nothing quantum runs here; the left side shows what a
 * large enough machine would do to an elliptic-curve key, the right side why a hash-based key has nothing to give.
 */
export function AttackDemo() {
  const [step, setStep] = useState(-1);
  const timer = useRef<number>(0);
  const run = () => {
    window.clearInterval(timer.current);
    setStep(0);
    let s = 0;
    timer.current = window.setInterval(
      () => {
        s += 1;
        setStep(s);
        if (s >= 3) window.clearInterval(timer.current);
      },
      reducedMotion() ? 200 : 900,
    );
  };
  useEffect(() => () => window.clearInterval(timer.current), []);
  const done = step >= 3;

  return (
    <div className="atk">
      <div className={`atk-col is-ec ${done ? "is-done" : ""}`}>
        <div className="atk-h">
          <span>Normal wallet</span>
          <span>secp256k1</span>
        </div>
        <p className="atk-k">Public key, on-chain since the first send</p>
        <p className="atk-hex">{EC_PUB.slice(0, 66)}</p>
        <ol className="atk-log">
          {EC_STEPS.map((s, i) => (
            <li key={s} className={step >= i ? "is-on" : undefined}>
              {s}
            </li>
          ))}
        </ol>
        <div className="atk-out" aria-live="polite">
          <span className="atk-k">Private key</span>
          <span className="atk-val">{done ? EC_PRIV : step >= 0 ? scramble(66, step) : "–"}</span>
          {done && <span className="atk-badge is-bad">Recovered</span>}
        </div>
      </div>
      <div className={`atk-col is-q ${done ? "is-done" : ""}`}>
        <div className="atk-h">
          <span>Quantum Account</span>
          <span>hash-based</span>
        </div>
        <p className="atk-k">Public key: a hash of 1,024 one-time keys</p>
        <p className="atk-hex">{Q_ROOT}</p>
        <ol className="atk-log">
          {Q_STEPS.map((s, i) => (
            <li key={s} className={step >= i ? "is-on" : undefined}>
              {s}
            </li>
          ))}
        </ol>
        <div className="atk-out" aria-live="polite">
          <span className="atk-k">Private key</span>
          <span className="atk-val">{done ? "Nothing to rebuild" : step >= 0 ? "searching…" : "–"}</span>
          {done && <span className="atk-badge is-ok">Safe</span>}
        </div>
      </div>
      <div className="atk-bar">
        <button type="button" className="sd-btn" onClick={run}>
          {step < 0 ? "Run the attack" : "Run it again"}
          <span aria-hidden="true">→</span>
        </button>
        <p>Illustration. No quantum computer runs here: the left side shows what Shor's algorithm would do to an elliptic-curve key.</p>
      </div>
    </div>
  );
}

function scramble(n: number, seed: number) {
  const hex = "0123456789abcdef";
  let s = "0x";
  for (let i = 2; i < n; i++) s += (i * 7 + seed * 13) % 5 === 0 ? hex[(i * 31 + seed * 17) % 16] : "·";
  return s;
}

/* ───────── live bar ───────── */

/** The latest Elysium block, read every few seconds while on screen. */
export function useBlock(on: boolean) {
  const [n, setN] = useState<bigint>();
  useEffect(() => {
    if (!on) return;
    let stop = false;
    const tick = async () => {
      if (document.hidden) return;
      try {
        const b = await publicClient.getBlockNumber({ cacheTime: 0 });
        if (!stop) setN(b);
      } catch {
        /* the bar keeps the last value */
      }
    };
    void tick();
    const t = window.setInterval(tick, 2500);
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [on]);
  return n;
}

export function LiveBar({ cells }: { cells: { k: string; v: string; tone?: "ok" | "bad" | "accent" }[] }) {
  const [ref, inView] = useInView<HTMLDivElement>("0px");
  const block = useBlock(inView);
  return (
    <div className="lb" ref={ref}>
      <div className="wrap lb-in">
        <div className="lb-cell">
          <span className="lb-k">
            <span className="live-dot" aria-hidden="true" />
            Elysium block
          </span>
          <span className="lb-v" key={block?.toString()}>
            {block ? block.toLocaleString("en-US") : "reading…"}
          </span>
        </div>
        {cells.map((c) => (
          <div className="lb-cell" key={c.k}>
            <span className="lb-k">{c.k}</span>
            <span className={`lb-v ${c.tone ? `is-${c.tone}` : ""}`}>{c.v}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ───────── token table ───────── */

export function TokenTable({ rows }: { rows: { symbol: string; name: string; marketCapUsd: number; holders: number; exposedPct: number }[] }) {
  const [ref, inView] = useInView<HTMLDivElement>();
  return (
    <div className={`tt ${inView ? "is-in" : ""}`} ref={ref}>
      <table>
        <caption className="sr-only">Largest tokens and the share of their value behind exposed keys</caption>
        <thead>
          <tr>
            <th scope="col">Token</th>
            <th scope="col" className="num">
              Market cap
            </th>
            <th scope="col" className="num tt-hide">
              Holders
            </th>
            <th scope="col">Behind exposed keys</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.symbol + i} style={{ "--i": i } as CSSProperties}>
              <th scope="row">
                <span className="tt-sym">{r.symbol}</span>
                <span className="tt-name">{r.name}</span>
              </th>
              <td className="num">{fmtUsd(r.marketCapUsd)}</td>
              <td className="num tt-hide">{r.holders.toLocaleString("en-US")}</td>
              <td>
                <span className="tt-bar">
                  <i style={{ width: `${Math.min(100, r.exposedPct)}%` }} />
                </span>
                <span className="tt-pct">{r.exposedPct.toFixed(1)}%</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

