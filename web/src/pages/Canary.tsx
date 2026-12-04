import { useMemo, useState } from "react";
import { getAddress, parseEther, type Address } from "viem";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { deriveCanary, CANARY_ADDRESS, CANARY_TAG } from "@sdk/canary.js";
import { checkExposure } from "@sdk/scanner.js";
import { u256 } from "@sdk/qwots.js";
import { quantumCanaryAbi } from "@sdk/abi.js";
import { BRAND } from "../brand";
import { DEPLOYMENT } from "../config";
import { useApp } from "../state";
import { useAsync } from "../lib/hooks";
import { fmtDate, fmtHype, fmtUnits } from "../lib/format";
import { useWalletTx } from "../lib/useWalletTx";
import { Addr, ErrorLine, Loading, NotDeployed, Notice, Readout, Section, Val } from "../components/ui";
import { GasWalletBar, TxState } from "../components/GasWallet";
import { DonorBoard } from "../components/DonorBoard";

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const hex64 = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");

function modpow(b: bigint, e: bigint, m: bigint) {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

interface Attempt {
  counter: number;
  x: bigint;
  reason?: string;
}

/** Re-runs the derivation step by step (same maths as sdk deriveCanary and QuantumCanary.derive) for display. */
function proveCanary() {
  const t0 = performance.now();
  const tagBytes = new TextEncoder().encode(CANARY_TAG);
  const attempts: Attempt[] = [];
  for (let ctr = 0; ctr < 256; ctr++) {
    const c = new Uint8Array([(ctr >>> 24) & 255, (ctr >>> 16) & 255, (ctr >>> 8) & 255, ctr & 255]);
    const x = BigInt("0x" + bytesToHex(sha256(concatBytes(tagBytes, c))));
    if (x >= P) {
      attempts.push({ counter: ctr, x, reason: "x is not below p" });
      continue;
    }
    const rhs = (((x * x) % P) * x + 7n) % P;
    const root = modpow(rhs, (P + 1n) / 4n, P);
    if ((root * root) % P !== rhs) {
      attempts.push({ counter: ctr, x, reason: "x³ + 7 has no square root mod p, so no curve point has this x" });
      continue;
    }
    attempts.push({ counter: ctr, x });
    const y = root & 1n ? P - root : root;
    const hash = keccak_256(concatBytes(u256(x), u256(y)));
    const address = getAddress("0x" + bytesToHex(hash.slice(12)));
    const sdk = deriveCanary();
    return {
      tagHex: "0x" + bytesToHex(tagBytes),
      counterHex: "0x" + bytesToHex(c),
      attempts,
      counter: ctr,
      x,
      rhs,
      root,
      flipped: !!(root & 1n),
      y,
      hash: "0x" + bytesToHex(hash),
      address,
      sdkMatches: getAddress(sdk.address) === address && sdk.x === x && sdk.y === y,
      constMatches: getAddress(CANARY_ADDRESS) === address,
      ms: performance.now() - t0,
    };
  }
  throw new Error("no point found");
}

export default function Canary() {
  const { canary, qday, previewQDay, setPreviewQDay } = useApp();
  const proof = useMemo(proveCanary, []);
  const c = canary.data?.contract;

  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">The Quantum Canary</h1>
        <p className="lede">
          An address that holds HYPE but has no owner. Its private key was never created, so the only way to move its
          balance is to break secp256k1. If the balance ever drops, that is public proof that Q-Day has arrived.
        </p>
      </header>

      <section className={`canary-status ${qday ? "is-alarm" : ""}`} aria-labelledby="canary-state">
        <div className="canary-state">
          <p className="muted">Status</p>
          <p id="canary-state" className="canary-word">
            {c?.isQDay ? "Q-Day" : previewQDay ? "Q-Day" : c ? "Safe" : canary.data ? "Watching" : "…"}
          </p>
          <p>
            {c?.isQDay
              ? "The balance fell below its floor. The system is in quantum-only mode."
              : previewQDay
                ? "Theme preview only. On-chain, the canary has not fired."
                : c
                  ? "Balance is at or above its recorded floor. ECDSA has not been broken."
                  : "The canary address is live on every EVM chain. The contract that records its floor is not deployed yet."}
          </p>
        </div>
        <div className="canary-readout">
          {canary.error && !canary.data && <ErrorLine error={canary.error} onRetry={canary.reload} />}
          <Readout
            rows={[
              ["Canary address", <Addr a={canary.data?.address ?? CANARY_ADDRESS} full copy />],
              [
                "Bounty (balance)",
                <Val loading={canary.loading && !canary.data} error={canary.data ? undefined : canary.error}>
                  {fmtHype(canary.data?.bounty)}
                </Val>,
              ],
              ["Floor (highest balance seen)", c ? fmtHype(c.floor) : <span className="muted">not deployed yet</span>],
              ["Triggered", c ? (c.triggered ? `yes, ${fmtDate(c.triggeredAt)}` : "no") : <span className="muted">not deployed yet</span>],
              ["Canary contract", DEPLOYMENT.canary ? <Addr a={DEPLOYMENT.canary} /> : <span className="muted">not deployed yet</span>],
            ]}
          />
          {c && (c.pubX !== proof.x || c.pubY !== proof.y) && (
            <ErrorLine error="The contract's public key does not match the derivation below. Do not trust this deployment." />
          )}
        </div>
      </section>

      <Section
        id="proof"
        title="Derivation proof"
        aside={
          <p>
            Computed just now in your browser in <span className="mono">{proof.ms.toFixed(1)} ms</span>. The contract runs the
            same steps on-chain when it is deployed.
          </p>
        }
      >
        <ol className="proof">
          <li>
            <h3>Start from a public tag</h3>
            <p>
              The string <code>{CANARY_TAG}</code>, as UTF-8 bytes:
            </p>
            <pre className="hex">{proof.tagHex}</pre>
          </li>
          <li>
            <h3>Append a 32-bit counter and hash it with SHA-256</h3>
            <p>
              The first counter whose hash is a valid x-coordinate wins. Counter{proof.attempts.length > 1 ? "s" : ""} tried:
            </p>
            <ul className="attempts">
              {proof.attempts.map((a) => (
                <li key={a.counter}>
                  <span className="mono">counter {a.counter}</span>: {a.reason ? `rejected, ${a.reason}.` : "accepted."}
                </li>
              ))}
            </ul>
            <p>
              x = SHA-256(tag ‖ <span className="mono">{proof.counterHex}</span>)
            </p>
            <pre className="hex">{hex64(proof.x)}</pre>
          </li>
          <li>
            <h3>Solve the curve equation y² = x³ + 7 (mod p)</h3>
            <p>
              p is the secp256k1 field prime. x³ + 7 mod p =
            </p>
            <pre className="hex">{hex64(proof.rhs)}</pre>
          </li>
          <li>
            <h3>Take the square root, keep the even one</h3>
            <p>
              Because p ≡ 3 (mod 4), the root is (x³ + 7)<sup>(p+1)/4</sup> mod p.{" "}
              {proof.flipped ? "That root was odd, so y = p − root." : "That root is already even."} Check: y² ≡ x³ + 7. The
              point (x, y) is on the curve.
            </p>
            <pre className="hex">{hex64(proof.y)}</pre>
          </li>
          <li>
            <h3>Hash the public key with keccak256</h3>
            <p>keccak256(x ‖ y), exactly how every Ethereum address is made from a public key:</p>
            <pre className="hex">{proof.hash}</pre>
          </li>
          <li>
            <h3>The last 20 bytes are the address</h3>
            <pre className="hex hex-strong">{proof.address}</pre>
            <ul className="checks">
              <li className={proof.sdkMatches ? "ok" : "bad"}>{proof.sdkMatches ? "Matches" : "Does not match"} the SDK's deriveCanary()</li>
              <li className={proof.constMatches ? "ok" : "bad"}>
                {proof.constMatches ? "Matches" : "Does not match"} the published canary address
              </li>
              {canary.data?.contract && (
                <li className={getAddress(canary.data.address) === proof.address ? "ok" : "bad"}>
                  {getAddress(canary.data.address) === proof.address ? "Matches" : "Does not match"} canary() on the deployed contract
                </li>
              )}
            </ul>
          </li>
        </ol>
      </Section>

      <Section id="why" title="Why nobody can hold this key">
        <div className="prose">
          <p>
            Normally you pick a secret number k first and compute your public point k·G from it. Here the point came first,
            from a hash output nobody can steer. Finding k for a given point is the elliptic-curve discrete logarithm
            problem, which is exactly what Shor's algorithm on a large quantum computer would solve.
          </p>
          <p>
            The QuantumCanary contract derives the point itself, on-chain, when it is deployed, so nobody could have swapped
            in an address they control. The derivation ignores the chain id, so it is the same address on every EVM chain.
          </p>
          <p>
            The contract remembers the highest balance it has seen (the floor). If the balance ever goes below it,{" "}
            <code>isQDay()</code> turns true in that same block, and:
          </p>
          <ul>
            <li>the hub's elliptic-curve admin and the treasury's admin functions freeze;</li>
            <li>guardian approvals from elliptic-curve wallets stop counting, only {BRAND.accountName} guardians do;</li>
            <li>this site switches to its Q-Day theme.</li>
          </ul>
        </div>
      </Section>

      <Section id="limits" title="What the canary cannot tell you">
        <div className="prose">
          <p>
            The canary is a smoke alarm, not a guarantee. When it fires, a key was broken. When it stays quiet, that proves
            nothing:
          </p>
          <ul>
            <li>
              <strong>A real attacker would skip it.</strong> The first parties able to break secp256k1 will go after wallets
              holding far more than this bounty, and taking the canary would announce their capability. The canary can stay
              untouched well after Q-Day.
            </li>
            <li>
              <strong>The bounty is small</strong> next to what is at stake elsewhere, so it mostly catches a researcher or a
              public demonstration, not a quiet attacker.
            </li>
            <li>
              <strong>The protections it switches on are a backstop.</strong> The admin freeze and the guardian rule only
              start when it fires. Do not wait for them: use {BRAND.accountName} guardians from day one and keep large amounts
              out of ordinary wallets now.
            </li>
          </ul>
          <p>
            Other signals to watch: published progress on logical qubits and error rates (the{" "}
            <a href="/qday">Q-Day clock</a> tracks them), old wallets with exposed keys that suddenly move after years of
            silence, and other public canaries on other chains. None of these is wired into the contracts; they are reasons
            to move early, before any alarm.
          </p>
        </div>
      </Section>

      <EverywhereTable />

      <CanaryActions />

      <DonorBoard />

      <Section id="preview" title="Theme preview">
        <label className="toggle">
          <input type="checkbox" checked={previewQDay} onChange={(e) => setPreviewQDay(e.target.checked)} />
          Preview the Q-Day theme in this tab (does not change anything on-chain)
        </label>
      </Section>
    </>
  );
}

