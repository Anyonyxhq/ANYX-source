import { useEffect, useMemo, useState } from "react";
import { erc20Abi, getAddress, isAddress, maxUint256, parseEther, type Address } from "viem";
import { quantumAccountFactoryAbi, quantumHubAbi, quantumLifeboatAbi } from "@sdk/abi.js";
import { readBoat, hasPendingHaven, type LifeboatBoat } from "@sdk/lifeboat.js";
import { rootOf, toHex } from "@sdk/qwots.js";
import { BRAND } from "../brand";
import { DEPLOYMENT } from "../config";
import { useAccount, useApp } from "../state";
import { publicClient } from "../lib/clients";
import { useAsync } from "../lib/hooks";
import { useWalletTx } from "../lib/useWalletTx";
import { hasInjectedWallet } from "../lib/browserWallet";
import { CORE_ASSETS } from "../lib/assets";
import { errMsg, fmtDate, fmtDuration, fmtHype, fmtUnits } from "../lib/format";
import { Addr, ComingSoon, ErrorLine, Field, Loading, Notice, Readout, Section } from "../components/ui";
import { TxState } from "../components/GasWallet";
import { LifeboatDemo, LifeboatFaq, PlainWords, SafeByDesign, StepByStep, WhatYouGet } from "./LifeboatGuide";

const WHYPE = CORE_ASSETS.find((a) => a.symbol === "WHYPE")!.address;

interface TokenInfo {
  address: Address;
  symbol: string;
  decimals: number;
  balance: bigint;
  allowance: bigint;
}

/** The tokens offered: the core Elysium assets and $ANYX, plus any the wallet already covers. */
function candidateTokens(extra: readonly Address[]): Address[] {
  const list: Address[] = CORE_ASSETS.filter((a) => a.kind !== "native").map((a) => a.address);
  if (DEPLOYMENT.token) list.push(DEPLOYMENT.token);
  for (const t of extra) if (!list.some((x) => x.toLowerCase() === t.toLowerCase())) list.push(t);
  return list;
}

async function readTokens(owner: Address, spender: Address, tokens: Address[]): Promise<TokenInfo[]> {
  return Promise.all(
    tokens.map(async (address) => {
      const [symbol, decimals, balance, allowance] = await Promise.all([
        publicClient.readContract({ address, abi: erc20Abi, functionName: "symbol" }).catch(() => "?"),
        publicClient.readContract({ address, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
        publicClient.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [owner] }).catch(() => 0n),
        publicClient.readContract({ address, abi: erc20Abi, functionName: "allowance", args: [owner, spender] }).catch(() => 0n),
      ]);
      return { address, symbol: symbol as string, decimals: Number(decimals), balance: balance as bigint, allowance: allowance as bigint };
    }),
  );
}

async function isCoreAccount(a: Address): Promise<boolean> {
  if (!DEPLOYMENT.hub) return false;
  return (await publicClient.readContract({ address: DEPLOYMENT.hub, abi: quantumHubAbi, functionName: "isCoreAccount", args: [a] })) as boolean;
}

/** What the Lifeboat itself watches: the canary's bait against its own floor. */
interface Trigger {
  bait: Address;
  balance: bigint;
  floor: bigint;
  /** Unix seconds when Q-Day was latched (0 while not latched). */
  qdayAt: bigint;
  qday: boolean;
}

async function readTrigger(lifeboat: Address): Promise<Trigger> {
  const lb = { address: lifeboat, abi: quantumLifeboatAbi } as const;
  const [bait, floor, qdayAt, qday] = await Promise.all([
    publicClient.readContract({ ...lb, functionName: "bait" }) as Promise<Address>,
    publicClient.readContract({ ...lb, functionName: "floor" }) as Promise<bigint>,
    publicClient.readContract({ ...lb, functionName: "qdayAt" }) as Promise<bigint>,
    publicClient.readContract({ ...lb, functionName: "isQDay" }) as Promise<boolean>,
  ]);
  return { bait, floor, qdayAt, qday, balance: await publicClient.getBalance({ address: bait }) };
}

