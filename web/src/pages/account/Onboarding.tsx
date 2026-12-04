import { useMemo, useState, type FormEvent } from "react";
import { newMnemonic, isValidMnemonic } from "@sdk/seed.js";
import { BRAND } from "../../brand";
import { OPEN_ELSEWHERE, useAccount, useOpenElsewhere } from "../../state";
import { errMsg } from "../../lib/format";
import { PBKDF2_ITERATIONS, vaultCreatedAt } from "../../lib/vault";
import { ErrorLine, Field, Notice } from "../../components/ui";

const MIN_PASS = 10;

export function Onboarding() {
  const [mode, setMode] = useState<"choose" | "create" | "import">("choose");
  if (mode === "create") return <CreateFlow onCancel={() => setMode("choose")} />;
  if (mode === "import") return <ImportFlow onCancel={() => setMode("choose")} />;
  return (
    <div className="onboard">
      <section className="onboard-choice" aria-labelledby="ob-new">
        <h2 id="ob-new">New here</h2>
        <ol className="onboard-steps">
          <li>
            <span>
              <strong>Write down 24 words.</strong> They are the account. Paper, in order, never a screenshot.
            </span>
          </li>
          <li>
            <span>
              <strong>Confirm three of them.</strong> A quick check that the copy is right.
            </span>
          </li>
          <li>
            <span>
              <strong>Pick a passphrase.</strong> It locks the words in this browser so you can unlock in a second next time.
            </span>
          </li>
        </ol>
        <button className="btn btn-primary btn-lg" type="button" onClick={() => setMode("create")}>
          Create a {BRAND.accountName}
        </button>
      </section>
      <section className="onboard-choice" aria-labelledby="ob-import">
        <h2 id="ob-import">Already have 24 words</h2>
        <p>Restore the same address, keys and sealed-message key on this browser.</p>
        <ul className="onboard-facts">
          <li>Free: nothing is sent on-chain until you make a transaction.</li>
          <li>Your words never leave this browser; they are stored encrypted.</li>
          <li>Keys already used on-chain are read back and skipped.</li>
        </ul>
        <button className="btn" type="button" onClick={() => setMode("import")}>
          Import a recovery phrase
        </button>
      </section>
    </div>
  );
}

function pickPositions(n: number, k: number): number[] {
  const s = new Set<number>();
  const r = new Uint32Array(16);
  while (s.size < k) {
    crypto.getRandomValues(r);
    for (const v of r) {
      if (s.size < k) s.add(v % n);
    }
  }
  return [...s].sort((a, b) => a - b);
}

