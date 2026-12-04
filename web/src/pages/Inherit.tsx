import { useEffect, useMemo, useState, type FormEvent } from "react";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { QuantumWallet } from "@sdk/account.js";
import { HEIR_EPOCH_BASE } from "@sdk/extras.js";
import { isValidMnemonic, masterFromMnemonic, newMnemonic } from "@sdk/seed.js";
import { generateTree, importLeaves, rootOf, toHex } from "@sdk/qwots.js";
import { quantumAccountAbi, quantumInheritanceAbi } from "@sdk/abi.js";
import { BRAND } from "../brand";
import { DEPLOYMENT } from "../config";
import { publicClient } from "../lib/clients";
import { keyStore, tabLock } from "../lib/keystore";
import { ensureTree, treeCacheKey, TREE_HEIGHT, KEYS_PER_TREE } from "../lib/trees";
import { useAsync } from "../lib/hooks";
import { useWalletTx } from "../lib/useWalletTx";
import { DAY, readPlan } from "../lib/inheritance";
import { errMsg, fmtDate, fmtDuration, fmtHype, short } from "../lib/format";
import { Addr, ComingSoon, CopyButton, ErrorLine, Field, Loading, Notice, Progress, Readout, Section } from "../components/ui";
import { GasWalletBar, TxState } from "../components/GasWallet";
import { readAccount } from "./account/data";
import { OpProvider, OpStatus } from "./account/ops";
import { SendPanel } from "./account/actions/Send";
import { GuardiansPanel } from "./account/actions/Keys";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const normalize = (s: string) => s.trim().toLowerCase().split(/\s+/).join(" ");

/** Heir tree #index of `m`, built in the worker and cached (public leaves only). */
async function heirKey(m: Uint8Array, index: number, onProgress?: (d: number, t: number) => void) {
  await ensureTree(keyStore, m, HEIR_EPOCH_BASE + index, onProgress);
  const leaves = keyStore.get(treeCacheKey(m, HEIR_EPOCH_BASE + index));
  const t = generateTree(m, HEIR_EPOCH_BASE + index, TREE_HEIGHT, { leaves: leaves ? importLeaves(leaves) : undefined });
  return { root: toHex(rootOf(t)), seed: toHex(t.pubSeed) };
}

export default function Inherit() {
  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">Inherit a {BRAND.accountName}</h1>
        <p className="lede">
          For heirs. If someone named you in their inheritance plan and their account has been inactive for the period they
          chose, you can start the hand-over here, finish it after a 3-day delay, and then use the account with your own
          heir words. No elliptic-curve key is involved at any step; a browser wallet only pays gas.
        </p>
      </header>
      <Prepare />
      {DEPLOYMENT.inheritance ? (
        <Claim module={DEPLOYMENT.inheritance} />
      ) : (
        <Section id="claim" title="Claim an account">
          <ComingSoon what="Inheritance" />
        </Section>
      )}
    </>
  );
}

/** The heir creates their key and sends its root and public seed to the owner. */
function Prepare() {
  const [phrase, setPhrase] = useState<string>();
  const [key, setKey] = useState<{ root: Hex; seed: Hex }>();
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [err, setErr] = useState<string>();
  const run = async () => {
    setErr(undefined);
    setKey(undefined);
    const words = newMnemonic();
    setPhrase(words);
    const m = masterFromMnemonic(words);
    try {
      setKey(await heirKey(m, 0, (done, total) => setProgress({ done, total })));
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      m.fill(0);
      setProgress(undefined);
    }
  };
  return (
    <Section id="prepare" title="Give someone your heir key" aside={<p>Optional. The owner can also create heir words for you on their Account page.</p>}>
      <div className="panel-stack">
        <p>
          Creates 24 words that only you keep. The owner needs just the two public values below to name you as heir. Use a
          fresh set of words for every plan: an heir key must never sign for anything else.
        </p>
        <button type="button" className="btn btn-fit" onClick={run} disabled={!!progress}>
          {phrase ? "Create different words" : "Create my heir words"}
        </button>
        {progress && <Progress done={progress.done} total={progress.total} label="Building your heir key tree" />}
        {err && <ErrorLine error={err} />}
        {phrase && key && (
          <>
            <ol className="phrase">
              {phrase.split(" ").map((w, i) => (
                <li key={i}>
                  <span className="phrase-n mono">{i + 1}</span>
                  <span className="phrase-w mono">{w}</span>
                </li>
              ))}
            </ol>
            <Notice kind="warn">Write these words down now. They are not stored and will not be shown again.</Notice>
            <Readout
              rows={[
                ["Heir key root", <span className="addr"><span className="mono wrap-any">{key.root}</span><CopyButton value={key.root} /></span>],
                ["Heir public seed", <span className="addr"><span className="mono wrap-any">{key.seed}</span><CopyButton value={key.seed} /></span>],
              ]}
            />
          </>
        )}
      </div>
    </Section>
  );
}

interface Session {
  account: Address;
  master: Uint8Array;
  /** Heir tree #0 (the one a plan names). */
  root: Hex;
}

