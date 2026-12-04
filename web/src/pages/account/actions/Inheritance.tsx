import { useState } from "react";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { encodeBatch, encodeExecute } from "@sdk/account.js";
import { HEIR_EPOCH_BASE, encodeInheritancePoke, inheritanceInstallCalls, inheritanceRemoveCalls } from "@sdk/extras.js";
import { newMnemonic, masterFromMnemonic } from "@sdk/seed.js";
import { rootOf, toHex } from "@sdk/qwots.js";
import { quantumAccountAbi } from "@sdk/abi.js";
import { BRAND } from "../../../brand";
import { DEPLOYMENT } from "../../../config";
import { useAccount, useApp } from "../../../state";
import { useAsync } from "../../../lib/hooks";
import { buildTree, TREE_HEIGHT } from "../../../lib/trees";
import { DAY, readPlan, type PlanView } from "../../../lib/inheritance";
import { errMsg, fmtDate, fmtDuration, short } from "../../../lib/format";
import { ComingSoon, ErrorLine, Field, Loading, Notice, Progress, Readout } from "../../../components/ui";
import { SignNote, SubmitButton, useOps } from "../ops";
import { selfCall } from "./util";

const b32 = (s: string) => /^0x[0-9a-fA-F]{64}$/.test(s.trim());

/** Owner side of QuantumInheritance: install, heartbeat, cancel. */
export function InheritancePanel() {
  const module = DEPLOYMENT.inheritance;
  const { data } = useOps();
  const { version } = useAccount();
  const plan = useAsync(() => readPlan(module!, data.address), [module, data.address, data.next, version], { enabled: !!module && data.deployed, interval: 60_000 });

  if (!module)
    return (
      <ComingSoon what="Inheritance">
        A dead-man switch for this account: if it stays inactive for a period you choose, your heir's post-quantum key can
        take it over after a 3-day window in which you can still cancel. The contract is built and tested; this panel
        switches on once it is deployed to Elysium mainnet.
      </ComingSoon>
    );

  return (
    <div className="panel-stack">
      <p>
        Name an heir. If this account sends no operation for the period you set, anyone can start a guardian recovery that
        hands the account to your heir's own post-quantum key. You then have the account's 3-day recovery delay to cancel
        it. The module is a contract with no owner and no funds: it can only ever propose the one heir key you configure.
      </p>
      <Notice kind="warn" title="Before you set this up">
        <ul className="plain-list">
          <li>
            <strong>Being idle is enough.</strong> If you are alive but send nothing for the whole period, a recovery to your
            heir will be proposed, and you must cancel it within 3 days with a signed operation. Choose a long period and
            send a heartbeat now and then.
          </li>
          <li>
            <strong>After Q-Day the module stops counting.</strong> It is not a {BRAND.accountName}, so once the canary fires
            its approval is ignored. The plan then only completes if a guardian that is a {BRAND.accountName} approves the
            heir's recovery.
          </li>
          <li>
            <strong>Setting guardians cancels any pending recovery.</strong> Installing or removing the plan rewrites your
            guardian list in the same operation.
          </li>
        </ul>
      </Notice>
      {!data.deployed && <Notice kind="info">The account is not deployed yet. Setting up inheritance deploys it.</Notice>}
      {plan.loading && !plan.data && data.deployed && <Loading label="Reading your inheritance plan" />}
      {plan.error && !plan.data && <ErrorLine error={plan.error} onRetry={plan.reload} />}
      {plan.data?.configured ? <PlanStatus p={plan.data} module={module} onChange={plan.reload} /> : null}
      {(!data.deployed || (plan.data && !plan.data.inherited)) && <SetupForm module={module} existing={plan.data} />}
    </div>
  );
}