export default function Lifeboat() {
  const app = useApp();
  const lifeboat = DEPLOYMENT.lifeboat;
  const trigger = useAsync(() => readTrigger(lifeboat!), [], { enabled: !!lifeboat, interval: 15_000 });
  const count = useAsync(
    async () => (await publicClient.readContract({ address: lifeboat!, abi: quantumLifeboatAbi, functionName: "registrantCount" })) as bigint,
    [],
    { enabled: !!lifeboat, interval: 30_000 },
  );
  // On-chain evidence only: the Canary page's theme preview must not close the Lifeboat.
  const qday = !!trigger.data?.qday || !!app.canary.data?.contract?.isQDay;
  const refresh = () => {
    trigger.reload();
    count.reload();
  };
  const t = trigger.data;
  return (
    <>
      <header className="page-head lb-head">
        <h1 className="display-sm">Quantum Lifeboat</h1>
        <p className="lede">
          An emergency exit for the wallet you already use. Keep using it as normal. If quantum computers ever break wallet
          keys, the Lifeboat moves your tokens into your {BRAND.accountName}, where that attack does not work. No owner, no
          fee.
        </p>
        <div className="actions">
          <a className="btn btn-primary btn-lg" href="#protect">
            Protect my wallet
          </a>
          <a className="btn btn-lg" href="#demo">
            See how it works
          </a>
        </div>
        {lifeboat && (
          <dl className="stats lb-stats">
            <div>
              <dt>Wallets on board</dt>
              <dd>{count.data !== undefined ? count.data.toString() : "–"}</dd>
            </div>
            <div>
              <dt>Alarm</dt>
              <dd className={qday ? "lb-stat-alarm" : undefined}>{t ? (qday ? "Q-Day" : "Armed") : "–"}</dd>
            </div>
            <div>
              <dt>Bait balance</dt>
              <dd>{t ? fmtHype(t.balance, 4) : "–"}</dd>
            </div>
            <div>
              <dt>Fee</dt>
              <dd>None</dd>
            </div>
          </dl>
        )}
      </header>
      <Section id="demo" title="See it happen" aside={<p>Press play, or step through Q-Day one stage at a time.</p>}>
        <LifeboatDemo />
      </Section>
      <PlainWords />
      <WhatYouGet />
      <StepByStep />
      {lifeboat && DEPLOYMENT.hub ? (
        <Protect lifeboat={lifeboat} qday={qday} count={count.data} onChange={refresh} />
      ) : (
        <Section id="protect" title="Protect a wallet">
          <ComingSoon what="The Lifeboat" />
        </Section>
      )}
      <SafeByDesign />
      {t && <TriggerStatus t={t} />}
      <LifeboatFaq />
    </>
  );
}

/**
 * The lifeboat's own trigger. It records the bait's balance as its floor when it is deployed and raises it on every
 * lifeboat transaction, so it never depends on anyone poking the canary. Once latched, Q-Day cannot be undone.
 */
function TriggerStatus({ t }: { t: Trigger }) {
  const state = t.qdayAt > 0n ? `Q-Day: latched ${fmtDate(t.qdayAt)}` : t.qday ? "Q-Day: evidence on-chain" : "Armed: watching";
  return (
    <Section id="trigger" title="The alarm, live" aside={<p>Read from the chain every 15 seconds.</p>}>
      <div className="panel-stack">
        <Readout
          rows={[
            ["Bait (the canary's address)", <Addr a={t.bait} />],
            ["Bait balance", fmtHype(t.balance, 4)],
            ["Lifeboat floor", fmtHype(t.floor, 4)],
            ["Fires on", "HYPE below the floor, code at the bait, or the hub's Q-Day"],
            ["State", state],
          ]}
        />
        {!t.qday && t.balance > t.floor && (
          <p className="muted">
            {fmtHype(t.balance - t.floor, 4)} arrived after the last lifeboat transaction. The next one, from any wallet, raises
            the floor to match.
          </p>
        )}
      </div>
    </Section>
  );
}