function EverywhereTable() {
  const scan = useAsync(() => checkExposure(CANARY_ADDRESS), []);
  return (
    <Section id="everywhere" title="Same address, every chain" aside={<p>No chain has ever seen a transaction sent from it.</p>}>
      {scan.loading && !scan.data && <Loading label="Reading five chains" />}
      {scan.error && !scan.data && <ErrorLine error={scan.error} onRetry={scan.reload} />}
      {scan.data && (
        <div className="table-scroll">
          <table className="data">
            <thead>
              <tr>
                <th scope="col">Chain</th>
                <th scope="col" className="num">
                  Sent txs
                </th>
                <th scope="col" className="num">
                  Balance
                </th>
              </tr>
            </thead>
            <tbody>
              {scan.data.map((r) => (
                <tr key={r.chain}>
                  <td>{r.name}</td>
                  <td className="num mono">{r.error ? "unreachable" : r.nonce}</td>
                  <td className="num mono">{r.error ? "–" : fmtUnits(r.balance, 18, 6)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function CanaryActions() {
  const { canary } = useApp();
  const tx = useWalletTx();
  const [amt, setAmt] = useState("0.1");
  const a = DEPLOYMENT.canary as Address | undefined;
  if (!a)
    return (
      <Section id="act" title="Grow the bounty">
        <NotDeployed what="QuantumCanary contract">
          Funding goes through the contract so the floor rises with it. Until it is deployed, HYPE sent straight to the
          canary address still counts once the contract is live and someone calls poke().
        </NotDeployed>
      </Section>
    );
  const c = canary.data?.contract;
  const after = () => canary.reload();
  let fundValue: bigint | undefined;
  try {
    fundValue = parseEther(amt || "0");
  } catch {
    fundValue = undefined;
  }
  // HYPE sent straight to the address raises the balance but not the floor: the alarm only covers the floor.
  const uncovered = c && canary.data && canary.data.bounty > c.floor ? canary.data.bounty - c.floor : 0n;
  return (
    <Section
      id="act"
      title="Grow the bounty"
      aside={
        <p>
          Permissionless calls. Your browser wallet pays. Always fund through the button: HYPE sent straight to the canary
          address only counts for the alarm after someone pokes.
        </p>
      }
    >
      {uncovered > 0n && (
        <Notice kind="warn" title={`${fmtHype(uncovered)} is not covered by the alarm yet`}>
          <p>
            It was sent straight to the canary address, so the floor did not rise with it. Until someone pokes, that much
            could leave without tripping the alarm. Poke records the full balance as the floor; anyone can do it.
          </p>
        </Notice>
      )}
      <GasWalletBar purpose="call the canary" />
      <div className="action-grid">
        <form
          className="action"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!fundValue) return;
            await tx.run("Fund canary", { address: a, abi: quantumCanaryAbi, functionName: "fund", value: fundValue });
            after();
          }}
        >
          <h3>Fund</h3>
          <p>Sends HYPE to the canary address and raises the floor.</p>
          <label htmlFor="fund-amt" className="sr-only">
            Amount in HYPE
          </label>
          <div className="input-unit">
            <input id="fund-amt" className="input mono" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} />
            <span>HYPE</span>
          </div>
          <button className="btn" type="submit" disabled={!!tx.state.busy || !fundValue}>
            Fund canary
          </button>
        </form>
        <div className="action">
          <h3>Poke</h3>
          <p>Records the current balance as the floor after a direct transfer.</p>
          <button
            className={uncovered > 0n ? "btn btn-primary" : "btn"}
            type="button"
            disabled={!!tx.state.busy}
            onClick={async () => {
              await tx.run("Poke canary", { address: a, abi: quantumCanaryAbi, functionName: "poke" });
              after();
            }}
          >
            Poke canary
          </button>
        </div>
        <div className="action">
          <h3>Trigger</h3>
          <p>Only possible once the balance is below the floor. Marks Q-Day permanently.</p>
          <button
            className="btn btn-alarm"
            type="button"
            disabled={!!tx.state.busy || !c || !(canary.data!.bounty < c.floor) || c.triggered}
            onClick={async () => {
              await tx.run("Trigger Q-Day", { address: a, abi: quantumCanaryAbi, functionName: "trigger" });
              after();
            }}
          >
            Trigger Q-Day
          </button>
        </div>
      </div>
      <TxState s={tx.state} />
    </Section>
  );
}
