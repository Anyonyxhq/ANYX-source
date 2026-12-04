import { useMemo, useRef, useState } from "react";
import { bytesToHex } from "viem";
import { FOREIGN_GAP } from "@sdk/account.js";
import { kemKeysFromMaster } from "@sdk/mlkem.js";
import { deriveSeeds, generateTree, importLeaves, rootOf, toHex } from "@sdk/qwots.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { BRAND } from "../../brand";
import { ACCOUNTS_LIVE, IS_LOCAL_RPC, chain, explorerAddress } from "../../config";
import { useAccount } from "../../state";
import { useAsync } from "../../lib/hooks";
import { keyStore } from "../../lib/keystore";
import { treeCacheKey, TREE_HEIGHT, KEYS_PER_TREE } from "../../lib/trees";
import { fmtHype, fmtUnits, short } from "../../lib/format";
import { reducedMotion } from "../../motion/motion";
import { KeySheet } from "../../components/KeySheet";
import { CopyButton, ErrorLine, Loading, NotDeployed, Notice, Progress, Readout } from "../../components/ui";
import { Onboarding, UnlockForm } from "./Onboarding";
import { readAccount } from "./data";
import { OpProvider, OpStatus } from "./ops";
import { SendPanel } from "./actions/Send";
import { TradePanel } from "./actions/Trade";
import { StakePanel } from "./actions/Stake";
import { KeysPanel, GuardiansPanel, ROTATE_AT } from "./actions/Keys";
import { SessionsPanel } from "./actions/Sessions";
import { MessagesPanel } from "./actions/Messages";
import { InheritancePanel } from "./actions/Inheritance";
import { OtcPanel } from "../Otc";

export default function AccountPage() {
  const { status, progress } = useAccount();
  if (status === "unlocked") return <Unlocked />;
  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">{status === "locked" ? `Unlock your ${BRAND.accountName}` : `Open a ${BRAND.accountName}`}</h1>
        <p className="lede">
          A wallet with no elliptic-curve key. Your 24 words stay in this browser, encrypted with your passphrase, and every
          transaction is signed with a fresh one-time key.
        </p>
      </header>
      {status === "none" && <Onboarding />}
      {status === "locked" && <UnlockForm />}
      {status === "preparing" && (
        <div className="flow">
          <div className="flow-body">
            <h2>Making your 1,024 keys</h2>
            <p>
              Your browser is computing 1,024 one-time public keys and their Merkle root, about a million keccak256 hashes. This
              happens once; the public results are cached so the next unlock is instant.
            </p>
            {progress ? (
              <>
                <KeySheet generated={progress.done} label={`${progress.done} of ${progress.total} keys generated`} />
                <Progress {...progress} />
              </>
            ) : (
              <Loading label="Loading cached keys" />
            )}
          </div>
        </div>
      )}
    </>
  );
}

function Unlocked() {
  const { wallet, walletError, retryWallet, master } = useAccount();
  if (!ACCOUNTS_LIVE) return <Undeployed />;
  if (walletError)
    return (
      <div className="flow-body">
        <ErrorLine error={`Could not reach the account factory: ${walletError}`} onRetry={retryWallet} />
        <Undeployed />
      </div>
    );
  if (!wallet || !master) return <Loading label="Opening account" />;
  return <Dashboard key={wallet.address} />;
}

/** Shown while the contracts are not deployed: the phrase works and the keys exist, the address waits for the factory. */
function Undeployed() {
  const { master } = useAccount();
  const info = useMemo(() => {
    if (!master) return null;
    const cached = keyStore.get(treeCacheKey(master, 0));
    const t = generateTree(master, 0, TREE_HEIGHT, { leaves: cached ? importLeaves(cached) : undefined });
    const kem = kemKeysFromMaster(master);
    return {
      root: toHex(rootOf(t)),
      pubSeed: toHex(deriveSeeds(master, 0).pubSeed),
      kemFingerprint: "0x" + bytesToHex(keccak_256(kem.publicKey)).slice(2, 18),
    };
  }, [master]);
  return (
    <div className="panel-stack">
      <NotDeployed what={`${BRAND.accountName} factory`}>
        Your phrase is saved and your 1024 keys are ready. The account address is computed by the factory contract, so it
        appears here as soon as the contracts are live on Elysium. Nothing else is needed from you.
      </NotDeployed>
      {info && (
        <Readout
          rows={[
            ["Key tree root (epoch 0)", <span className="mono wrap-any">{info.root}</span>],
            ["Public seed", <span className="mono wrap-any">{info.pubSeed}</span>],
            ["Message key fingerprint", <span className="mono">{info.kemFingerprint}</span>],
            ["One-time keys", `${KEYS_PER_TREE}, none used`],
          ]}
        />
      )}
    </div>
  );
}

