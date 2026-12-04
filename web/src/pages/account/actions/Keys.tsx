import { useState } from "react";
import { encodeFunctionData, getAddress, isAddress, type Address, type Hex } from "viem";
import { encodeExecute } from "@sdk/account.js";
import { quantumAccountAbi, quantumHubAbi } from "@sdk/abi.js";
import { BRAND } from "../../../brand";
import { DEPLOYMENT } from "../../../config";
import { useAccount, useApp } from "../../../state";
import { publicClient } from "../../../lib/clients";
import { useAsync } from "../../../lib/hooks";
import { KEYS_PER_TREE } from "../../../lib/trees";
import { fmtDate, fmtDuration } from "../../../lib/format";
import { KeySheet } from "../../../components/KeySheet";
import { Addr, Field, Notice, Progress, Readout } from "../../../components/ui";
import { SignNote, SubmitButton, useOps } from "../ops";
import { selfCall } from "./util";

export const ROTATE_AT = 32;

export function KeysPanel() {
  const { data, run, busy } = useOps();
  const { wallet, prepareEpoch, progress } = useAccount();
  const used = data.burned.filter(Boolean).length;
  const localOnly = Math.max(0, data.reserved + 1 - used);

  const rotate = () => {
    if (!wallet) return;
    // The next tree is generated (in the worker) inside the operation, so nothing else can sign meanwhile.
    run(`Rotate to epoch ${data.epoch + 1}`, async () => {
      await prepareEpoch(data.epoch + 1);
      return wallet.rotationCallData();
    });
  };

  return (
    <div className="panel-stack">
      <div className="keys-layout">
        <KeySheet
          burned={data.burned}
          reserved={data.reserved}
          next={data.next < KEYS_PER_TREE ? data.next : undefined}
          label={`${used} keys burned on-chain, ${data.keysLeft} left, next key ${data.next}`}
        />
        <div>
          <Readout
            rows={[
              ["Epoch (key tree)", String(data.epoch)],
              ["Keys left", `${data.keysLeft} of ${KEYS_PER_TREE}`],
              ["Burned on-chain", String(used)],
              ["Reserved here, not on-chain", String(localOnly)],
              ["Next key", data.next < KEYS_PER_TREE ? `#${data.next}` : "none, rotate"],
              ["Tree root", data.root ? <span className="mono wrap-any">{data.root}</span> : "–"],
            ]}
          />
          <ul className="legend legend-keys">
            <li>
              <span className="swatch k-used" aria-hidden="true" /> burned on-chain
            </li>
            <li>
              <span className="swatch k-reserved" aria-hidden="true" /> reserved in this browser (signed, never reused)
            </li>
            <li>
              <span className="swatch k-next" aria-hidden="true" /> next key
            </li>
            <li>
              <span className="swatch k-free" aria-hidden="true" /> unused
            </li>
          </ul>
        </div>
      </div>
      <form
        className="panel-form"
        onSubmit={(e) => {
          e.preventDefault();
          rotate();
        }}
      >
        <h3>Rotate to a fresh tree</h3>
        <p>
          Moves the account to epoch {data.epoch + 1}: 1024 new keys from the same 24 words. Old keys stay burned. Do this
          before the sheet runs out{data.keysLeft < ROTATE_AT ? ", which is soon" : ""}.
        </p>
        {busy && progress && <Progress {...progress} />}
        <SignNote />
        <SubmitButton disabled={data.keysLeft === 0}>{`Sign and rotate to epoch ${data.epoch + 1}`}</SubmitButton>
        {data.keysLeft === 0 && <p className="val-error">No keys left in this tree. Recovery through guardians is the only way to change keys now.</p>}
      </form>
    </div>
  );
}

async function guardianKinds(gs: Address[]): Promise<Record<string, boolean>> {
  if (!DEPLOYMENT.hub || gs.length === 0) return {};
  const r = await Promise.all(
    gs.map((g) => publicClient.readContract({ address: DEPLOYMENT.hub!, abi: quantumHubAbi, functionName: "isQuantumAccount", args: [g] })),
  );
  return Object.fromEntries(gs.map((g, i) => [g, r[i] as boolean]));
}