function ConnectBar() {
  const { gas } = useApp();
  if (gas.address)
    return (
      <div className="gasbar">
        <span>
          Wallet to protect: <Addr a={gas.address} />
        </span>
        <button type="button" className="btn-text" onClick={gas.disconnect}>
          Disconnect
        </button>
      </div>
    );
  return (
    <div className="gasbar">
      <span>
        {hasInjectedWallet()
          ? "Connect the browser wallet you want to protect."
          : "No browser wallet detected. Install one (for example Rabby or MetaMask) to register it."}
      </span>
      {hasInjectedWallet() && (
        <button type="button" className="btn btn-small" onClick={() => gas.connect().catch(() => {})} disabled={gas.connecting}>
          {gas.connecting ? "Connecting" : "Connect wallet"}
        </button>
      )}
      {gas.error && <span className="val-error">{gas.error}</span>}
    </div>
  );
}

function Protect({ lifeboat, qday, count, onChange }: { lifeboat: Address; qday: boolean; count?: bigint; onChange: () => void }) {
  const { gas } = useApp();
  const owner = gas.address;
  const [version, setVersion] = useState(0);
  const bump = () => {
    setVersion((v) => v + 1);
    onChange();
  };

  const boat = useAsync(() => readBoat(publicClient, lifeboat, owner!), [owner, version], { enabled: !!owner, interval: 30_000 });

  return (
    <Section
      id="protect"
      title="Protect a wallet"
      aside={count !== undefined ? <p>{count.toString()} {count === 1n ? "wallet" : "wallets"} on board.</p> : undefined}
    >
      <div className="panel-stack">
        <ConnectBar />
        {owner && boat.loading && !boat.data && <Loading />}
        {owner && boat.error && <ErrorLine error={boat.error} onRetry={boat.reload} />}
        {owner && boat.data && !boat.data.registered && (
          qday ? <Notice kind="warn">Q-Day has happened: the lifeboat takes no new wallets.</Notice> : <Register lifeboat={lifeboat} owner={owner} onDone={bump} />
        )}
        {owner && boat.data?.registered && <Manage lifeboat={lifeboat} owner={owner} boat={boat.data} qday={qday} onDone={bump} />}
      </div>
    </Section>
  );
}

/** The haven field: this browser's account by default, checked against the hub; offers to deploy it if needed. */
function useHaven(prefill: boolean) {
  const { wallet } = useAccount();
  const [input, setInput] = useState<string>(prefill ? (wallet?.address ?? "") : "");
  const valid = isAddress(input.trim());
  const haven = valid ? getAddress(input.trim()) : undefined;
  const check = useAsync(async () => (haven ? isCoreAccount(haven) : false), [haven], { enabled: !!haven });
  const mine = !!wallet && !!haven && wallet.address === haven;
  return { input, setInput, haven, ok: check.data === true, checking: check.loading, recheck: check.reload, mine, wallet };
}

function HavenField({ h, id }: { h: ReturnType<typeof useHaven>; id: string }) {
  const tx = useWalletTx();
  const deploy = async () => {
    const w = h.wallet!;
    const root = toHex(rootOf(w.genesis));
    const seed = toHex(w.genesis.pubSeed);
    const predicted = (await publicClient.readContract({
      address: DEPLOYMENT.factory!,
      abi: quantumAccountFactoryAbi,
      functionName: "getAddress",
      args: [root, seed, 0n],
    })) as Address;
    if (predicted !== w.address) throw new Error("This account was not created from its first key, so it deploys with its first transaction instead.");
    if (await tx.run(`Deploy your ${BRAND.accountName}`, { address: DEPLOYMENT.factory!, abi: quantumAccountFactoryAbi, functionName: "createAccount", args: [root, seed, 0n] }))
      h.recheck();
  };
  const [err, setErr] = useState<string>();
  return (
    <>
      <Field
        label={`Haven (your ${BRAND.accountName})`}
        htmlFor={id}
        hint={
          h.wallet && h.mine ? (
            "The account open in this browser."
          ) : (
            <>
              Paste the address of your {BRAND.accountName}, or open it in this browser to fill this in.{" "}
              <a href="/account">No {BRAND.accountName} yet? Create one, free.</a>
            </>
          )
        }
      >
        <input id={id} className="input mono" placeholder="0x…" value={h.input} onChange={(e) => h.setInput(e.target.value)} spellCheck={false} />
      </Field>
      {h.input && !h.haven && <p className="val-error">That is not a valid 0x address.</p>}
      {h.haven && !h.checking && !h.ok && (
        <>
          <p className="val-error">
            This is not a deployed {BRAND.accountName} of the current version, so it cannot be a haven.
            {h.mine && " It is the account open in this browser: deploy it first (your browser wallet pays the gas)."}
          </p>
          {h.mine && DEPLOYMENT.factory && (
            <button type="button" className="btn btn-fit" disabled={!!tx.state.busy} onClick={() => deploy().catch((e) => setErr(errMsg(e)))}>
              Deploy my {BRAND.accountName}
            </button>
          )}
          {err && <ErrorLine error={err} />}
          <TxState s={tx.state} />
        </>
      )}
    </>
  );
}