function Claim({ module }: { module: Address }) {
  const [account, setAccount] = useState("");
  const [words, setWords] = useState("");
  const [err, setErr] = useState<string>();
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [s, setS] = useState<Session>();

  useEffect(
    () => () => {
      s?.master.fill(0);
    },
    [s],
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(undefined);
    const a = account.trim();
    const w = normalize(words);
    if (!isAddress(a)) return setErr("Enter the account address (0x followed by 40 hex characters).");
    if (!isValidMnemonic(w)) return setErr("Those are not 24 valid words. Check the spelling and order.");
    const m = masterFromMnemonic(w);
    try {
      const k = await heirKey(m, 0, (done, total) => setProgress({ done, total }));
      s?.master.fill(0);
      setS({ account: getAddress(a), master: m, root: k.root });
    } catch (e2) {
      m.fill(0);
      setErr(errMsg(e2));
    } finally {
      setProgress(undefined);
    }
  };

  return (
    <>
      <Section id="claim" title="Claim an account" aside={<p>Your words stay in this tab's memory and are forgotten when you leave the page.</p>}>
        <form className="panel-form" onSubmit={submit}>
          <Field label="The owner's account address" htmlFor="ih-acct">
            <input id="ih-acct" className="input mono" placeholder="0x…" value={account} onChange={(e) => setAccount(e.target.value)} spellCheck={false} autoComplete="off" />
          </Field>
          <Field label="Your 24 heir words" htmlFor="ih-words" hint="The words the owner gave you, or the ones you created above.">
            <textarea id="ih-words" className="input mono" rows={3} value={words} onChange={(e) => setWords(e.target.value)} spellCheck={false} autoComplete="off" />
          </Field>
          {progress && <Progress done={progress.done} total={progress.total} label="Building your heir key tree" />}
          {err && <ErrorLine error={err} />}
          <button className="btn btn-primary" type="submit" disabled={!!progress}>
            Check the plan
          </button>
        </form>
      </Section>
      {s && <ClaimStatus key={`${s.account}:${s.root}`} module={module} s={s} />}
    </>
  );
}

function ClaimStatus({ module, s }: { module: Address; s: Session }) {
  const plan = useAsync(() => readPlan(module, s.account), [module, s.account], { interval: 30_000 });
  const tx = useWalletTx();
  const [openAnyway, setOpenAnyway] = useState(false);
  const p = plan.data;
  if (!p) return plan.error ? <ErrorLine error={plan.error} onRetry={plan.reload} /> : <Loading label="Reading the plan" />;

  const now = Math.floor(Date.now() / 1000);
  const mine = !!p.heirRoot && p.heirRoot.toLowerCase() === s.root.toLowerCase();
  // After inheriting, the heir may have rotated: the account no longer shows heir tree #0, so the heir opens it by
  // hand and attach() searches the next heir trees.
  const operate = p.inherited || openAnyway;
  const canTrigger = p.configured && mine && p.isGuardian && !p.inherited && !p.heirRecoveryPending && (p.activeNow || now >= p.triggerableAt);
  const rec = p.heirRecoveryPending ? p.recovery : undefined;
  const canExecute = !!rec && rec.readyAt > 0 && now >= rec.readyAt;

  return (
    <Section id="status" title="The plan" aside={<p>Read live from the inheritance module and the account.</p>}>
      <div className="panel-stack">
        {!p.deployed && <Notice kind="error" title="No account at this address">Check the address with the owner's family or records.</Notice>}
        {p.deployed && !p.configured && (
          <Notice kind="info" title="No inheritance plan">This account has no inheritance plan, or the owner removed it.</Notice>
        )}
        {p.configured && !mine && (
          <Notice kind="error" title="These words are not the heir key of this plan">
            The plan names a different heir key ({short(p.heirRoot ?? "", 8)}). Check the words, or the account address.
          </Notice>
        )}
        {p.configured && (
          <Readout
            rows={[
              ["Account", <Addr a={s.account} />],
              ["Your heir key", mine ? <span className="tag tag-quantum">matches the plan</span> : <span className="tag tag-exposed">does not match</span>],
              ["Inactivity period", `${Math.round(p.periodSec / DAY)} days`],
              ["Last activity seen", p.lastActiveAt ? fmtDate(p.lastActiveAt) : "–"],
              ["Module is a guardian", p.isGuardian ? "yes" : "no (the owner removed it)"],
              ["Guardian approvals needed", p.guardianThreshold !== undefined ? String(p.guardianThreshold) : "–"],
              ["Inherited", p.inherited ? "yes" : "not yet"],
            ]}
          />
        )}

        {mine && !p.inherited && !operate && (
          <>
            <ol className="heir-steps">
              <li className={p.heirRecoveryPending ? "is-past" : "is-now"}>
                <h3>1. Start the hand-over</h3>
                {p.heirRecoveryPending ? (
                  <p>Started. Recovery #{String(rec?.id)} to your key is pending.</p>
                ) : p.activeNow ? (
                  <p>
                    The account has been used since the module last looked. Calling it now only records that activity and
                    restarts the clock.
                  </p>
                ) : now < p.triggerableAt ? (
                  <p>
                    Possible from {fmtDate(p.triggerableAt)} (in {fmtDuration(p.triggerableAt - now)}), if the account stays
                    inactive.
                  </p>
                ) : (
                  <p>The account has been inactive for the whole period. Anyone can start the hand-over now.</p>
                )}
              </li>
              <li className={canExecute ? "is-now" : ""}>
                <h3>2. Finish it after 3 days</h3>
                {rec ? (
                  rec.readyAt === 0 ? (
                    <p>Waiting for the other guardians to approve recovery #{String(rec.id)} (the owner asked for witnesses).</p>
                  ) : now < rec.readyAt ? (
                    <p>
                      The owner can still cancel until {fmtDate(rec.readyAt)} (in {fmtDuration(rec.readyAt - now)}). After that,
                      anyone can finish it.
                    </p>
                  ) : (
                    <p>The delay has passed. Finish the hand-over to take control.</p>
                  )
                ) : (
                  <p>After step 1, the owner has the account's 3-day recovery delay to cancel.</p>
                )}
              </li>
            </ol>
            <GasWalletBar purpose="send these calls" />
            <div className="cta-row">
              <button
                type="button"
                className="btn"
                disabled={!!tx.state.busy || !canTrigger}
                onClick={async () => {
                  await tx.run(p.activeNow ? "Record activity" : "Start the hand-over", { address: module, abi: quantumInheritanceAbi, functionName: "trigger", args: [s.account] });
                  plan.reload();
                }}
              >
                {p.activeNow ? "Record activity" : "Start the hand-over"}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!!tx.state.busy || !canExecute}
                onClick={async () => {
                  await tx.run("Finish the hand-over", { address: s.account, abi: quantumAccountAbi, functionName: "executeRecovery" });
                  plan.reload();
                }}
              >
                Finish the hand-over
              </button>
            </div>
            <TxState s={tx.state} />
            {!p.heirRecoveryPending && p.triggeredAt > 0 && (
              <p className="note">
                Took over this account earlier and rotated its key since?{" "}
                <button type="button" className="btn-text" onClick={() => setOpenAnyway(true)}>
                  Open it with your words
                </button>
              </p>
            )}
          </>
        )}
      </div>
      {mine && (p.inherited || operate) && <Operate s={s} />}
    </Section>
  );
}

/** Drives the inherited account with the heir's words (QuantumWallet.attach). */
function Operate({ s }: { s: Session }) {
  const w = useAsync(
    () =>
      QuantumWallet.attach(s.master, s.account, {
        client: publicClient,
        deployment: { factory: DEPLOYMENT.factory ?? ZERO, paymaster: DEPLOYMENT.paymaster ?? ZERO },
        store: keyStore,
        lock: tabLock,
        height: TREE_HEIGHT,
      }),
    [s],
  );
  if (!w.data) return w.error ? <ErrorLine error={w.error} onRetry={w.reload} /> : <Loading label="Opening the account with your heir key" />;
  return <HeirDashboard wallet={w.data} />;
}

function HeirDashboard({ wallet }: { wallet: QuantumWallet }) {
  const acct = useAsync(() => readAccount(wallet), [wallet], { interval: 20_000 });
  const [tab, setTab] = useState<"send" | "guardians">("send");
  const d = acct.data;
  const hasModuleGuardian = useMemo(
    () => !!d?.guardians?.some((g) => DEPLOYMENT.inheritance && g.toLowerCase() === DEPLOYMENT.inheritance.toLowerCase()),
    [d],
  );
  if (!d) return acct.error ? <ErrorLine error={acct.error} onRetry={acct.reload} /> : <Loading label="Reading the account" />;
  return (
    <OpProvider data={d} onDone={acct.reload} wallet={wallet}>
      <div className="panel-stack heir-dash">
        <Notice kind="ok" title="You control this account">
          <p>
            Your heir words now sign for <span className="mono">{short(d.address, 6)}</span>. It holds {fmtHype(d.hype)}.{" "}
            {d.keysLeft} of {KEYS_PER_TREE} one-time keys are left on this key.
          </p>
        </Notice>
        {(d.guardians?.length ?? 0) > 0 && (
          <Notice kind="warn" title="Replace the old guardians">
            <p>
              The previous owner's guardians{hasModuleGuardian ? ", including the inheritance module," : ""} can still propose a
              recovery of this account. Set your own guardians (or none) in the Guardians tab.
            </p>
          </Notice>
        )}
        <p className="note">
          Your words are not saved here. To keep using the account long-term, move its assets to your own {BRAND.accountName}
          , or come back to this page with your words.
        </p>
        <OpStatus />
        <div className="tabs" role="tablist" aria-label="Inherited account actions">
          {(["send", "guardians"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              {t === "send" ? "Send" : "Guardians"}
            </button>
          ))}
        </div>
        <div className="tabpanel" role="tabpanel">
          {tab === "send" ? <SendPanel /> : <GuardiansPanel />}
        </div>
      </div>
    </OpProvider>
  );
}