type PanelId = "send" | "receive" | "trade" | "stake" | "keys" | "guardians" | "inheritance" | "agents" | "messages" | "otc";

const ICON = {
  send: "M5 12h14M13 6l6 6-6 6",
  receive: "M12 5v14M6 13l6 6 6-6",
  trade: "M7 7h11l-3-3M17 17H6l3 3",
  stake: "M4 17l5-5 4 4 7-7M14 9h6v6",
};

const MAIN: { id: PanelId; label: string; icon: string }[] = [
  { id: "send", label: "Send", icon: ICON.send },
  { id: "receive", label: "Receive", icon: ICON.receive },
  { id: "trade", label: "Swap", icon: ICON.trade },
  { id: "stake", label: "Stake", icon: ICON.stake },
];

const MORE: { id: PanelId; label: string; desc: string }[] = [
  { id: "otc", label: "Sealed OTC", desc: "Crypto and stocks, terms sealed to one buyer" },
  { id: "keys", label: "Keys", desc: "See every one-time key, refresh the set" },
  { id: "guardians", label: "Guardians", desc: "People who can rescue the account" },
  { id: "inheritance", label: "Inheritance", desc: "Pass it on if you go silent" },
  { id: "agents", label: "Bot keys", desc: "Capped keys for trading bots" },
  { id: "messages", label: "Sealed messages", desc: "Post-quantum encrypted inbox" },
];

const PANEL_HEAD: Record<PanelId, [string, string]> = {
  send: ["Send HYPE", "To any address on Elysium."],
  receive: ["Receive", "Share this address to get paid."],
  trade: [`Swap ${BRAND.tickerTag}`, `Buy or sell on ${BRAND.launchpad.name}.`],
  stake: [`Stake ${BRAND.tickerTag}`, "Lower fees, free gas and bot keys."],
  keys: ["Keys", "Your one-time keys and the next set."],
  guardians: ["Guardians", "Who can move the account to a new key if you lose yours."],
  inheritance: ["Inheritance", "Your heir takes over only after you stay silent past the timeout."],
  agents: ["Bot keys", "A separate key for a bot, with a spending cap, allowed targets and an expiry."],
  messages: ["Sealed messages", "Encrypted with ML-KEM-768. Only this account can read them."],
  otc: ["Sealed OTC", "HYPE, crypto and tokenized stocks. Escrow what you sell; price and buyer stay sealed until the fill."],
};

