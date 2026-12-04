import { useState } from "react";
import { EXTERNAL } from "@sdk/addresses.js";
import { collectsCreatorFees, planBuyback } from "@sdk/keeper.js";
import { feeCollectorAbi, quantumCanaryAbi } from "@sdk/abi.js";
import { BRAND } from "../brand";
import { DEPLOYMENT } from "../config";
import { useApp } from "../state";
import { useAsync } from "../lib/hooks";
import { readCollector, readStakingTotals, type CollectorStats } from "../lib/reads";
import { errMsg, fmtBps, fmtDate, fmtDuration, fmtHype, fmtUnits } from "../lib/format";
import { publicClient } from "../lib/clients";
import { useWalletTx } from "../lib/useWalletTx";
import { Addr, ErrorLine, Loading, NotDeployed, Readout, Section, Val } from "../components/ui";
import { GasWalletBar, TxState } from "../components/GasWallet";

export default function Flywheel() {
  const collector = useAsync(readCollector, [], { interval: 30_000, enabled: !!DEPLOYMENT.feeCollector });
  const staking = useAsync(readStakingTotals, [], { interval: 60_000, enabled: !!(DEPLOYMENT.staking || DEPLOYMENT.hub) });
  const { canary } = useApp();
  const s = collector.data;

  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">The keyless treasury</h1>
        <p className="lede">
          Account fees go to the FeeCollector, a contract nobody holds a key to. Anyone can split them by its fixed rules and
          run the buyback. The wallet that presses the button only pays gas.
        </p>
      </header>

      {!DEPLOYMENT.feeCollector ? (
        <Section id="split" title="Where the fees go">
          <SplitBars stakers={3000} canary={1000} ops={1000} note="Planned split." />
          <NotDeployed what="FeeCollector" />
        </Section>
      ) : (
        <>
          {collector.loading && !s && <Loading />}
          {collector.error && !s && <ErrorLine error={collector.error} onRetry={collector.reload} />}
          {s && (
            <>
              <Section id="split" title="Where the fees go" aside={<p>Split changes need a 48-hour public timelock.</p>}>
                <SplitBars stakers={s.stakersBps} canary={s.canaryBps} ops={s.opsBps} />
                {s.pendingSplit && <PendingSplit s={s} onApplied={collector.reload} />}
              </Section>
              <Section id="totals" title="Totals">
                <div className="two-col">
                  <Readout
                    rows={[
                      [`${BRAND.launchpad.name} fees claimed`, fmtHype(s.totalMontraClaimed)],
                      ["Paid to stakers", fmtHype(s.totalToStakers)],
                      ["Paid to the canary bounty", fmtHype(s.totalToCanary)],
                      ["Paid to operations", fmtHype(s.totalToOps)],
                      ["Spent on buybacks", fmtHype(s.totalHypeSpent)],
                      [`${BRAND.tickerTag} burned`, `${fmtUnits(s.totalBurned, 18, 2)} ${BRAND.ticker}`],
                    ]}
                  />
                  <Readout
                    rows={[
                      ["Waiting to be split", fmtHype(s.distributable)],
                      ["Buyback reserve", fmtHype(s.buybackReserve)],
                      ["Max per buyback", fmtHype(s.maxBuybackIn)],
                      ["Max price move per buyback", fmtBps(s.maxImpactBps)],
                      ["Min time between buybacks", fmtDuration(Number(s.minBuybackInterval))],
                      ["Last buyback", s.lastBuyback > 0n ? fmtDate(s.lastBuyback) : "never"],
                      [
                        "Total staked",
                        <Val loading={staking.loading && !staking.data} error={staking.data ? undefined : staking.error}>
                          {staking.data ? `${fmtUnits(staking.data.totalStaked, 18, 0)} ${BRAND.ticker}` : "launching soon"}
                        </Val>,
                      ],
                      [
                        "HYPE rewards to stakers, all time",
                        <Val loading={staking.loading && !staking.data} error={staking.data ? undefined : staking.error}>
                          {staking.data ? fmtHype(staking.data.totalRewards) : "launching soon"}
                        </Val>,
                      ],
                      ["Canary bounty", <Val error={canary.data ? undefined : canary.error}>{fmtHype(canary.data?.bounty)}</Val>],
                      ["FeeCollector", <Addr a={DEPLOYMENT.feeCollector!} />],
                    ]}
                  />
                </div>
              </Section>
              <Keeper s={s} reload={collector.reload} />
            </>
          )}
        </>
      )}
    </>
  );
}

function SplitBars({ stakers, canary, ops, note }: { stakers: number; canary: number; ops: number; note?: string }) {
  const buy = Math.max(0, 10_000 - stakers - canary - ops);
  const rows = [
    { k: "stakers", label: "HYPE yield for stakers", v: stakers },
    { k: "canary", label: "Canary bounty", v: canary },
    { k: "ops", label: "Operations", v: ops },
    { k: "buyback", label: `Buy back and burn ${BRAND.tickerTag}`, v: buy },
  ];
  return (
    <div className="split">
      <div className="stackbar" role="img" aria-label={rows.map((r) => `${r.label} ${fmtBps(r.v)}`).join(", ")}>
        {rows.map((r) => (r.v > 0 ? <span key={r.k} className={`seg seg-split-${r.k}`} style={{ width: `${r.v / 100}%` }} /> : null))}
      </div>
      <ul className="legend">
        {rows.map((r) => (
          <li key={r.k}>
            <span className={`swatch seg-split-${r.k}`} aria-hidden="true" />
            {r.label} <span className="mono">{fmtBps(r.v)}</span>
          </li>
        ))}
      </ul>
      {note && <p className="note">{note}</p>}
    </div>
  );
}