function PlanStatus({ p, module, onChange }: { p: PlanView; module: Address; onChange: () => void }) {
  const { data, run, busy } = useOps();
  const now = Math.floor(Date.now() / 1000);
  const guardians = data.guardians ?? [];
  return (
    <div className="panel-form">
      <h3>Your plan</h3>
      {p.heirRecoveryPending && p.recovery && (
        <Notice kind="error" title="Your heir's recovery has been started">
          <p>
            The account looked inactive, so recovery #{String(p.recovery.id)} to your heir's key was proposed.{" "}
            {p.recovery.readyAt > now
              ? `It can be executed ${fmtDate(p.recovery.readyAt)} (in ${fmtDuration(p.recovery.readyAt - now)}).`
              : p.recovery.readyAt === 0
                ? "It still needs approvals from other guardians."
                : "Its delay has passed."}{" "}
            If you are still here, cancel it now.
          </p>
          <button
            type="button"
            className="btn btn-alarm"
            disabled={busy}
            onClick={() => run("Cancel the heir's recovery", selfCall(data.address, encodeFunctionData({ abi: quantumAccountAbi, functionName: "cancelRecovery" }))).then(onChange)}
          >
            Sign and cancel recovery
          </button>
        </Notice>
      )}
      {!p.isGuardian && (
        <Notice kind="warn" title="The module is not one of your guardians">
          <p>The plan exists but cannot be triggered, because the module was removed from your guardians. Set the plan up again, or remove it.</p>
        </Notice>
      )}
      <Readout
        rows={[
          ["Heir key root", <span className="mono">{short(p.heirRoot ?? "", 10)}</span>],
          ["Inactivity period", `${Math.round(p.periodSec / DAY)} days`],
          ["Last activity seen", p.lastActiveAt ? fmtDate(p.lastActiveAt) : "–"],
          [
            "Heir can start recovery",
            p.activeNow ? (
              "not before a full period after your latest operation"
            ) : p.triggerableAt > now ? (
              `${fmtDate(p.triggerableAt)} (in ${fmtDuration(p.triggerableAt - now)})`
            ) : (
              <span className="signal">now: the account looks inactive</span>
            ),
          ],
          ["Module is a guardian", p.isGuardian ? "yes" : "no"],
          ["Guardian threshold", p.guardianThreshold !== undefined ? `${p.guardianThreshold} of ${guardians.length}` : "–"],
        ]}
      />
      <p className="note">
        The module notices your operations lazily: it dates activity to the next time anyone pokes it, which only ever works
        in your favour. A heartbeat records activity right now.
      </p>
      <div className="cta-row">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => run("Inheritance heartbeat", encodeExecute(module, 0n, encodeInheritancePoke(data.address))).then(onChange)}
        >
          Sign a heartbeat
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() =>
            run(
              "Remove inheritance plan",
              encodeBatch(inheritanceRemoveCalls({ inheritance: module, account: data.address, existingGuardians: guardians, threshold: data.threshold ?? 1 })),
            ).then(onChange)
          }
        >
          Sign and remove the plan
        </button>
      </div>
      <p className="note">Removing deletes the plan and takes the module off your guardians, which also cancels any pending recovery.</p>
    </div>
  );
}

