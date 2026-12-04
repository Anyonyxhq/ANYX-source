import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { encodeBatch, encodeExecute } from "@sdk/account.js";
import { kemKeysFromMaster } from "@sdk/mlkem.js";
import {
  OTC_NATIVE,
  encodeMailboxSend,
  encodeOtcCancel,
  encodeOtcRefund,
  newOtcSalt,
  otcCommitment,
  otcMakerCalls,
  otcTakerCalls,
  sealOtcTerms,
  type OtcTerms,
} from "@sdk/extras.js";
import { BRAND } from "../brand";
import { ACCOUNTS_LIVE, DEPLOYMENT, chain } from "../config";
import { useAccount } from "../state";
import { useAsync } from "../lib/hooks";
import { fmtDate, fmtHype, fmtUnits, short } from "../lib/format";
import {
  encapsulationKey,
  readMyOrders,
  readSealedOffers,
  saveRecord,
  termsFromJson,
  termsToJson,
  tokenMeta,
  type MakerRecord,
  type MyOrder,
  type SealedOffer,
  type TokenMeta,
} from "../lib/otc";
import { AssetPicker } from "../components/AssetPicker";
import { CORE_ASSETS, STOCK_ASSETS, assetList, findAsset, type Asset } from "../lib/assets";
import { useData } from "../lib/data";
import { Addr, ComingSoon, ErrorLine, Field, Loading, NotDeployed, Notice, Section } from "../components/ui";
import { readAccount } from "./account/data";
import { OpProvider, OpStatus, SignNote, SubmitButton, useOps } from "./account/ops";
import { parseAmount } from "./account/actions/util";

export default function Otc() {
  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">Sealed OTC</h1>
        <p className="lede">
          Trade HYPE, crypto and tokenized stocks on Elysium directly with one counterparty. You escrow what you sell; the price and the buyer stay sealed off-chain,
          delivered with ML-KEM-768 to the buyer's {BRAND.accountName}, until the buyer fills. Both sides settle in one
          transaction. No admin, no fee.
        </p>
      </header>
      <Body />
    </>
  );
}

function Body() {
  const { status, wallet } = useAccount();
  const otc = DEPLOYMENT.sealedOtc;
  if (!otc)
    return (
      <ComingSoon what="Sealed OTC">
        The escrow contract is built and tested. This page switches on once it is deployed to Elysium mainnet.
      </ComingSoon>
    );
  if (!ACCOUNTS_LIVE) return <NotDeployed what={`${BRAND.accountName} factory`} />;
  if (!DEPLOYMENT.mailbox) return <NotDeployed what="QuantumMailbox">Sealed terms travel through the mailbox.</NotDeployed>;
  if (status !== "unlocked" || !wallet)
    return (
      <Notice kind="info" title={`Unlock your ${BRAND.accountName} first`}>
        <p>Offers are made, sealed and filled from your {BRAND.accountName}, with its post-quantum keys. Unlock or create it, then come back here.</p>
        <p>
          <a className="btn btn-primary" href="/account">
            {status === "locked" ? "Unlock my account" : `Open a ${BRAND.accountName}`}
          </a>
        </p>
      </Notice>
    );
  return <Dashboard otc={otc} mailbox={DEPLOYMENT.mailbox} />;
}

function Dashboard({ otc, mailbox }: { otc: Address; mailbox: Address }) {
  const { wallet, version } = useAccount();
  const acct = useAsync(() => readAccount(wallet!), [wallet, version], { interval: 30_000 });
  const d = acct.data;
  if (!d) return acct.error ? <ErrorLine error={acct.error} onRetry={acct.reload} /> : <Loading label="Reading your account" />;
  return (
    <OpProvider data={d} onDone={acct.reload}>
      <p className="muted">
        Trading as <Addr a={d.address} /> ({fmtHype(d.hype)}).
      </p>
      <OpStatus />
      <OtcTools otc={otc} mailbox={mailbox} where={<a href="/account">Account page</a>} />
    </OpProvider>
  );
}

