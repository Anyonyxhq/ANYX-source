import { useEffect, useState } from "react";
import { BRAND } from "../brand";
import { useApp } from "../state";
import { fmtDate, fmtHype } from "../lib/format";
import { DEADLINES, MILESTONES, MILESTONES_CHECKED, type Milestone } from "../lib/milestones";
import { Addr, ErrorLine, Readout, Section } from "../components/ui";

const KIND_LABEL: Record<Milestone["kind"], string> = {
  research: "Research",
  standard: "Standard",
  policy: "Policy",
  bitcoin: "Bitcoin",
  ethereum: "Ethereum",
  hardware: "Hardware",
};

function fmtMilestoneDate(d: string): string {
  const [y, m, day] = d.split("-").map(Number);
  const date = new Date(Date.UTC(y, (m ?? 1) - 1, day ?? 1));
  return date.toLocaleDateString("en-US", day ? { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" } : { year: "numeric", month: "short", timeZone: "UTC" });
}

function useNow(ms: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export default function QDayClock() {
  const { canary } = useApp();
  const now = useNow(60_000);
  const c = canary.data?.contract;
  const fired = !!c?.isQDay;
  const word = fired ? "Q-Day" : c ? "Not yet" : canary.data ? "Watching" : "…";

  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">Q-Day Clock</h1>
        <p className="lede">
          Q-Day is the day a quantum computer can turn a public key into its private key. Nobody can tell you the date. What
          can be tracked is whether it has happened (our canary would say so) and what standards bodies and blockchains have
          actually done about it, each item linked to its source.
        </p>
      </header>

      <section className={`canary-status ${fired ? "is-alarm" : ""}`} aria-labelledby="clock-state">
        <div className="canary-state">
          <p className="muted">Has Q-Day happened?</p>
          <p id="clock-state" className="canary-word">
            {word}
          </p>
          <p>
            {fired
              ? "The Quantum Canary's balance fell below its floor. Only a broken secp256k1 key could have moved it."
              : c
                ? "The Quantum Canary still holds at least its floor. Its key was never created, so its balance can only drop if secp256k1 is broken."
                : "Reading the canary address on Elysium."}
          </p>
          <p>
            <a href="/canary">How the canary works</a>
          </p>
        </div>
        <div className="canary-readout">
          {canary.error && !canary.data && <ErrorLine error={canary.error} onRetry={canary.reload} />}
          <Readout
            rows={[
              ["Canary address", <Addr a={canary.data?.address ?? "0xAc7d3B73Af3841dA7E70f753dc8DF6E19779bb08"} />],
              ["Bounty", fmtHype(canary.data?.bounty)],
              ["Floor", c ? fmtHype(c.floor) : "–"],
              ["Fired", c ? (c.triggered ? `yes, ${fmtDate(c.triggeredAt)}` : "no") : "–"],
            ]}
          />
        </div>
      </section>

      <Section id="deadlines" title="Deadlines already set" aside={<p>Dates written into published standards, counted down from today.</p>}>
        <div className="countdowns">
          {DEADLINES.map((d) => {
            const days = Math.max(0, Math.ceil((d.at - now) / 86_400_000));
            return (
              <div key={d.label} className="countdown">
                <p className="countdown-num">{days.toLocaleString("en-US")}</p>
                <p className="countdown-unit">days</p>
                <p className="countdown-label">until {d.label}</p>
                <p className="note">
                  {d.detail}, read as from{" "}
                  {new Date(d.at).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })}.{" "}
                  <a href={d.source} target="_blank" rel="noreferrer">
                    Source
                  </a>
                </p>
              </div>
            );
          })}
        </div>
        <p className="note">
          These are the dates for leaving ECDSA behind, not predictions of Q-Day. A key that is already public on a chain stays
          public; what matters is where the funds sit when Q-Day comes. A {BRAND.accountName} has no elliptic-curve key to break.
        </p>
      </Section>

      <Section
        id="timeline"
        title="Timeline"
        aside={
          <p>
            Milestones checked against their sources on {fmtMilestoneDate(MILESTONES_CHECKED)}. Only what each source states, newest
            first.
          </p>
        }
      >
        <ol className="timeline">
          {[...MILESTONES].reverse().map((m) => (
            <li key={m.date + m.title}>
              <p className="timeline-meta">
                <time dateTime={m.date} className="mono">
                  {fmtMilestoneDate(m.date)}
                </time>
                <span className="tag tag-muted">{KIND_LABEL[m.kind]}</span>
              </p>
              <h3>{m.title}</h3>
              <p>{m.claim}</p>
              <p className="timeline-source">
                Source:{" "}
                <a href={m.source} target="_blank" rel="noreferrer">
                  {m.sourceName}
                </a>
              </p>
            </li>
          ))}
        </ol>
      </Section>
    </>
  );
}