export function GuardiansPanel() {
  const { data, run, busy } = useOps();
  const { qday } = useApp();
  const gs = data.guardians ?? [];
  const kinds = useAsync(() => guardianKinds(gs), [gs.join(",")]);
  const [list, setList] = useState(gs.join("\n"));
  const [threshold, setThreshold] = useState(String(data.threshold || 1));
  const parsed = list
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const invalid = parsed.filter((a) => !isAddress(a));
  const unique = new Set(parsed.map((a) => a.toLowerCase()));
  const th = Number(threshold);
  const problems: string[] = [];
  if (invalid.length) problems.push(`Not an address: ${invalid.join(", ")}`);
  if (parsed.length > 7) problems.push("At most 7 guardians.");
  if (unique.size !== parsed.length) problems.push("Each guardian can appear only once.");
  if (unique.has(data.address.toLowerCase())) problems.push("The account cannot guard itself.");
  if (parsed.length > 0 && (!Number.isInteger(th) || th < 1 || th > parsed.length)) problems.push(`Threshold must be between 1 and ${parsed.length}.`);
  const now = Math.floor(Date.now() / 1000);
  const rec = data.recovery;

  return (
    <div className="panel-stack">
      <p>
        Guardians can move this account to a new key tree if you lose your words, after a 3-day delay that you can cancel
        with a signed operation. After Q-Day, only guardians that are themselves {BRAND.accountName}s count.
      </p>
      {!data.deployed && <Notice kind="info">The account is not deployed yet. Setting guardians deploys it.</Notice>}
      {gs.length > 0 && (
        <div className="table-scroll">
          <table className="data">
            <caption className="sr-only">Current guardians</caption>
            <thead>
              <tr>
                <th scope="col">Guardian</th>
                <th scope="col">Kind</th>
              </tr>
            </thead>
            <tbody>
              {gs.map((g) => (
                <tr key={g}>
                  <td>
                    <Addr a={g} />
                  </td>
                  <td>
                    {kinds.data?.[g] === undefined ? (
                      "–"
                    ) : kinds.data[g] ? (
                      <span className="tag tag-quantum">{BRAND.accountName}</span>
                    ) : (
                      <span className={`tag ${qday ? "tag-exposed" : "tag-muted"}`}>Elliptic-curve wallet{qday ? ", ignored after Q-Day" : ""}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="note">Threshold: {data.threshold} of {gs.length}.</p>
        </div>
      )}
      {rec && (
        <Notice kind="warn" title={`Recovery #${rec.id} in progress`}>
          <p>
            A guardian proposed new key root <span className="mono wrap-any">{rec.root}</span>.{" "}
            {rec.readyAt === 0
              ? "It has not reached the threshold yet."
              : rec.readyAt > now
                ? `It can be executed ${fmtDate(rec.readyAt)} (in ${fmtDuration(rec.readyAt - now)}).`
                : "Its delay has passed: anyone can execute it now."}{" "}
            If you did not ask for this, cancel it.
          </p>
          <button
            type="button"
            className="btn btn-alarm"
            disabled={busy}
            onClick={() => run("Cancel recovery", selfCall(data.address, encodeFunctionData({ abi: quantumAccountAbi, functionName: "cancelRecovery" })))}
          >
            Sign and cancel recovery
          </button>
        </Notice>
      )}
      <form
        className="panel-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (problems.length) return;
          const addrs = parsed.map((a) => getAddress(a));
          run(
            addrs.length ? `Set ${addrs.length} guardians, threshold ${th}` : "Remove all guardians",
            selfCall(data.address, encodeFunctionData({ abi: quantumAccountAbi, functionName: "setGuardians", args: [addrs, addrs.length ? th : 0] })),
          );
        }}
      >
        <h3>Set guardians</h3>
        <Field label="Guardian addresses" htmlFor="g-list" hint="One per line, up to 7. Leave empty to remove all. Replacing the list cancels any recovery in progress.">
          <textarea id="g-list" className="input mono" rows={4} value={list} onChange={(e) => setList(e.target.value)} spellCheck={false} />
        </Field>
        <Field label="Approvals needed" htmlFor="g-th">
          <input id="g-th" className="input mono input-short" inputMode="numeric" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
        </Field>
        {problems.map((p) => (
          <p key={p} className="val-error">
            {p}
          </p>
        ))}
        <SignNote />
        <SubmitButton disabled={problems.length > 0}>Sign and set guardians</SubmitButton>
      </form>
      <GuardFor />
    </div>
  );
}

/** Acting as a guardian of ANOTHER account, from this Quantum Account (the kind of guardian that counts after Q-Day). */
function GuardFor() {
  const { run } = useOps();
  const [target, setTarget] = useState("");
  const [action, setAction] = useState<"approve" | "propose" | "execute">("approve");
  const [id, setId] = useState("");
  const [root, setRoot] = useState("");
  const [seed, setSeed] = useState("");
  const okTarget = isAddress(target.trim());
  const b32 = (s: string) => /^0x[0-9a-fA-F]{64}$/.test(s.trim());
  const valid = okTarget && (action === "approve" ? /^\d+$/.test(id) : action === "propose" ? b32(root) && b32(seed) : true);

  return (
    <form
      className="panel-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        const t = getAddress(target.trim());
        const data =
          action === "approve"
            ? encodeFunctionData({ abi: quantumAccountAbi, functionName: "approveRecovery", args: [BigInt(id)] })
            : action === "propose"
              ? encodeFunctionData({ abi: quantumAccountAbi, functionName: "proposeRecovery", args: [root.trim() as Hex, seed.trim() as Hex] })
              : encodeFunctionData({ abi: quantumAccountAbi, functionName: "executeRecovery" });
        run(`${action[0].toUpperCase()}${action.slice(1)} recovery for ${t.slice(0, 8)}…`, encodeExecute(t, 0n, data));
      }}
    >
      <h3>Act as a guardian for someone else</h3>
      <p className="muted">If another account named this {BRAND.accountName} as a guardian, help it recover here.</p>
      <Field label="Account being recovered" htmlFor="gf-target">
        <input id="gf-target" className="input mono" placeholder="0x…" value={target} onChange={(e) => setTarget(e.target.value)} spellCheck={false} />
      </Field>
      <fieldset className="segmented">
        <legend className="sr-only">Guardian action</legend>
        {(["approve", "propose", "execute"] as const).map((a) => (
          <label key={a} className={action === a ? "is-on" : ""}>
            <input type="radio" name="gf-action" checked={action === a} onChange={() => setAction(a)} />
            {a === "approve" ? "Approve" : a === "propose" ? "Propose" : "Execute"}
          </label>
        ))}
      </fieldset>
      {action === "approve" && (
        <Field label="Recovery id" htmlFor="gf-id">
          <input id="gf-id" className="input mono input-short" inputMode="numeric" value={id} onChange={(e) => setId(e.target.value)} />
        </Field>
      )}
      {action === "propose" && (
        <>
          <Field label="New key root (bytes32)" htmlFor="gf-root" hint="Given to you by the owner, from their new phrase.">
            <input id="gf-root" className="input mono" value={root} onChange={(e) => setRoot(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="New public seed (bytes32)" htmlFor="gf-seed">
            <input id="gf-seed" className="input mono" value={seed} onChange={(e) => setSeed(e.target.value)} spellCheck={false} />
          </Field>
        </>
      )}
      {action === "execute" && <p className="muted">Finalises a recovery whose delay has passed. Anyone may do this.</p>}
      <SubmitButton disabled={!valid}>Sign and {action}</SubmitButton>
    </form>
  );
}
