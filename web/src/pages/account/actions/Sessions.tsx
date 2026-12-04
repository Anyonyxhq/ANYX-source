import { useState } from "react";
import { encodeFunctionData, getAddress, isAddress, type Address, type Hex } from "viem";
import { sessionMaster } from "@sdk/seed.js";
import { rootOf, toHex } from "@sdk/qwots.js";
import { EXTERNAL } from "@sdk/addresses.js";
import { quantumAccountAbi } from "@sdk/abi.js";
import { BRAND } from "../../../brand";
import { chain } from "../../../config";
import { fetchLogs } from "../../../lib/logs";
import { useAccount } from "../../../state";
import { publicClient } from "../../../lib/clients";
import { useAsync } from "../../../lib/hooks";
import { buildTree, type Progress as ProgressT } from "../../../lib/trees";
import { errMsg, fmtDate, fmtHype, short } from "../../../lib/format";
import { CopyButton, ErrorLine, Field, Loading, Notice, Progress } from "../../../components/ui";
import { SignNote, SubmitButton, useOps } from "../ops";
import { parseAmount, selfCall } from "./util";

interface SessionRow {
  root: Hex;
  validUntil: number;
  maxPerCall: bigint;
  maxTotal: bigint;
  spent: bigint;
  active: boolean;
  targets: readonly Address[];
}

async function listSessions(account: Address): Promise<SessionRow[]> {
  const logs = await fetchLogs((fromBlock, toBlock) =>
    publicClient.getContractEvents({ address: account, abi: quantumAccountAbi, eventName: "SessionAdded", fromBlock, toBlock }),
  );
  // v2 accounts revoke every session on rotateKey/executeRecovery: a session from an older epoch no longer signs.
  // v1 accounts (the first mainnet deployment) have no sessionEpoch(); the read fails and is ignored.
  const epoch = await publicClient
    .readContract({ address: account, abi: quantumAccountAbi, functionName: "epoch" })
    .catch(() => undefined);
  const rows = await Promise.all(
    logs.map(async (l) => {
      const root = l.args.sessionRoot as Hex;
      const s = (await publicClient.readContract({ address: account, abi: quantumAccountAbi, functionName: "sessions", args: [root] })) as readonly [
        Hex,
        number,
        bigint,
        boolean,
        bigint,
        bigint,
      ];
      const sEpoch =
        epoch === undefined
          ? undefined
          : await publicClient
              .readContract({ address: account, abi: quantumAccountAbi, functionName: "sessionEpoch", args: [root] })
              .catch(() => undefined);
      return {
        root,
        validUntil: Number(s[1]),
        maxPerCall: s[2],
        active: s[3] && (sEpoch === undefined || sEpoch === epoch),
        maxTotal: s[4],
        spent: s[5],
        targets: (l.args.targets ?? []) as readonly Address[],
      };
    }),
  );
  return rows.reverse();
}

