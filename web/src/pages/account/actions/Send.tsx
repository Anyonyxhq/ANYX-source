import { useState } from "react";
import { isAddress, getAddress } from "viem";
import { encodeExecute } from "@sdk/account.js";
import { fmtHype } from "../../../lib/format";
import { Field } from "../../../components/ui";
import { SignNote, SubmitButton, sendableEstimate, useOps } from "../ops";
import { parseAmount } from "./util";

export function SendPanel() {
  const { data, run, sponsored } = useOps();
  const [to, setTo] = useState("");
  const [amt, setAmt] = useState("");
  const value = parseAmount(amt);
  const validTo = isAddress(to.trim());
  const sendable = sendableEstimate(data, sponsored && !!data.sponsorEligible);
  const overBalance = value !== undefined && value > data.hype;
  const overSendable = !overBalance && value !== undefined && sendable !== undefined && value > sendable;
  const tooMuch = overBalance || overSendable;
  const hint =
    sendable === undefined
      ? `Balance ${fmtHype(data.hype)}. Gas and the protocol fee are paid from it too.`
      : `About ${fmtHype(sendable, 6)} can be sent after gas and the protocol fee (balance ${fmtHype(data.hype)}).`;

  return (
    <form
      className="panel-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!validTo || !value) return;
        const ok = await run(`Send ${amt} HYPE`, encodeExecute(getAddress(to.trim()), value));
        if (ok) setAmt("");
      }}
    >
      <Field label="Recipient" htmlFor="send-to">
        <input id="send-to" className="input mono" placeholder="0x…" value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} aria-invalid={!!to && !validTo} />
      </Field>
      <Field label="Amount" htmlFor="send-amt" hint={hint}>
        <div className="input-unit">
          <input id="send-amt" className="input mono" inputMode="decimal" placeholder="0.0" value={amt} onChange={(e) => setAmt(e.target.value)} />
          <span>HYPE</span>
        </div>
      </Field>
      {!!to && !validTo && <p className="val-error">Enter a valid 0x address.</p>}
      {overBalance && <p className="val-error">That is more than the account holds.</p>}
      {overSendable && <p className="val-error">That leaves too little for gas and the protocol fee. About {fmtHype(sendable, 6)} can be sent.</p>}
      <SignNote />
      <SubmitButton disabled={!validTo || !value || tooMuch}>Sign and send HYPE</SubmitButton>
    </form>
  );
}