function Glyph({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function Dashboard() {
  const { wallet, version } = useAccount();
  const acct = useAsync(() => readAccount(wallet!), [wallet, version], { interval: 20_000 });
  const [panel, setPanel] = useState<PanelId>("send");
  const panelRef = useRef<HTMLElement>(null);
  const d = acct.data;

  const open = (id: PanelId, scroll = false) => {
    setPanel(id);
    if (scroll) requestAnimationFrame(() => panelRef.current?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" }));
  };

  if (!d) {
    if (acct.error)
      return (
        <div className="flow">
          <ErrorLine error={`Could not read the account: ${acct.error}`} onRetry={acct.reload} />
        </div>
      );
    return <Loading label="Reading account state" />;
  }
  const low = d.keysLeft < ROTATE_AT;
  const [title, sub] = PANEL_HEAD[panel];
  return (
    <OpProvider data={d} onDone={acct.reload}>
      <h1 className="sr-only">Your {BRAND.accountName}</h1>
      <div className="wallet">
        <div className="wallet-main">
          {d.rootError && (
            <Notice kind="error" title="This phrase no longer controls the account">
              <p>{d.rootError}</p>
            </Notice>
          )}
          {d.foreign && !d.rootError && (
            <Notice kind="warn" title="These words were used on another device">
              <p>
                The chain shows signatures this browser never made. Each one-time key may be used once, so keep this phrase
                on one device at a time and close it everywhere else. Your next signature here skips {FOREIGN_GAP} keys
                to stay clear of any the other device may hold.
              </p>
            </Notice>
          )}
          {low && !d.rootError && (
            <Notice kind="warn" title={`Only ${d.keysLeft} one-time keys left`}>
              <p>
                Move to a fresh set now, while you still have keys to sign the move.{" "}
                <button type="button" className="btn-text" onClick={() => open("keys", true)}>
                  Refresh keys
                </button>
              </p>
            </Notice>
          )}
          <section className="wallet-card" aria-label="Balance">
            <div className="wallet-id">
              <span className="wallet-addr">
                <span title={d.address}>{short(d.address, 6)}</span>
                <CopyButton value={d.address} label="Copy address" />
                <a className="btn-text" href={explorerAddress(d.address)} target="_blank" rel="noreferrer">
                  Explorer
                </a>
              </span>
              <span>
                {d.deployed ? <span className="tag tag-quantum">Quantum-safe</span> : <span className="tag tag-muted">Activates on first transaction</span>}{" "}
                {(d.tier ?? 0) >= 2 && <span className="tag tag-badge">{BRAND.badge}</span>}
              </span>
            </div>
            <div>
              <p className="wallet-balance-label">Balance</p>
              <p className="wallet-balance">
                {fmtUnits(d.hype, 18, 4)}
                <small>HYPE</small>
              </p>
              <p className="wallet-sub">
                {d.deposit > 0n && <span>+ {fmtHype(d.deposit, 6)} set aside for gas</span>}
                <span>
                  {BRAND.tickerTag}: {d.token ? fmtUnits(d.tokenBal ?? 0n) : "switching on soon"}
                </span>
              </p>
            </div>
            {d.hype === 0n && (
              <Notice kind="info" title="Add HYPE to start">
                <p>
                  Send HYPE to this address from any wallet or exchange that supports Elysium.
                  {IS_LOCAL_RPC ? " On a local fork, use anvil_setBalance." : ""} Gas and fees are paid from it.{" "}
                  <button type="button" className="btn-text" onClick={() => open("receive", true)}>
                    Show my address
                  </button>
                </p>
              </Notice>
            )}
            <div className="wallet-actions" role="group" aria-label="Actions">
              {MAIN.map((a) => (
                <button key={a.id} type="button" aria-pressed={panel === a.id} onClick={() => open(a.id, true)}>
                  <Glyph d={a.icon} />
                  {a.label}
                </button>
              ))}
            </div>
          </section>
          <OpStatus />
          <section className="wallet-panel" ref={panelRef} aria-labelledby="panel-h" tabIndex={-1}>
            <div className="wallet-panel-head">
              <h2 id="panel-h">{title}</h2>
              <p>{sub}</p>
            </div>
            {panel === "send" && <SendPanel />}
            {panel === "receive" && <ReceivePanel address={d.address} />}
            {panel === "trade" && <TradePanel />}
            {panel === "stake" && <StakePanel />}
            {panel === "keys" && <KeysPanel />}
            {panel === "guardians" && <GuardiansPanel />}
            {panel === "inheritance" && <InheritancePanel />}
            {panel === "agents" && <SessionsPanel />}
            {panel === "messages" && <MessagesPanel />}
            {panel === "otc" && <OtcPanel />}
          </section>
        </div>
        <aside className="wallet-side" aria-label="Account details">
          <div className={`meter-card ${low ? "is-low" : ""}`}>
            <p className="wallet-balance-label">Signatures left</p>
            <p className="big">{d.keysLeft.toLocaleString("en-US")}</p>
            <KeySheet burned={d.burned} reserved={d.reserved} next={d.next < KEYS_PER_TREE ? d.next : undefined} compact label={`${d.keysLeft} of ${KEYS_PER_TREE} one-time keys left`} />
            <p>
              {low
                ? "Running low. Refresh the set before it runs out; your address stays the same."
                : `Each transaction uses one. You'll be asked to refresh the set when ${ROTATE_AT} are left.`}
            </p>
          </div>
          <nav className="more" aria-labelledby="more-h">
            <h2 id="more-h">Safety and extras</h2>
            <ul>
              {MORE.map((m) => (
                <li key={m.id}>
                  <button type="button" aria-pressed={panel === m.id} onClick={() => open(m.id, true)}>
                    <strong>{m.label}</strong>
                    <span>{m.desc}</span>
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <path d="M6 3.5 10.5 8 6 12.5" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
          <div className="facts">
            <Readout
              rows={[
                ["Fee per transaction", d.opFee !== undefined ? (d.opFee === 0n ? "none" : fmtHype(d.opFee)) : "–"],
                ["Tier", !d.token ? <span className="muted">switching on soon</span> : d.tier !== undefined ? String(d.tier) : <span className="muted">–</span>],
                ["Key set", `#${d.epoch}`],
                ["Contract", d.deployed ? "deployed" : "not yet"],
              ]}
            />
          </div>
        </aside>
      </div>
    </OpProvider>
  );
}

function ReceivePanel({ address }: { address: string }) {
  return (
    <div className="receive">
      <p className="receive-addr">{address}</p>
      <div className="actions">
        <CopyButton value={address} label="Copy address" />
        <a className="btn-text" href={explorerAddress(address)} target="_blank" rel="noreferrer">
          View on the explorer
        </a>
      </div>
      <Notice kind="warn" title="Elysium only">
        <p>
          Send HYPE or Elysium tokens on Elysium (chain {chain.id}). Funds sent on another network will not arrive here. The
          address is the same on every EVM chain, but this account only exists on Elysium.
        </p>
      </Notice>
    </div>
  );
}