function PendingSplit({ s, onApplied }: { s: CollectorStats; onApplied: () => void }) {
  const p = s.pendingSplit!;
  const tx = useWalletTx();
  const now = Math.floor(Date.now() / 1000);
  const ready = Number(p.eta) <= now;
  return (
    <div className="pending">
      <p>
        <strong>Scheduled change:</strong> stakers {fmtBps(p.stakersBps)}, canary {fmtBps(p.canaryBps)}, operations{" "}
        {fmtBps(p.opsBps)} (treasury <Addr a={p.ops} />). {ready ? "The timelock has passed; anyone can apply it." : `Can be applied ${fmtDate(p.eta)} (in ${fmtDuration(Number(p.eta) - now)}).`}
      </p>
      {ready && (
        <button
          className="btn btn-small"
          type="button"
          disabled={!!tx.state.busy}
          onClick={async () => {
            await tx.run("Apply split", { address: DEPLOYMENT.feeCollector!, abi: feeCollectorAbi, functionName: "applySplit" });
            onApplied();
          }}
        >
          Apply scheduled split
        </button>
      )}
      <TxState s={tx.state} />
    </div>
  );
}

function Keeper({ s, reload }: { s: CollectorStats; reload: () => void }) {
  const fc = DEPLOYMENT.feeCollector!;
  const { gas, canary } = useApp();
  const tx = useWalletTx();
  const [plan, setPlan] = useState<{ busy?: boolean; amount?: bigint; error?: string }>({});
  const busy = !!tx.state.busy || !!plan.busy;
  const nextBuyback = Number(s.lastBuyback + s.minBuybackInterval) - Math.floor(Date.now() / 1000);
  const tokenLive = !!(DEPLOYMENT.token || DEPLOYMENT.poolId);
  const poolId = DEPLOYMENT.poolId;
  // only the pool's creator-fee recipient can claim; the button opens only if that is this collector
  const ours = useAsync(() => collectsCreatorFees(publicClient, fc, poolId!), [fc, poolId], { enabled: !!poolId });
  const canClaim = !!poolId && ours.data === true;

  const doBuyback = async () => {
    setPlan({ busy: true });
    try {
      const client = gas.client ?? (await gas.connect());
      const amount = await planBuyback(publicClient, fc, client.account!.address);
      setPlan({ amount });
      if (amount === 0n) return;
      await tx.run("Buyback", { address: fc, abi: feeCollectorAbi, functionName: "buyback", args: [amount] });
      reload();
    } catch (e) {
      setPlan({ error: errMsg(e) });
    }
  };

  return (
    <Section id="keeper" title="Turn the flywheel" aside={<p>All four calls are permissionless. Run them in order.</p>}>
      <GasWalletBar purpose="run the keeper calls" />
      <ol className="keeper">
        <li>
          <div>
            <h3>Claim {BRAND.launchpad.name} fees</h3>
            <p>Pulls accrued creator fees from the {BRAND.launchpad.name} hook into the FeeCollector, when it is the pool's recipient.</p>
            {!poolId && <p className="muted">Opens when {BRAND.tickerTag} is switched on in the contracts.</p>}
            {poolId && ours.data === false && (
              <p className="muted">
                {BRAND.tickerTag}'s creator fees go to the wallet that launched the pool, not to the FeeCollector, so there is nothing to
                claim here.
              </p>
            )}
          </div>
          <button
            className="btn"
            type="button"
            disabled={busy || !canClaim}
            onClick={async () => {
              await tx.run("Claim fees", {
                address: fc,
                abi: feeCollectorAbi,
                functionName: "claimMontraFees",
                args: [EXTERNAL.montra.hook, poolId!],
              });
              reload();
            }}
          >
            Claim fees
          </button>
        </li>
        <li>
          <div>
            <h3>Distribute</h3>
            <p>
              Splits <span className="mono">{fmtHype(s.distributable)}</span> by the rules above.
            </p>
          </div>
          <button
            className="btn"
            type="button"
            disabled={busy || s.distributable === 0n}
            onClick={async () => {
              await tx.run("Distribute", { address: fc, abi: feeCollectorAbi, functionName: "distribute" });
              reload();
            }}
          >
            Distribute
          </button>
        </li>
        <li>
          <div>
            <h3>Buy back and burn</h3>
            <p>
              Finds the largest amount of the <span className="mono">{fmtHype(s.buybackReserve)}</span> reserve that stays within
              the price-move bound, buys {BRAND.tickerTag} with it and sends it to the burn address.
              {nextBuyback > 0 && ` Next buyback possible in ${fmtDuration(nextBuyback)}.`}
            </p>
            {!tokenLive && <p className="muted">Buybacks start when {BRAND.tickerTag} launches. Until then the reserve just accumulates.</p>}
            {plan.amount === 0n && <p className="muted">No amount fits right now (too soon, or the reserve is empty).</p>}
            {plan.error && <p className="val-error">{plan.error}</p>}
          </div>
          <button className="btn" type="button" disabled={busy || s.buybackReserve === 0n || !tokenLive} onClick={doBuyback}>
            {plan.busy ? "Planning" : "Buy back"}
          </button>
        </li>
        <li>
          <div>
            <h3>Poke the canary</h3>
            <p>Raises the canary's floor to its current balance after the bounty grows.</p>
          </div>
          <button
            className="btn"
            type="button"
            disabled={busy || !DEPLOYMENT.canary}
            onClick={async () => {
              await tx.run("Poke canary", { address: DEPLOYMENT.canary!, abi: quantumCanaryAbi, functionName: "poke" });
              canary.reload();
            }}
          >
            Poke canary
          </button>
        </li>
      </ol>
      <TxState s={tx.state} />
    </Section>
  );
}
