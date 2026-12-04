import { useState } from "react";
import { encodeFunctionData, erc20Abi, formatUnits } from "viem";
import { encodeExecute, encodeBatch } from "@sdk/account.js";
import { quantumStakingAbi } from "@sdk/abi.js";
import { BRAND } from "../../../brand";
import { fmtDate, fmtDuration, fmtHype, fmtUnits } from "../../../lib/format";
import { Field, Readout, TokenSoon } from "../../../components/ui";
import { SignNote, SubmitButton, useOps } from "../ops";
import { parseAmount } from "./util";

export function StakePanel() {
  const { data, run, busy } = useOps();
  const [stakeAmt, setStakeAmt] = useState("");
  const [unstakeAmt, setUnstakeAmt] = useState("");
  const staking = data.staking;
  const token = data.token;
  if (!staking || !token) return <TokenSoon>Staking {BRAND.tickerTag} for tiers and HYPE yield opens when staking is switched on.</TokenSoon>;

  const s = parseAmount(stakeAmt);
  const u = parseAmount(unstakeAmt);
  const now = Math.floor(Date.now() / 1000);
  const pend = data.pending;
  const canWithdraw = !!pend && pend.amount > 0n && pend.unlockAt <= now;
  const p = data.params;
  const staked = data.staked ?? 0n;
  const nextTier = p ? [p.tier1, p.tier2, p.tier3].find((t) => staked < t) : undefined;
  const stakeLimit = (data.tokenBal ?? 0n);

  return (
    <div className="panel-stack">
      <Readout
        rows={[
          ["Staked", `${fmtUnits(staked)} ${BRAND.ticker}`],
          ["Tier", data.tier !== undefined ? String(data.tier) : "–"],
          ["Next tier", nextTier !== undefined ? `${fmtUnits(nextTier - staked, 18, 0)} ${BRAND.ticker} more` : p ? "top tier reached" : "–"],
          ["HYPE yield to claim", fmtHype(data.earned, 6)],
          [
            "Unstaking",
            pend && pend.amount > 0n
              ? `${fmtUnits(pend.amount)} ${BRAND.ticker}, ${pend.unlockAt <= now ? "ready to withdraw" : `unlocks ${fmtDate(pend.unlockAt)} (in ${fmtDuration(pend.unlockAt - now)})`}`
              : "nothing pending",
          ],
        ]}
      />

      <form
        className="panel-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!s) return;
          const ok = await run(
            `Stake ${fmtUnits(s)} ${BRAND.ticker}`,
            encodeBatch([
              { target: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [staking, s] }) },
              { target: staking, value: 0n, data: encodeFunctionData({ abi: quantumStakingAbi, functionName: "stake", args: [s] }) },
            ]),
          );
          if (ok) setStakeAmt("");
        }}
      >
        <h3>Stake</h3>
        <Field label="Amount" htmlFor="stake-amt" hint={`In the account: ${fmtUnits(stakeLimit)} ${BRAND.ticker}`}>
          <div className="input-unit">
            <input id="stake-amt" className="input mono" inputMode="decimal" placeholder="0.0" value={stakeAmt} onChange={(e) => setStakeAmt(e.target.value)} />
            <button type="button" className="btn-text" onClick={() => setStakeAmt(formatUnits(stakeLimit, 18))}>
              Max
            </button>
          </div>
        </Field>
        {s !== undefined && s > stakeLimit && <p className="val-error">That is more than the account holds.</p>}
        <SignNote />
        <SubmitButton disabled={!s || s > stakeLimit}>Sign and stake</SubmitButton>
      </form>

      <form
        className="panel-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!u) return;
          const ok = await run(
            `Request unstake of ${fmtUnits(u)} ${BRAND.ticker}`,
            encodeExecute(staking, 0n, encodeFunctionData({ abi: quantumStakingAbi, functionName: "requestUnstake", args: [u] })),
          );
          if (ok) setUnstakeAmt("");
        }}
      >
        <h3>Request unstake</h3>
        <p className="muted">Starts a 7-day cooldown. Your tier drops as soon as you request.</p>
        <Field label="Amount" htmlFor="unstake-amt">
          <div className="input-unit">
            <input id="unstake-amt" className="input mono" inputMode="decimal" placeholder="0.0" value={unstakeAmt} onChange={(e) => setUnstakeAmt(e.target.value)} />
            <button type="button" className="btn-text" onClick={() => setUnstakeAmt(formatUnits(staked, 18))}>
              Max
            </button>
          </div>
        </Field>
        {u !== undefined && u > staked && <p className="val-error">That is more than you have staked.</p>}
        <SubmitButton disabled={!u || u > staked}>Sign and request unstake</SubmitButton>
      </form>

      <div className="panel-form">
        <h3>Withdraw and claim</h3>
        <div className="actions">
          <button
            type="button"
            className="btn"
            disabled={busy || !canWithdraw}
            onClick={() => run("Withdraw unstaked tokens", encodeExecute(staking, 0n, encodeFunctionData({ abi: quantumStakingAbi, functionName: "withdraw" })))}
          >
            Withdraw {pend && pend.amount > 0n ? `${fmtUnits(pend.amount)} ${BRAND.ticker}` : ""}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || !data.earned}
            onClick={() => run("Claim HYPE yield", encodeExecute(staking, 0n, encodeFunctionData({ abi: quantumStakingAbi, functionName: "claim" })))}
          >
            Claim {fmtHype(data.earned, 6)}
          </button>
        </div>
        <p className="note">Each button is a separate operation and burns one key.</p>
      </div>
    </div>
  );
}