function SetupForm({ module, existing }: { module: Address; existing?: PlanView }) {
  const { data, run } = useOps();
  const { qday } = useApp();
  const guardians = (data.guardians ?? []).filter((g) => g.toLowerCase() !== module.toLowerCase());
  const [mode, setMode] = useState<"generate" | "paste">("generate");
  const [phrase, setPhrase] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [heir, setHeir] = useState<{ root: Hex; seed: Hex }>();
  const [rootIn, setRootIn] = useState("");
  const [seedIn, setSeedIn] = useState("");
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [genErr, setGenErr] = useState<string>();
  const [days, setDays] = useState("365");
  const [threshold, setThreshold] = useState(String(guardians.length ? Math.max(1, data.threshold ?? 1) : 1));

  const generate = async () => {
    setGenErr(undefined);
    setHeir(undefined);
    setSaved(false);
    const words = newMnemonic();
    setPhrase(words);
    const m = masterFromMnemonic(words);
    try {
      const t = await buildTree(m, HEIR_EPOCH_BASE, TREE_HEIGHT, (done, total) => setProgress({ done, total }));
      setHeir({ root: toHex(rootOf(t)), seed: toHex(t.pubSeed) });
    } catch (e) {
      setGenErr(errMsg(e));
    } finally {
      m.fill(0);
      setProgress(undefined);
    }
  };

  const root = mode === "generate" ? heir?.root : b32(rootIn) ? (rootIn.trim() as Hex) : undefined;
  const seed = mode === "generate" ? heir?.seed : b32(seedIn) ? (seedIn.trim() as Hex) : undefined;
  const d = Number(days);
  const th = Number(threshold);
  const total = guardians.length + 1;
  const problems: string[] = [];
  if (!Number.isInteger(d) || d < 30 || d > 3650) problems.push("The period must be a whole number of days from 30 to 3650.");
  if (!Number.isInteger(th) || th < 1 || th > total) problems.push(`Approvals needed must be between 1 and ${total}.`);
  if (total > 7) problems.push("An account has at most 7 guardians: remove one first.");
  if (mode === "generate" && heir && !saved) problems.push("Confirm that the heir's words are written down.");
  if (mode === "paste" && (rootIn || seedIn) && (!root || !seed)) problems.push("The root and public seed must each be 0x followed by 64 hex characters.");

  return (
    <form
      className="panel-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (problems.length || !root || !seed) return;
        run(
          existing?.configured ? "Replace inheritance plan" : "Set up inheritance",
          encodeBatch(
            inheritanceInstallCalls({
              inheritance: module,
              account: data.address,
              existingGuardians: guardians,
              threshold: th,
              heirRoot: root,
              heirPubSeed: seed,
              inactivityPeriod: BigInt(d) * BigInt(DAY),
            }),
          ),
        );
      }}
    >
      <h3>{existing?.configured ? "Replace the plan" : "Set up inheritance"}</h3>
      {qday && <Notice kind="warn">Q-Day mode is on: the module's approval does not count any more. See the warning above.</Notice>}
      <fieldset className="segmented">
        <legend className="sr-only">Heir key</legend>
        <label className={mode === "generate" ? "is-on" : ""}>
          <input type="radio" name="heir-mode" checked={mode === "generate"} onChange={() => setMode("generate")} />
          New heir phrase
        </label>
        <label className={mode === "paste" ? "is-on" : ""}>
          <input type="radio" name="heir-mode" checked={mode === "paste"} onChange={() => setMode("paste")} />
          My heir sent me a key
        </label>
      </fieldset>
      {mode === "generate" ? (
        <div className="panel-stack">
          <p>
            Creates 24 fresh words for your heir, here in your browser. Write them down and give them to your heir (for
            example sealed in your will). Their key tree is reserved for this one purpose and is never used for anything
            else. Nothing is stored here.
          </p>
          <button type="button" className="btn" onClick={generate} disabled={!!progress}>
            {heir ? "Generate different words" : "Generate heir words"}
          </button>
          {progress && <Progress done={progress.done} total={progress.total} label="Building the heir's key tree" />}
          {genErr && <ErrorLine error={genErr} />}
          {phrase && heir && (
            <>
              <ol className="phrase">
                {phrase.split(" ").map((w, i) => (
                  <li key={i}>
                    <span className="phrase-n mono">{i + 1}</span>
                    <span className="phrase-w mono">{w}</span>
                  </li>
                ))}
              </ol>
              <label className="toggle">
                <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
                I have written these 24 words down for my heir. They will not be shown again.
              </label>
            </>
          )}
        </div>
      ) : (
        <>
          <p className="muted">
            Your heir can create their key on the <a href="/inherit">Inherit</a> page and send you its root and public seed.
            They are public values, safe to send in any message.
          </p>
          <Field label="Heir key root (bytes32)" htmlFor="h-root">
            <input id="h-root" className="input mono" value={rootIn} onChange={(e) => setRootIn(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Heir public seed (bytes32)" htmlFor="h-seed">
            <input id="h-seed" className="input mono" value={seedIn} onChange={(e) => setSeedIn(e.target.value)} spellCheck={false} />
          </Field>
        </>
      )}
      <Field label="Inactivity period (days)" htmlFor="h-days" hint="From 30 days to 10 years. Your heir waits at least this long after your last operation, plus 3 days.">
        <input id="h-days" className="input mono input-short" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
      </Field>
      <Field
        label="Guardian approvals needed"
        htmlFor="h-th"
        hint={`Your guardians become: ${guardians.length ? `${guardians.length} existing + ` : ""}the inheritance module (${total} in all). With 1, the module can start the heir's recovery alone. With more, other guardians must approve it as witnesses that you are really gone.`}
      >
        <input id="h-th" className="input mono input-short" inputMode="numeric" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
      </Field>
      {problems.map((p) => (
        <p key={p} className="val-error">
          {p}
        </p>
      ))}
      {data.recovery && <Notice kind="warn">A recovery is pending on this account. Setting up inheritance cancels it.</Notice>}
      <SignNote />
      <SubmitButton disabled={problems.length > 0 || !root || !seed}>Sign and set up inheritance</SubmitButton>
    </form>
  );
}