/** Make, receive and settle offers. Needs an OpProvider (the account page or the dashboard above). */
function OtcTools({ otc, mailbox, where }: { otc: Address; mailbox: Address; where: ReactNode }) {
  const { data } = useOps();
  return (
    <>
      {(!data.mailKey || data.mailKey === "0x") && (
        <Notice kind="warn" title="Publish your message key to receive offers">
          <p>Makers can only seal terms to you once your ML-KEM key is published. Do it in Sealed messages on the {where}.</p>
        </Notice>
      )}
      <MakeOffer otc={otc} mailbox={mailbox} />
      <Offers otc={otc} mailbox={mailbox} />
      <Orders otc={otc} mailbox={mailbox} />
    </>
  );
}

/** Sealed OTC inside the account dashboard, right after the account is opened. */
export function OtcPanel() {
  const otc = DEPLOYMENT.sealedOtc;
  if (!otc)
    return (
      <ComingSoon what="Sealed OTC">
        The escrow contract is built and tested. This switches on once it is deployed to Elysium mainnet.
      </ComingSoon>
    );
  if (!DEPLOYMENT.mailbox) return <NotDeployed what="QuantumMailbox">Sealed terms travel through the mailbox.</NotDeployed>;
  return <OtcTools otc={otc} mailbox={DEPLOYMENT.mailbox} where={<>Safety and extras list</>} />;
}

// ───────────────────────────── maker ─────────────────────────────

function AssetInput({ id, label, token, setToken, amount, setAmount, meta, assets }: {
  id: string;
  label: string;
  token: string;
  setToken: (s: string) => void;
  amount: string;
  setAmount: (s: string) => void;
  meta?: TokenMeta;
  assets: Asset[];
}) {
  return (
    <fieldset className="otc-asset">
      <legend>{label}</legend>
      <AssetPicker id={`${id}-asset`} label="Asset" value={token} onChange={setToken} assets={assets} unlistedSymbol={meta?.symbol} />
      <Field label="Amount" htmlFor={`${id}-amt`}>
        <div className="input-unit">
          <input id={`${id}-amt`} className="input mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <span>{meta?.symbol ?? ""}</span>
        </div>
      </Field>
    </fieldset>
  );
}

function useAsset(initial: string) {
  const [token, setToken] = useState(initial);
  const [amount, setAmount] = useState("");
  const addr = isAddress(token.trim()) ? getAddress(token.trim()) : undefined;
  const meta = useAsync(() => (addr ? tokenMeta(addr) : Promise.resolve(undefined)), [addr]);
  const value = meta.data && addr ? parseAmount(amount, meta.data.decimals) : undefined;
  return { token, setToken, amount, setAmount, addr, meta: meta.data, metaError: meta.error, value };
}

/** The vetted Elysium assets plus the launchpad tokens from the index file. */
function useAssets(): Asset[] {
  const idx = useData("exposure");
  return useMemo(() => assetList(idx.data?.tokens ?? []), [idx.data]);
}

