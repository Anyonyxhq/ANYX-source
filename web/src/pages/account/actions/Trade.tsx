import { useState } from "react";
import { encodeFunctionData, erc20Abi, parseUnits, type Address } from "viem";
import { encodeExecute, encodeBatch } from "@sdk/account.js";
import { EXTERNAL, poolKeyFor } from "@sdk/addresses.js";
import { montraRouterAbi } from "@sdk/abi.js";
import { BRAND } from "../../../brand";
import { useAsync } from "../../../lib/hooks";
import { fmtHype, fmtUnits } from "../../../lib/format";
import { Field, TokenSoon } from "../../../components/ui";
import { SignNote, SubmitButton, useOps } from "../ops";
import { MAX_U128, parseAmount } from "./util";

/** Price of the token in HYPE (18-decimal fixed point) from the Montra API, if its pool is HYPE-quoted. */
async function montraPrice(token: Address): Promise<bigint | null> {
  const r = await fetch(`${EXTERNAL.montra.api}/api/tokens/${token.toLowerCase()}`);
  if (!r.ok) return null;
  const j = (await r.json()) as { price?: string; quote?: { native?: boolean } };
  if (!j.price || j.quote?.native === false) return null;
  const [i, f = ""] = j.price.split(".");
  const p = parseUnits(`${i}.${f.slice(0, 18)}`, 18);
  return p > 0n ? p : null;
}

export function TradePanel() {
  const { data, run } = useOps();
  const token = data.token;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState("5");
  const [minManual, setMinManual] = useState("");
  const [noProtection, setNoProtection] = useState(false);
  const price = useAsync(() => montraPrice(token!), [token], { enabled: !!token, interval: 30_000 });

  if (!token) return <TokenSoon>Buying and selling {BRAND.tickerTag} from this account opens at launch.</TokenSoon>;

  const amountIn = parseAmount(amt);
  const slipBps = Math.round(Number(slip) * 100);
  const slipOk = Number.isFinite(slipBps) && slipBps >= 0 && slipBps <= 5000;
  let expected: bigint | undefined;
  if (amountIn && price.data) expected = side === "buy" ? (amountIn * 10n ** 18n) / price.data : (amountIn * price.data) / 10n ** 18n;
  const manual = parseAmount(minManual);
  const minOut = manual ?? (expected !== undefined && slipOk ? (expected * BigInt(10_000 - slipBps)) / 10_000n : undefined);
  const outUnit = side === "buy" ? BRAND.ticker : "HYPE";
  const balance = side === "buy" ? data.hype : data.tokenBal ?? 0n;
  const tooMuch = amountIn !== undefined && amountIn > balance;
  const needsAck = minOut === undefined;
  const can = !!amountIn && !tooMuch && amountIn <= MAX_U128 && (!needsAck || noProtection);

  const submit = async () => {
    if (!amountIn) return;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 20 * 60);
    const swap = (zeroForOne: boolean) =>
      encodeFunctionData({
        abi: montraRouterAbi,
        functionName: "swapExactIn",
        args: [{ key: poolKeyFor(token), zeroForOne, amountIn, minAmountOut: minOut ?? 0n, recipient: data.address, deadline }],
      });
    const ok =
      side === "buy"
        ? await run(`Buy ${BRAND.ticker} with ${amt} HYPE`, encodeExecute(EXTERNAL.montra.router, amountIn, swap(true)))
        : await run(
            `Sell ${amt} ${BRAND.ticker}`,
            encodeBatch([
              { target: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [EXTERNAL.montra.router, amountIn] }) },
              { target: EXTERNAL.montra.router, value: 0n, data: swap(false) },
            ]),
          );
    if (ok) setAmt("");
  };

  return (
    <form
      className="panel-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (can) submit();
      }}
    >
      <fieldset className="segmented">
        <legend className="sr-only">Side</legend>
        <label className={side === "buy" ? "is-on" : ""}>
          <input type="radio" name="side" checked={side === "buy"} onChange={() => setSide("buy")} />
          Buy {BRAND.ticker}
        </label>
        <label className={side === "sell" ? "is-on" : ""}>
          <input type="radio" name="side" checked={side === "sell"} onChange={() => setSide("sell")} />
          Sell {BRAND.ticker}
        </label>
      </fieldset>
      <Field
        label={side === "buy" ? "Pay" : "Sell"}
        htmlFor="trade-amt"
        hint={side === "buy" ? `Available ${fmtHype(data.hype)}` : `Available ${fmtUnits(data.tokenBal ?? 0n)} ${BRAND.ticker}`}
      >
        <div className="input-unit">
          <input id="trade-amt" className="input mono" inputMode="decimal" placeholder="0.0" value={amt} onChange={(e) => setAmt(e.target.value)} />
          <span>{side === "buy" ? "HYPE" : BRAND.ticker}</span>
        </div>
      </Field>
      <div className="field-row">
        <Field label="Slippage" htmlFor="trade-slip">
          <div className="input-unit">
            <input id="trade-slip" className="input mono" inputMode="decimal" value={slip} onChange={(e) => setSlip(e.target.value)} />
            <span>%</span>
          </div>
        </Field>
        <Field label="Minimum received (optional)" htmlFor="trade-min" hint="Overrides the slippage setting.">
          <div className="input-unit">
            <input id="trade-min" className="input mono" inputMode="decimal" placeholder="auto" value={minManual} onChange={(e) => setMinManual(e.target.value)} />
            <span>{outUnit}</span>
          </div>
        </Field>
      </div>
      <p className="quote">
        {price.loading && !price.data
          ? `Fetching the ${BRAND.launchpad.name} price`
          : price.data
            ? <>Price <span className="mono">{fmtUnits(price.data, 18, 10)} HYPE</span> per {BRAND.ticker} ({BRAND.launchpad.name} API). Expected about <span className="mono">{expected !== undefined ? `${fmtUnits(expected)} ${outUnit}` : "–"}</span> before pool fees; minimum <span className="mono">{minOut !== undefined ? `${fmtUnits(minOut)} ${outUnit}` : "–"}</span>.</>
            : `No ${BRAND.launchpad.name} price available for this token. Set a minimum received, or accept no price protection.`}
      </p>
      {needsAck && amountIn && (
        <label className="toggle">
          <input type="checkbox" checked={noProtection} onChange={(e) => setNoProtection(e.target.checked)} />
          Swap with no minimum. I accept that the price can move against me.
        </label>
      )}
      {tooMuch && <p className="val-error">That is more than the account holds.</p>}
      {!slipOk && <p className="val-error">Slippage must be between 0 and 50%.</p>}
      <SignNote />
      <SubmitButton disabled={!can}>{side === "buy" ? `Sign and buy ${BRAND.ticker}` : `Sign and sell ${BRAND.ticker}`}</SubmitButton>
      <p className="note">
        Swaps go through the {BRAND.launchpad.name} router <span className="mono">{EXTERNAL.montra.router.slice(0, 10)}…</span>. Selling batches an approval and the swap into one operation, so it burns one key.
      </p>
    </form>
  );
}
