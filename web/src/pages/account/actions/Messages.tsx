import { useMemo, useState } from "react";
import { bytesToHex, encodeFunctionData, getAddress, hexToBytes, isAddress, type Address, type Hex } from "viem";
import { encodeExecute } from "@sdk/account.js";
import { kemKeysFromMaster, seal, open } from "@sdk/mlkem.js";
import { quantumMailboxAbi } from "@sdk/abi.js";
import { BRAND } from "../../../brand";
import { DEPLOYMENT } from "../../../config";
import { fetchLogs } from "../../../lib/logs";
import { useAccount } from "../../../state";
import { publicClient } from "../../../lib/clients";
import { useAsync } from "../../../lib/hooks";
import { errMsg, fmtHype } from "../../../lib/format";
import { mailAad, MAX_MESSAGE_BYTES } from "../../../lib/mail";
import { Addr, ErrorLine, Field, Loading, NotDeployed, Notice } from "../../../components/ui";
import { SignNote, SubmitButton, useOps } from "../ops";

interface InboxItem {
  id: bigint;
  from: Address;
  block: bigint;
  text?: string;
  error?: string;
}

async function readInbox(mailbox: Address, me: Address, sk: Uint8Array): Promise<InboxItem[]> {
  const logs = await fetchLogs((fromBlock, toBlock) =>
    publicClient.getContractEvents({ address: mailbox, abi: quantumMailboxAbi, eventName: "Sealed", args: { to: me }, fromBlock, toBlock }),
  );
  const out = await Promise.all(
    logs.map(async (l): Promise<InboxItem> => {
      const from = l.args.from as Address;
      const base = { id: l.args.id as bigint, from, block: l.blockNumber ?? 0n };
      try {
        const pt = await open(sk, hexToBytes(l.args.kemCiphertext as Hex), hexToBytes(l.args.payload as Hex), mailAad(from, me));
        return { ...base, text: new TextDecoder().decode(pt) };
      } catch {
        return { ...base, error: "Could not decrypt: sealed to a different key, or altered in transit." };
      }
    }),
  );
  return out.reverse();
}

export function MessagesPanel() {
  const { data, run } = useOps();
  const { master, version } = useAccount();
  const mailbox = DEPLOYMENT.mailbox;
  const keys = useMemo(() => (master ? kemKeysFromMaster(master) : undefined), [master]);
  const myKey = keys ? (bytesToHex(keys.publicKey) as Hex) : undefined;
  const published = !!data.mailKey && data.mailKey !== "0x";
  const matches = published && myKey?.toLowerCase() === data.mailKey?.toLowerCase();
  const inbox = useAsync(() => readInbox(mailbox!, data.address, keys!.secretKey), [mailbox, data.address, version], {
    enabled: !!mailbox && !!keys,
  });

  const [to, setTo] = useState("");
  const [text, setText] = useState("");
  const [sendErr, setSendErr] = useState<string>();
  const bytes = new TextEncoder().encode(text).length;

  if (!mailbox) return <NotDeployed what="QuantumMailbox" />;

  return (
    <div className="panel-stack">
      <p>
        Sealed messages use ML-KEM-768 (FIPS 203) with AES-256-GCM. Anyone can see that a message was sent, but only the
        recipient's key can read it, now and after Q-Day. Use it for OTC terms, sealed bids or backup shares.
      </p>
      <div className="panel-form">
        <h3>Your message key</h3>
        {matches ? (
          <p>Published. Others can send you sealed messages.</p>
        ) : published ? (
          <Notice kind="warn">The key published for this account is not the one from this phrase. Publish again to replace it.</Notice>
        ) : (
          <p>Not published yet. Publish it so others can send you sealed messages. It is derived from your 24 words.</p>
        )}
        {!matches && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!myKey) return;
              run("Publish message key", encodeExecute(mailbox, 0n, encodeFunctionData({ abi: quantumMailboxAbi, functionName: "publishKey", args: [myKey] })));
            }}
          >
            <SignNote />
            <SubmitButton>Sign and publish key</SubmitButton>
          </form>
        )}
      </div>

      <form
        className="panel-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setSendErr(undefined);
          if (!isAddress(to.trim()) || !text) return;
          const recipient = getAddress(to.trim());
          await run(`Send sealed message to ${recipient.slice(0, 8)}…`, async () => {
            const ek = (await publicClient.readContract({ address: mailbox, abi: quantumMailboxAbi, functionName: "encapsulationKey", args: [recipient] })) as Hex;
            if (!ek || ek === "0x") {
              const msg = "That address has not published a message key, so nothing can be sealed to it yet.";
              setSendErr(msg);
              throw new Error(msg);
            }
            const { kemCiphertext, payload } = await seal(hexToBytes(ek), new TextEncoder().encode(text), mailAad(data.address, recipient));
            const fee = data.mailFee ?? 0n;
            return encodeExecute(
              mailbox,
              fee,
              encodeFunctionData({ abi: quantumMailboxAbi, functionName: "send", args: [recipient, bytesToHex(kemCiphertext), bytesToHex(payload)] }),
            );
          }).catch((err) => setSendErr(errMsg(err)));
        }}
      >
        <h3>Send a sealed message</h3>
        <Field label="Recipient" htmlFor="m-to">
          <input id="m-to" className="input mono" placeholder="0x…" value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} />
        </Field>
        <Field label="Message" htmlFor="m-text" hint={`${bytes} / ${MAX_MESSAGE_BYTES} bytes. Fee: ${data.mailFee === undefined ? "–" : data.mailFee === 0n ? "free at your tier" : fmtHype(data.mailFee)}.`}>
          <textarea id="m-text" className="input" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
        {sendErr && <ErrorLine error={sendErr} />}
        <SignNote />
        <SubmitButton disabled={!isAddress(to.trim()) || !text || bytes > MAX_MESSAGE_BYTES}>Seal, sign and send</SubmitButton>
      </form>

      <div className="panel-form">
        <h3>Inbox</h3>
        {inbox.loading && !inbox.data && <Loading label="Reading and decrypting sealed messages" />}
        {inbox.error && !inbox.data && <ErrorLine error={`Could not read the inbox: ${inbox.error}`} onRetry={inbox.reload} />}
        {inbox.data && inbox.data.length === 0 && <p className="muted">No sealed messages to this account yet.</p>}
        {inbox.data && inbox.data.length > 0 && (
          <ul className="inbox">
            {inbox.data.map((m) => (
              <li key={String(m.id)}>
                <p className="inbox-meta">
                  #{String(m.id)} from <Addr a={m.from} /> in block <span className="mono">{String(m.block)}</span>
                </p>
                {m.text !== undefined ? <p className="inbox-text">{m.text}</p> : <p className="val-error">{m.error}</p>}
              </li>
            ))}
          </ul>
        )}
        <p className="note">Messages are decrypted here, in your browser. Nothing is sent anywhere. {BRAND.name} cannot read them.</p>
      </div>
    </div>
  );
}