function MakeOffer({ otc, mailbox }: { otc: Address; mailbox: Address }) {
  const { data, run } = useOps();
  const assets = useAssets();
  const sell = useAsset(OTC_NATIVE);
  const buy = useAsset(CORE_ASSETS[2].address);
  const [open, setOpen] = useState(false);
  const [taker, setTaker] = useState("");
  const [deliverTo, setDeliverTo] = useState("");
  const [hours, setHours] = useState("24");
  const [err, setErr] = useState<string>();
  const [created, setCreated] = useState<MakerRecord>();

  const recipient = open ? deliverTo.trim() : taker.trim();
  const h = Number(hours);
  const problems: string[] = [];
  if (!sell.addr && sell.token) problems.push("The token you sell is not a valid address.");
  if (!buy.addr && buy.token) problems.push("The token you ask for is not a valid address.");
  if (sell.metaError) problems.push(`Cannot read the token you sell: ${sell.metaError}`);
  if (buy.metaError) problems.push(`Cannot read the token you ask for: ${buy.metaError}`);
  if (sell.addr && buy.addr && sell.addr === buy.addr && (sell.amount || buy.amount)) problems.push("Sell and ask assets must differ.");
  if (!Number.isFinite(h) || h < 1 || h > 24 * 90) problems.push("Expiry must be between 1 hour and 90 days.");
  if (recipient && !isAddress(recipient)) problems.push(open ? "The address to deliver the terms to is not valid." : "The taker is not a valid address.");
  if (recipient && isAddress(recipient) && getAddress(recipient) === data.address) problems.push("You cannot trade with yourself.");
  const ready = !problems.length && !!sell.value && !!buy.value && !!sell.addr && !!buy.addr && isAddress(recipient);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(undefined);
    if (!ready) return;
    const to = getAddress(recipient);
    // The terms can only be delivered if the recipient has published an ML-KEM key: check before escrowing anything.
    if (!(await encapsulationKey(mailbox, to).catch(() => undefined))) {
      setErr(`${short(to, 6)} has not published a sealed-message key, so the terms could not be delivered. Ask them to publish it first.`);
      return;
    }
    const terms: OtcTerms = {
      maker: data.address,
      sellToken: sell.addr!,
      sellAmount: sell.value!,
      buyToken: buy.addr!,
      buyAmount: buy.value!,
      taker: open ? zeroAddress : to,
      expiry: BigInt(Math.floor(Date.now() / 1000) + Math.round(h * 3600)),
    };
    const salt = newOtcSalt();
    const rec: MakerRecord = { commitment: otcCommitment(terms, salt), terms: termsToJson(terms), salt, deliverTo: to, createdAt: Date.now() };
    // Saved before signing: without the salt the terms could never be delivered.
    saveRecord(otc, data.address, rec);
    const ok = await run(`Escrow ${fmtUnits(terms.sellAmount, sell.meta!.decimals)} ${sell.meta!.symbol} for an OTC offer`, encodeBatch(otcMakerCalls(otc, terms, salt)));
    if (ok) setCreated(rec);
  };

  return (
    <Section id="make" title="Make an offer" aside={<p>Step 1 escrows what you sell. Step 2 seals the terms to the buyer. Each step is one signed operation.</p>}>
      <form className="panel-form" onSubmit={submit}>
        <div className="two-col">
          <AssetInput id="sell" label="You sell (escrowed now)" {...sell} assets={assets} />
          <AssetInput id="buy" label="You ask for (sealed until the fill)" {...buy} assets={assets} />
        </div>
        <label className="toggle">
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} />
          Open order: anyone who learns the terms can fill it
        </label>
        {open ? (
          <>
            <Notice kind="warn" title="Open orders can be front-run">
              <p>
                Filling reveals the terms on-chain. Someone else can copy them and fill first. You still get your price, but
                the buyer you meant may lose the deal. Name the taker for a private deal.
              </p>
            </Notice>
            <Field label="Deliver the sealed terms to" htmlFor="o-deliver">
              <input id="o-deliver" className="input mono" placeholder="0x…" value={deliverTo} onChange={(e) => setDeliverTo(e.target.value)} spellCheck={false} />
            </Field>
          </>
        ) : (
          <Field label="Taker (only this account can fill)" htmlFor="o-taker" hint="The terms are sealed to this account's published message key.">
            <input id="o-taker" className="input mono" placeholder="0x…" value={taker} onChange={(e) => setTaker(e.target.value)} spellCheck={false} />
          </Field>
        )}
        <Field label="Expires in (hours)" htmlFor="o-exp" hint="After expiry nobody can fill, and anyone can return your escrow. You can cancel at any time before a fill.">
          <input id="o-exp" className="input mono input-short" inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} />
        </Field>
        <p className="note">
          Public from the start: you, what you sell and how much, and the expiry. Sealed until the fill: what you ask, how
          much, and the taker. A fresh random 32-byte salt hides the price; it is kept in this browser so the terms can be
          sent.
        </p>
        {problems.map((p) => (
          <p key={p} className="val-error">
            {p}
          </p>
        ))}
        {err && <ErrorLine error={err} />}
        <SignNote />
        <SubmitButton disabled={!ready}>Sign and escrow</SubmitButton>
      </form>
      {created && (
        <Notice kind="ok" title="Escrowed. Now send the sealed terms">
          <p>Your order is on-chain. Find it under Your orders below and press "Send sealed terms" to deliver the price to {short(created.deliverTo, 6)}.</p>
        </Notice>
      )}
    </Section>
  );
}

// ───────────────────────────── taker ─────────────────────────────

/** Assets whose addresses were checked by hand (lib/assets.ts). Any other token's name and symbol can be copied. */
const LISTED = [...CORE_ASSETS, ...STOCK_ASSETS];
const isListed = (token: Address) => token === OTC_NATIVE || !!findAsset(LISTED, token);