export function SessionsPanel() {
  const { data, run, busy } = useOps();
  const { master, version } = useAccount();
  const tierOk = (data.tier ?? 0) >= 2;
  const [label, setLabel] = useState("agent-1");
  const [height, setHeight] = useState(8);
  // Only the router by default: the caps limit HYPE, not tokens, so a token target can move the whole balance.
  const [targets, setTargets] = useState<string>(EXTERNAL.montra.router);
  const [perCall, setPerCall] = useState("0.5");
  const [total, setTotal] = useState("2");
  const [days, setDays] = useState("30");
  const [gen, setGen] = useState<{ progress?: Parameters<ProgressT>; root?: Hex; pubSeed?: Hex; secret?: Hex; error?: string; existing?: boolean }>({});
  const [reveal, setReveal] = useState(false);
  const sessions = useAsync(() => listSessions(data.address), [data.address, version], { enabled: data.deployed });

  const tlist = targets
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const badTargets = tlist.filter((t) => !isAddress(t) || t.toLowerCase() === data.address.toLowerCase());
  const nonRouter = tlist.filter((t) => isAddress(t) && t.toLowerCase() !== EXTERNAL.montra.router.toLowerCase());
  const maxPer = perCall.trim() === "0" ? 0n : parseAmount(perCall);
  const maxTotal = total.trim() === "0" ? 0n : parseAmount(total);
  const d = Number(days);
  const daysOk = Number.isFinite(d) && d > 0 && d <= 3650;
  const formOk = !!gen.root && tlist.length > 0 && badTargets.length === 0 && maxPer !== undefined && maxTotal !== undefined && daysOk && !gen.existing;

  const generate = async () => {
    if (!master) return;
    setGen({ progress: [0, 1 << height] });
    setReveal(false);
    try {
      const sm = sessionMaster(master, label.trim());
      const t = await buildTree(sm, 0, height, (done, tot) => setGen((g) => ({ ...g, progress: [done, tot] })));
      const root = toHex(rootOf(t));
      const existing = (await publicClient
        .readContract({ address: data.address, abi: quantumAccountAbi, functionName: "sessions", args: [root] })
        .then((s) => !/^0x0*$/.test(s[0]))
        .catch(() => false)) as boolean;
      setGen({ root, pubSeed: toHex(t.pubSeed), secret: toHex(sm), existing });
    } catch (e) {
      setGen({ error: errMsg(e) });
    }
  };

  const handoff = gen.root
    ? JSON.stringify({ account: data.address, chainId: chain.id, label: label.trim(), height, sessionRoot: gen.root, pubSeed: gen.pubSeed, sessionSecret: gen.secret }, null, 2)
    : "";

  return (
    <div className="panel-stack">
      <p>
        A session key is a separate one-time-key tree for a bot or AI agent. It can only call the contracts you list, with
        a cap per call and a lifetime HYPE budget, until it expires. It can never change keys, guardians or sessions.
      </p>
      {!tierOk && (
        <Notice kind="info" title="Needs tier 2">
          <p>
            {data.token
              ? `Agent sessions unlock when the account stakes enough ${BRAND.tickerTag} for tier 2 (the ${BRAND.badge} tier). Current tier: ${data.tier ?? "unknown"}.`
              : `Agent sessions need tier 2, which opens when ${BRAND.tickerTag} launches on ${BRAND.launchpad.name}. Launching soon.`}
          </p>
        </Notice>
      )}
      <form
        className="panel-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!formOk || !gen.root || !gen.pubSeed) return;
          const validUntil = Math.floor(Date.now() / 1000 + d * 86400);
          run(
            `Add agent session "${label.trim()}"`,
            selfCall(
              data.address,
              encodeFunctionData({
                abi: quantumAccountAbi,
                functionName: "addSession",
                args: [gen.root, gen.pubSeed, validUntil, maxPer!, maxTotal!, tlist.map((t) => getAddress(t))],
              }),
            ),
          );
        }}
      >
        <fieldset disabled={!tierOk} className="bare">
          <h3>New agent session</h3>
          <div className="field-row">
            <Field label="Label" htmlFor="s-label" hint="Each label gives a different key. A revoked label can never be added again.">
              <input id="s-label" className="input mono" value={label} onChange={(e) => { setLabel(e.target.value); setGen({}); }} />
            </Field>
            <Field label="Keys" htmlFor="s-height">
              <select id="s-height" className="input mono" value={height} onChange={(e) => { setHeight(Number(e.target.value)); setGen({}); }}>
                <option value={6}>64 operations</option>
                <option value={8}>256 operations</option>
                <option value={10}>1024 operations</option>
              </select>
            </Field>
          </div>
          <div className="actions">
            <button type="button" className="btn" onClick={generate} disabled={!label.trim() || !!gen.progress}>
              {gen.root ? "Regenerate session key" : "Generate session key"}
            </button>
          </div>
          {gen.progress && <Progress done={gen.progress[0]} total={gen.progress[1]} label="Generating session keys" />}
          {gen.error && <ErrorLine error={gen.error} />}
          {gen.existing && <p className="val-error">This label was already used on this account. Pick another label.</p>}
          {gen.root && (
            <p className="muted">
              Session root <span className="mono">{short(gen.root, 10)}</span>
            </p>
          )}
          <Field label="Allowed contracts" htmlFor="s-targets" hint={`One per line. Default: the ${BRAND.launchpad.name} router.`}>
            <textarea id="s-targets" className="input mono" rows={3} value={targets} onChange={(e) => setTargets(e.target.value)} spellCheck={false} />
          </Field>
          {badTargets.length > 0 && <p className="val-error">Not allowed as a target: {badTargets.join(", ")}</p>}
          {nonRouter.length > 0 && (
            <Notice kind="warn" title="The caps below limit HYPE only">
              <p>
                A session that can call a token contract can transfer or approve this account's whole balance of that token,
                whatever the caps say. Add a token only if the agent must move it, and keep in this account only what it may
                lose.
              </p>
            </Notice>
          )}
          <div className="field-row field-row-3">
            <Field label="Max HYPE per call" htmlFor="s-per">
              <input id="s-per" className="input mono" inputMode="decimal" value={perCall} onChange={(e) => setPerCall(e.target.value)} />
            </Field>
            <Field label="Total budget (HYPE)" htmlFor="s-total" hint="Lifetime cap on HYPE the session can send.">
              <input id="s-total" className="input mono" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} />
            </Field>
            <Field label="Expires in (days)" htmlFor="s-days">
              <input id="s-days" className="input mono" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
            </Field>
          </div>
          {maxPer !== undefined && maxTotal !== undefined && maxPer > maxTotal && <p className="muted">The per-call cap is above the total budget, so the budget is what limits it.</p>}
          <SignNote />
          <SubmitButton disabled={!formOk || !tierOk}>Sign and add session</SubmitButton>
        </fieldset>
      </form>

      {gen.secret && (
        <div className="panel-form">
          <h3>Hand the session to your agent</h3>
          <p>
            The agent needs the session secret to sign. It can do only what the session allows, but treat it like a password.
            It does not reveal your 24 words.
          </p>
          {reveal ? (
            <>
              <pre className="hex">{handoff}</pre>
              <div className="actions">
                <CopyButton value={handoff} label="Copy session config" />
                <button type="button" className="btn-text" onClick={() => setReveal(false)}>
                  Hide
                </button>
              </div>
            </>
          ) : (
            <button type="button" className="btn" onClick={() => setReveal(true)}>
              Reveal session config
            </button>
          )}
        </div>
      )}

      <div className="panel-form">
        <h3>Sessions on this account</h3>
        {!data.deployed && <p className="muted">None yet: the account is not deployed.</p>}
        {data.deployed && sessions.loading && !sessions.data && <Loading label="Reading session events" />}
        {sessions.error && !sessions.data && <ErrorLine error={`Could not read sessions: ${sessions.error}`} onRetry={sessions.reload} />}
        {sessions.data && sessions.data.length === 0 && <p className="muted">No sessions added yet.</p>}
        {sessions.data && sessions.data.length > 0 && (
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">Expires</th>
                  <th scope="col" className="num">Per call</th>
                  <th scope="col" className="num">Spent / total</th>
                  <th scope="col">State</th>
                  <th scope="col"><span className="sr-only">Action</span></th>
                </tr>
              </thead>
              <tbody>
                {sessions.data.map((s) => {
                  const expired = s.validUntil * 1000 < Date.now();
                  return (
                    <tr key={s.root}>
                      <td className="mono" title={`${s.root}\nTargets: ${s.targets.join(", ")}`}>{short(s.root, 6)}</td>
                      <td>{fmtDate(s.validUntil)}</td>
                      <td className="num mono">{fmtHype(s.maxPerCall)}</td>
                      <td className="num mono">
                        {fmtHype(s.spent)} / {fmtHype(s.maxTotal)}
                      </td>
                      <td>
                        <span className={`tag ${s.active && !expired ? "tag-quantum" : "tag-muted"}`}>{!s.active ? "revoked" : expired ? "expired" : "active"}</span>
                      </td>
                      <td className="num">
                        {s.active && (
                          <button
                            type="button"
                            className="btn btn-small"
                            disabled={busy}
                            onClick={() => run("Revoke session", selfCall(data.address, encodeFunctionData({ abi: quantumAccountAbi, functionName: "revokeSession", args: [s.root] })))}
                          >
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