function CreateFlow({ onCancel }: { onCancel: () => void }) {
  const phrase = useMemo(() => newMnemonic(), []);
  const words = phrase.split(" ");
  const positions = useMemo(() => pickPositions(words.length, 3), [words.length]);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [ack, setAck] = useState(false);
  const [answers, setAnswers] = useState<string[]>(["", "", ""]);
  const [quizErr, setQuizErr] = useState<string>();

  const checkQuiz = (e: FormEvent) => {
    e.preventDefault();
    const ok = positions.every((p, i) => answers[i].trim().toLowerCase() === words[p]);
    if (!ok) {
      setQuizErr("At least one word does not match. Check your written copy; the numbers are word positions.");
      return;
    }
    setQuizErr(undefined);
    setStep(3);
  };

  return (
    <div className="flow">
      <ol className="flow-steps" aria-label="Progress">
        {["Write down the phrase", "Confirm three words", "Set a passphrase"].map((t, i) => (
          <li key={t} aria-current={step === i + 1 ? "step" : undefined} className={step > i + 1 ? "is-past" : undefined}>
            {t}
          </li>
        ))}
      </ol>

      {step === 1 && (
        <div className="flow-body">
          <Notice kind="warn" title="These 24 words are the account">
            <p>
              Anyone who has them controls the account. Write them on paper, in order. Do not screenshot them or paste them
              into a chat or a cloud note.
            </p>
          </Notice>
          <ol className="phrase" aria-label="Recovery phrase">
            {words.map((w, i) => (
              <li key={i}>
                <span className="phrase-n mono">{i + 1}</span>
                <span className="phrase-w mono">{w}</span>
              </li>
            ))}
          </ol>
          <label className="toggle">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />I wrote all 24 words down, in
            order.
          </label>
          <div className="actions">
            <button className="btn btn-primary" type="button" disabled={!ack} onClick={() => setStep(2)}>
              Continue
            </button>
            <button className="btn-text" type="button" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {step === 2 && (
        <form className="flow-body" onSubmit={checkQuiz}>
          <p>Type the words at these positions from your written copy.</p>
          <div className="quiz">
            {positions.map((p, i) => (
              <Field key={p} label={`Word ${p + 1}`} htmlFor={`quiz-${p}`}>
                <input
                  id={`quiz-${p}`}
                  className="input mono"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={answers[i]}
                  onChange={(e) => setAnswers((a) => a.map((x, j) => (j === i ? e.target.value : x)))}
                />
              </Field>
            ))}
          </div>
          {quizErr && <ErrorLine error={quizErr} />}
          <div className="actions">
            <button className="btn btn-primary" type="submit">
              Confirm words
            </button>
            <button className="btn-text" type="button" onClick={() => setStep(1)}>
              Show the phrase again
            </button>
          </div>
        </form>
      )}

      {step === 3 && <PassphraseForm phrase={phrase} generated submitLabel="Encrypt and create account" />}
    </div>
  );
}

function ImportFlow({ onCancel }: { onCancel: () => void }) {
  const [text, setText] = useState("");
  const [ok, setOk] = useState<string>();
  const [err, setErr] = useState<string>();
  const normalized = text.trim().toLowerCase().split(/\s+/).join(" ");

  if (ok) return <PassphraseForm phrase={ok} generated={false} submitLabel="Encrypt and import" />;
  return (
    <form
      className="flow-body"
      onSubmit={(e) => {
        e.preventDefault();
        if (!isValidMnemonic(normalized)) {
          setErr("That is not a valid BIP-39 phrase. Check spelling, word count and order.");
          return;
        }
        setErr(undefined);
        setOk(normalized);
      }}
    >
      <Field label="Recovery phrase" htmlFor="import-phrase" hint="24 words separated by spaces. It stays in this browser.">
        <textarea
          id="import-phrase"
          className="input mono"
          rows={4}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      {err && <ErrorLine error={err} />}
      <div className="actions">
        <button className="btn btn-primary" type="submit" disabled={!normalized}>
          Check phrase
        </button>
        <button className="btn-text" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <Notice kind="info">
        <p>
          Using this phrase in two browsers at the same time can reuse a one-time key, which can let someone forge a
          signature. Use one device at a time.
        </p>
      </Notice>
    </form>
  );
}

function PassphraseForm({ phrase, generated, submitLabel }: { phrase: string; generated: boolean; submitLabel: string }) {
  const { create } = useAccount();
  const [p1, setP1] = useState("");
  const [p2, setP2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const tooShort = p1.length < MIN_PASS;
  const mismatch = p2.length > 0 && p1 !== p2;

  return (
    <form
      className="flow-body"
      onSubmit={async (e) => {
        e.preventDefault();
        if (tooShort || p1 !== p2) return;
        setBusy(true);
        setErr(undefined);
        try {
          await create(phrase, p1, generated);
        } catch (e) {
          setErr(errMsg(e));
          setBusy(false);
        }
      }}
    >
      <p>
        The passphrase encrypts your phrase in this browser (AES-GCM, key from PBKDF2-SHA256 with{" "}
        {PBKDF2_ITERATIONS.toLocaleString("en-US")} iterations). It is not a recovery method: if you forget it, restore from
        the 24 words.
      </p>
      <Field label="Passphrase" htmlFor="pass-1" hint={`At least ${MIN_PASS} characters.`}>
        <input id="pass-1" type="password" className="input" autoComplete="new-password" value={p1} onChange={(e) => setP1(e.target.value)} />
      </Field>
      <Field label="Repeat passphrase" htmlFor="pass-2">
        <input
          id="pass-2"
          type="password"
          className="input"
          autoComplete="new-password"
          value={p2}
          onChange={(e) => setP2(e.target.value)}
          aria-invalid={mismatch}
        />
      </Field>
      {mismatch && <p className="val-error">The passphrases do not match.</p>}
      {err && <ErrorLine error={err} />}
      <div className="actions">
        <button className="btn btn-primary" type="submit" disabled={busy || tooShort || p1 !== p2}>
          {busy ? "Encrypting" : submitLabel}
        </button>
      </div>
    </form>
  );
}

export function UnlockForm() {
  const { unlock, forget } = useAccount();
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [forgetting, setForgetting] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const created = vaultCreatedAt();
  const elsewhere = useOpenElsewhere();

  return (
    <div className="flow">
      <form
        className="flow-body"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(undefined);
          try {
            await unlock(pass);
          } catch (e) {
            setErr(errMsg(e));
            setBusy(false);
          }
        }}
      >
        <h2>Enter your passphrase</h2>
        {created && <p className="muted">Saved in this browser on {new Date(created).toLocaleDateString()}.</p>}
        <Field label="Passphrase" htmlFor="unlock-pass">
          <input
            id="unlock-pass"
            type="password"
            className="input"
            autoComplete="current-password"
            autoFocus
            value={pass}
            onChange={(e) => setPass(e.target.value)}
          />
        </Field>
        {elsewhere && !busy && (
          <Notice kind="warn" title="Open in another tab">
            This account is unlocked in another tab of this browser. Use that tab, or lock it there first, then unlock
            here.
          </Notice>
        )}
        {err && !(elsewhere && err === OPEN_ELSEWHERE) && <ErrorLine error={err} />}
        <div className="actions">
          <button className="btn btn-primary" type="submit" disabled={busy || !pass}>
            {busy ? "Unlocking" : "Unlock"}
          </button>
          <button className="btn-text" type="button" onClick={() => setForgetting((f) => !f)}>
            Remove from this browser
          </button>
        </div>
      </form>
      {forgetting && (
        <div className="danger">
          <p>
            This deletes the encrypted phrase from this browser. The account and its funds stay on-chain; you need your 24
            words to get back in. Type <strong>remove</strong> to confirm.
          </p>
          <div className="inline-form">
            <label htmlFor="forget-confirm" className="sr-only">
              Type remove to confirm
            </label>
            <input id="forget-confirm" className="input" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} />
            <button className="btn btn-alarm" type="button" disabled={confirmText !== "remove"} onClick={forget}>
              Remove saved phrase
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