function Amount({ token, amount }: { token: Address; amount: bigint }) {
  const m = useAsync(() => tokenMeta(token), [token]);
  const listed = isListed(token);
  return (
    <>
      <span className="mono">
        {m.data ? `${fmtUnits(amount, m.data.decimals, 6)} ${m.data.symbol}` : `${amount.toString()} units of ${short(token, 4)}`}
      </span>
      {!listed && (
        <>
          {" "}
          <span className="tag tag-muted" title="This token is not on the checked list. Its name and symbol can copy a real token.">Unlisted</span>{" "}
          <span className="mono">{token}</span>
        </>
      )}
    </>
  );
}

function Offers({ otc, mailbox }: { otc: Address; mailbox: Address }) {
  const { data } = useOps();
  const { master, version } = useAccount();
  const sk = useMemo(() => (master ? kemKeysFromMaster(master).secretKey : undefined), [master]);
  const offers = useAsync(() => readSealedOffers(mailbox, otc, data.address, sk!), [mailbox, otc, data.address, version], { enabled: !!sk, interval: 60_000 });
  return (
    <Section id="offers" title="Sealed offers to you" aside={<p>Opened in your browser with your ML-KEM key, then checked against the escrow on-chain before you can fill.</p>}>
      {offers.loading && !offers.data && <Loading label="Opening sealed offers" />}
      {offers.error && !offers.data && <ErrorLine error={offers.error} onRetry={offers.reload} />}
      {offers.data && offers.data.length === 0 && <p className="muted">No sealed OTC offers to this account yet.</p>}
      {offers.data && offers.data.length > 0 && (
        <ul className="otc-list">
          {offers.data.map((o) => (
            <OfferItem key={String(o.messageId)} o={o} otc={otc} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function OfferItem({ o, otc }: { o: SealedOffer; otc: Address }) {
  const { data, run, busy } = useOps();
  const e = o.envelope;
  const t = e?.terms;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const forOther = !!t && t.taker !== zeroAddress && getAddress(t.taker) !== data.address;
  const expired = !!t && now >= t.expiry;
  const unlisted = !!t && (!isListed(t.sellToken) || !isListed(t.buyToken));
  const [accepted, setAccepted] = useState(false);
  const fillable = !o.problem && o.order?.status === "Open" && !expired && !forOther && !!e && !!t;
  return (
    <li className="otc-item">
      <p className="otc-meta">
        Message #{String(o.messageId)} from <Addr a={o.from} />
        {e && <> · order #{String(e.orderId)}</>}
        {o.order && <span className={`tag ${o.order.status === "Open" && !expired ? "tag-quantum" : "tag-muted"}`}>{o.order.status === "Open" && expired ? "Expired" : o.order.status}</span>}
      </p>
      {t && (
        <p className="otc-terms">
          You receive <Amount token={t.sellToken} amount={t.sellAmount} /> and pay <Amount token={t.buyToken} amount={t.buyAmount} />. Expires {fmtDate(t.expiry)}.
          {t.taker === zeroAddress ? " Open order: anyone with these terms can fill it." : forOther ? " Named for a different taker." : " Named for you."}
        </p>
      )}
      {o.problem ? (
        <p className="val-error">{o.problem} Do not fill it.</p>
      ) : (
        !!e && !!t && o.order?.status === "Open" && !expired && <p className="ok-line">Verified: the terms match the escrow on-chain (commitment, maker, amount, expiry).</p>
      )}
      {fillable && unlisted && (
        <label className="toggle">
          <input type="checkbox" checked={accepted} onChange={(ev) => setAccepted(ev.target.checked)} />
          An unlisted token is in this trade. I checked its full address above and it is the token I expect.
        </label>
      )}
      {fillable && (
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || (unlisted && !accepted)}
          onClick={() => run(`Fill OTC order #${e!.orderId}`, encodeBatch(otcTakerCalls(otc, e!.orderId, t!, e!.salt)))}
        >
          {t!.buyToken === OTC_NATIVE ? "Sign and fill" : "Sign, approve and fill"}
        </button>
      )}
    </li>
  );
}

// ───────────────────────────── order list ─────────────────────────────

function Orders({ otc, mailbox }: { otc: Address; mailbox: Address }) {
  const { data } = useOps();
  const { version } = useAccount();
  const orders = useAsync(() => readMyOrders(otc, data.address), [otc, data.address, version], { interval: 60_000 });
  return (
    <Section id="orders" title="Your orders" aside={<p>Orders you made or filled. Anyone can return an expired escrow to its maker.</p>}>
      {orders.loading && !orders.data && <Loading label="Reading your orders" />}
      {orders.error && !orders.data && <ErrorLine error={orders.error} onRetry={orders.reload} />}
      {orders.data && orders.data.length === 0 && <p className="muted">No orders yet.</p>}
      {orders.data && orders.data.length > 0 && (
        <div className="table-scroll">
          <table className="data">
            <caption className="sr-only">Your OTC orders</caption>
            <thead>
              <tr>
                <th scope="col" className="num">
                  #
                </th>
                <th scope="col">Role</th>
                <th scope="col">Sells</th>
                <th scope="col" className="hide-sm">
                  Asks
                </th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.data.map((o) => (
                <OrderRow key={String(o.id)} o={o} otc={otc} mailbox={mailbox} onChange={orders.reload} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function OrderRow({ o, otc, mailbox, onChange }: { o: MyOrder; otc: Address; mailbox: Address; onChange: () => void }) {
  const { data, run, busy } = useOps();
  const now = BigInt(Math.floor(Date.now() / 1000));
  const expired = now >= o.expiry;
  const status = o.status === "Open" && expired ? "Expired" : o.status;
  const terms = o.record ? termsFromJson(o.record.terms) : undefined;
  const sendTerms = async () => {
    const rec = o.record!;
    const ok = await run(`Send sealed terms of order #${o.id}`, async () => {
      const ek = await encapsulationKey(mailbox, rec.deliverTo);
      if (!ek) throw new Error("The recipient has not published a sealed-message key.");
      const { kemCiphertext, payload } = await sealOtcTerms(ek, { chainId: BigInt(chain.id), otc, orderId: o.id, terms: terms!, salt: rec.salt }, data.address, rec.deliverTo);
      return encodeExecute(mailbox, data.mailFee ?? 0n, encodeMailboxSend(rec.deliverTo, kemCiphertext, payload));
    });
    if (ok) {
      saveRecord(otc, data.address, { ...rec, orderId: String(o.id), sentAt: Date.now() });
      onChange();
    }
  };
  return (
    <tr>
      <td className="num mono">{String(o.id)}</td>
      <td>{o.role === "maker" ? "Maker" : "Taker"}</td>
      <td>
        <Amount token={o.sellToken} amount={o.sellAmount} />
      </td>
      <td className="hide-sm">
        {terms ? <Amount token={terms.buyToken} amount={terms.buyAmount} /> : o.paid ? <Amount token={o.paid.token} amount={o.paid.amount} /> : <span className="muted">sealed</span>}
      </td>
      <td>
        <span className={`tag ${status === "Open" ? "tag-quantum" : status === "Filled" ? "tag-badge" : "tag-muted"}`}>{status}</span>
        {o.status === "Open" && <span className="muted"> until {fmtDate(o.expiry)}</span>}
      </td>
      <td className="otc-actions">
        {o.role === "maker" && o.status === "Open" && !expired && o.record && (
          <button type="button" className="btn btn-small" disabled={busy} onClick={sendTerms}>
            {o.record.sentAt ? "Send terms again" : "Send sealed terms"}
          </button>
        )}
        {o.role === "maker" && o.status === "Open" && (
          <button
            type="button"
            className="btn btn-small"
            disabled={busy}
            onClick={() => run(`Cancel OTC order #${o.id}`, encodeExecute(otc, 0n, encodeOtcCancel(o.id))).then(onChange)}
          >
            Cancel
          </button>
        )}
        {o.role === "maker" && o.status === "Open" && expired && (
          <button
            type="button"
            className="btn btn-small"
            disabled={busy}
            onClick={() => run(`Refund OTC order #${o.id}`, encodeExecute(otc, 0n, encodeOtcRefund(o.id))).then(onChange)}
          >
            Refund
          </button>
        )}
      </td>
    </tr>
  );
}