function TokenTable({ tokens, picked, toggle, covered }: { tokens: TokenInfo[]; picked?: Set<string>; toggle?: (a: Address) => void; covered?: Map<string, bigint> }) {
  return (
    <div className="table-scroll">
      <table className="data">
        <thead>
          <tr>
            {toggle && <th scope="col"><span className="sr-only">Cover</span></th>}
            <th scope="col">Token</th>
            <th scope="col" className="num">In the wallet</th>
            <th scope="col" className="num">{covered ? "Covered now" : "Approved"}</th>
          </tr>
        </thead>
        <tbody>
          {tokens.map((t) => (
            <tr key={t.address}>
              {toggle && (
                <td>
                  <input type="checkbox" aria-label={`Cover ${t.symbol}`} checked={picked!.has(t.address)} onChange={() => toggle(t.address)} />
                </td>
              )}
              <td>
                {t.symbol} <span className="muted hide-sm"><Addr a={t.address} /></span>
              </td>
              <td className="num mono">{fmtUnits(t.balance, t.decimals)}</td>
              <td className="num mono">
                {covered
                  ? fmtUnits(covered.get(t.address.toLowerCase()) ?? 0n, t.decimals)
                  : t.allowance >= t.balance && t.allowance > 0n
                    ? t.allowance === maxUint256 ? "unlimited" : fmtUnits(t.allowance, t.decimals)
                    : "no"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Approves what is missing, then calls `last`. */
async function approveAll(run: ReturnType<typeof useWalletTx>["run"], lifeboat: Address, tokens: TokenInfo[]): Promise<boolean> {
  for (const t of tokens) {
    if (t.allowance === maxUint256) continue;
    const ok = await run(`Approve ${t.symbol}`, { address: t.address, abi: erc20Abi, functionName: "approve", args: [lifeboat, maxUint256] });
    if (!ok) return false;
  }
  return true;
}

function Register({ lifeboat, owner, onDone }: { lifeboat: Address; owner: Address; onDone: () => void }) {
  const h = useHaven(true);
  const tx = useWalletTx();
  const tokens = useAsync(() => readTokens(owner, lifeboat, candidateTokens([])), [owner]);
  const [picked, setPicked] = useState<Set<string>>();
  const defaults = useMemo(() => new Set((tokens.data ?? []).filter((t) => t.balance > 0n).map((t) => t.address as string)), [tokens.data]);
  const sel = picked ?? defaults;
  const toggle = (a: Address) => {
    const n = new Set(sel);
    if (n.has(a)) n.delete(a);
    else n.add(a);
    setPicked(n);
  };
  const chosen = (tokens.data ?? []).filter((t) => sel.has(t.address));
  const holdsNone = !!tokens.data && tokens.data.every((t) => t.balance === 0n);
  const approvals = chosen.filter((t) => t.allowance !== maxUint256).length;
  const confirmations = approvals + 1;
  const missing = !h.input
    ? "Step 1: paste the address of your haven."
    : !h.haven
      ? "Step 1: the haven is not a valid address yet."
      : h.checking
        ? "Checking the haven…"
        : !h.ok
          ? `Step 1: the haven has to be a deployed ${BRAND.accountName}.`
          : chosen.length === 0
            ? holdsNone
              ? "Step 2: this wallet holds none of these tokens yet. Wrap some HYPE below, or send tokens to it first."
              : "Step 2: tick at least one token."
            : undefined;

  const submit = async () => {
    if (!h.haven) return;
    if (!(await approveAll(tx.run, lifeboat, chosen))) return;
    const ok = await tx.run("Register with the lifeboat", {
      address: lifeboat,
      abi: quantumLifeboatAbi,
      functionName: "register",
      args: [h.haven, chosen.map((t) => t.address)],
    });
    if (ok) onDone();
  };

  return (
    <div className="panel-form">
      <h3>1. Your haven</h3>
      <HavenField h={h} id="lb-haven" />
      <h3>2. Tokens to cover</h3>
      {tokens.loading && !tokens.data && <Loading label="Reading balances" />}
      {tokens.error && <ErrorLine error={tokens.error} onRetry={tokens.reload} />}
      {tokens.data && <TokenTable tokens={tokens.data} picked={sel} toggle={toggle} />}
      <WrapHype owner={owner} onDone={tokens.reload} open={holdsNone} />
      <h3>3. Confirm</h3>
      <p className="muted">
        Each token needs one approval, with no limit so that later balances are covered too, then one sign-up
        {chosen.length > 0 && (
          <>
            : {confirmations} {confirmations === 1 ? "confirmation" : "confirmations"} in your wallet
          </>
        )}
        . Nothing moves until Q-Day.
      </p>
      {missing && <p className="lb-missing">{missing}</p>}
      <button type="button" className="btn btn-primary btn-fit" disabled={!!missing || !!tx.state.busy} onClick={submit}>
        Approve and register
      </button>
      <TxState s={tx.state} />
    </div>
  );
}

/** Native HYPE cannot be approved; wrapped, it can. */
function WrapHype({ owner, onDone, open }: { owner: Address; onDone: () => void; open?: boolean }) {
  const tx = useWalletTx();
  const bal = useAsync(() => publicClient.getBalance({ address: owner }), [owner, tx.state.done]);
  const [amt, setAmt] = useState("");
  // Opens by itself for a wallet with nothing to cover, then stays as the user leaves it (so a confirmation stays visible).
  const [isOpen, setOpen] = useState(!!open);
  useEffect(() => {
    if (open) setOpen(true);
  }, [open]);
  let value: bigint | undefined;
  try {
    value = amt.trim() ? parseEther(amt.trim()) : undefined;
  } catch {
    value = undefined;
  }
  if (!bal.data) return null;
  return (
    <details className="note" open={isOpen} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Cover native HYPE: wrap it to WHYPE ({fmtHype(bal.data, 4)} in the wallet)</summary>
      <div className="panel-form">
        <p className="muted">Keep some HYPE unwrapped for gas. WHYPE unwraps 1:1 at any time.</p>
        <Field label="HYPE to wrap" htmlFor="lb-wrap">
          <input id="lb-wrap" className="input mono" inputMode="decimal" placeholder="0.0" value={amt} onChange={(e) => setAmt(e.target.value)} />
        </Field>
        <button
          type="button"
          className="btn btn-fit"
          disabled={!value || value >= bal.data || !!tx.state.busy}
          onClick={async () => {
            if (await tx.run("Wrap HYPE", { address: WHYPE, abi: [{ type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] }], functionName: "deposit", value })) {
              setAmt("");
              onDone();
            }
          }}
        >
          Wrap
        </button>
        <TxState s={tx.state} />
      </div>
    </details>
  );
}

function Manage({ lifeboat, owner, boat, qday, onDone }: { lifeboat: Address; owner: Address; boat: LifeboatBoat; qday: boolean; onDone: () => void }) {
  const tx = useWalletTx();
  const boatTokens = boat.tokens.map((t) => t.address);
  const tokens = useAsync(() => readTokens(owner, lifeboat, candidateTokens(boatTokens)), [owner, boat]);
  const covered = useMemo(() => new Map(boat.tokens.map((t) => [t.address.toLowerCase(), t.movable])), [boat]);
  const onBoard = (tokens.data ?? []).filter((t) => covered.has(t.address.toLowerCase()));
  const others = (tokens.data ?? []).filter((t) => !covered.has(t.address.toLowerCase()));
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const now = Math.floor(Date.now() / 1000);
  const pending = hasPendingHaven(boat);
  const h = useHaven(false);
  const lb = { address: lifeboat, abi: quantumLifeboatAbi };
  const done = async (label: string, functionName: string, args: readonly unknown[] = []) => {
    if (await tx.run(label, { ...lb, functionName, args })) onDone();
  };
  const unapproved = onBoard.filter((t) => t.allowance < t.balance);

  return (
    <>
      <Readout
        rows={[
          ["Status", qday ? "Q-Day: evacuation open to anyone" : "On board"],
          ["Haven", <Addr a={boat.haven} copy />],
          [
            "Haven change",
            pending ? (
              <>
                <Addr a={boat.pendingHaven} />{" "}
                {boat.pendingEta <= now ? "ready to apply" : `applies from ${fmtDate(boat.pendingEta)} (in ${fmtDuration(boat.pendingEta - now)})`}
              </>
            ) : (
              "none"
            ),
          ],
        ]}
      />

      {tokens.data && <TokenTable tokens={onBoard} covered={covered} />}
      {unapproved.length > 0 && (
        <Notice kind="warn">
          {unapproved.map((t) => t.symbol).join(", ")}: the approval no longer covers the whole balance.{" "}
          <button type="button" className="btn-text" disabled={!!tx.state.busy} onClick={() => approveAll(tx.run, lifeboat, unapproved).then((ok) => ok && onDone())}>
            Approve again
          </button>
        </Notice>
      )}

      <div className="panel-form">
        <h3>Evacuate now</h3>
        <p className="muted">Moves every covered token to your haven right away. You can do this at any time; after Q-Day anyone can.</p>
        <button type="button" className="btn btn-alarm btn-fit" disabled={!!tx.state.busy} onClick={() => done("Evacuate to the haven", "evacuate", [owner])}>
          Evacuate now
        </button>
      </div>

      {!qday && others.length > 0 && (
        <div className="panel-form">
          <h3>Cover more tokens</h3>
          <TokenTable
            tokens={others}
            picked={picked}
            toggle={(a) => {
              const n = new Set(picked);
              if (n.has(a)) n.delete(a);
              else n.add(a);
              setPicked(n);
            }}
          />
          <button
            type="button"
            className="btn btn-fit"
            disabled={picked.size === 0 || !!tx.state.busy}
            onClick={async () => {
              const add = others.filter((t) => picked.has(t.address));
              if (!(await approveAll(tx.run, lifeboat, add))) return;
              if (await tx.run("Add tokens", { ...lb, functionName: "addTokens", args: [add.map((t) => t.address)] })) {
                setPicked(new Set());
                onDone();
              }
            }}
          >
            Approve and add
          </button>
        </div>
      )}

      {!qday && (
        <div className="panel-form">
          <h3>Change the haven</h3>
          {pending ? (
            <div className="actions">
              <button type="button" className="btn" disabled={boat.pendingEta > now || !!tx.state.busy} onClick={() => done("Apply the haven change", "applyHaven")}>
                Apply
              </button>
              <button type="button" className="btn" disabled={!!tx.state.busy} onClick={() => done("Cancel the haven change", "cancelHaven")}>
                Cancel the change
              </button>
            </div>
          ) : (
            <>
              <p className="muted">A new haven applies after 3 days, and never once Q-Day has happened.</p>
              <HavenField h={h} id="lb-new-haven" />
              <button type="button" className="btn btn-fit" disabled={!h.ok || h.haven === boat.haven || !!tx.state.busy} onClick={() => done("Queue the haven change", "queueHaven", [h.haven])}>
                Queue the change
              </button>
            </>
          )}
        </div>
      )}

      {!qday && (
        <div className="panel-form">
          <h3>Leave the lifeboat</h3>
          <p className="muted">Removes the registration. Your token approvals stay until you revoke them in your wallet or with a revoke tool.</p>
          <button type="button" className="btn btn-fit" disabled={!!tx.state.busy} onClick={() => done("Leave the lifeboat", "unregister")}>
            Leave
          </button>
        </div>
      )}
      <TxState s={tx.state} />
    </>
  );
}
