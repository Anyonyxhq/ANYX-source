import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AccountProvider, AppProvider, useAccount, useApp } from "./state";
import { useRoute } from "./lib/hooks";
import { applyHead } from "./lib/head";
import { BRAND } from "./brand";
import { fmtHype } from "./lib/format";
import { Loading } from "./components/ui";
import { chain, IS_LOCAL_RPC, RPC_URL } from "./config";
import { Home } from "./pages/Home";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { scanReveals } from "./motion/reveal";
import { Mark } from "./components/Mark";

const Scanner = lazy(() => import("./pages/Scanner"));
const Canary = lazy(() => import("./pages/Canary"));
const AccountPage = lazy(() => import("./pages/account/AccountPage"));
const Flywheel = lazy(() => import("./pages/Flywheel"));
const ExposureIndex = lazy(() => import("./pages/ExposureIndex"));
const QDayClock = lazy(() => import("./pages/QDayClock"));
const Inherit = lazy(() => import("./pages/Inherit"));
const Otc = lazy(() => import("./pages/Otc"));
const Lifeboat = lazy(() => import("./pages/Lifeboat"));
const Docs = lazy(() => import("./pages/Docs"));

interface Link {
  id: string;
  label: string;
  desc: string;
}

const PROOF: Link[] = [
  { id: "canary", label: "Quantum Canary", desc: "HYPE nobody holds a key to. If it moves, Q-Day is here." },
  { id: "qday", label: "Q-Day clock", desc: "Expert forecasts and the milestones to watch." },
  { id: "flywheel", label: "Keyless treasury", desc: `Where ${BRAND.tickerTag} fees go, by fixed rules.` },
];
const TOOLS: Link[] = [
  { id: "lifeboat", label: "Quantum Lifeboat", desc: `Your wallet's tokens move to your ${BRAND.accountName} on Q-Day.` },
  { id: "otc", label: "Sealed OTC", desc: "Escrow trades with terms only the two sides can read." },
  { id: "inherit", label: "Claim an inheritance", desc: `For heirs of a ${BRAND.accountName}.` },
];
const TOP: Link[] = [
  { id: "scanner", label: "Check a wallet", desc: "See if an address has exposed its key." },
  { id: "index", label: "Exposure index", desc: `How much of ${BRAND.launchpad.name} sits behind exposed keys.` },
  { id: "docs", label: "Docs", desc: `How a ${BRAND.accountName} works, and its limits.` },
];

export function App() {
  return (
    <AppProvider>
      <AccountProvider>
        <Shell />
      </AccountProvider>
    </AppProvider>
  );
}

/** The GitHub mark, for the source code link. */
function GithubMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** The wordmark: the Q mark (a slice of the key sheet) beside the name. */
export function Wordmark() {
  return (
    <>
      <Mark />
      <span className="wordmark-full">{BRAND.name}</span>
      <span className="wordmark-short">{BRAND.shortName}</span>
    </>
  );
}

function CanaryChip({ keep }: { keep?: boolean }) {
  const { canary, qday } = useApp();
  const real = !!canary.data?.contract?.isQDay;
  let text: string;
  if (real) text = "Q-Day: canary fired";
  else if (qday) text = "Q-Day theme preview";
  else if (canary.data?.contract) text = "Canary untouched";
  else if (canary.data) text = `Canary bounty ${fmtHype(canary.data.bounty, 2)}`;
  else if (canary.error) text = "Canary: RPC unreachable";
  else text = "Canary: reading";
  return (
    <a href="/canary" className={`chip ${keep ? "chip-keep" : ""} ${qday ? "chip-alarm" : ""}`} aria-live="polite">
      <span className="chip-dot" aria-hidden="true" />
      {text}
    </a>
  );
}

function Chevron() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <path d="M2.5 4.5 6 8l3.5-3.5" />
    </svg>
  );
}

function NavGroup({ label, items, route, open, setOpen }: { label: string; items: Link[]; route: string; open: boolean; setOpen: (v: boolean) => void }) {
  const current = items.some((i) => i.id === route);
  const id = `menu-${label.toLowerCase()}`;
  return (
    <div className={`nav-group ${open ? "is-open" : ""} ${current ? "is-current" : ""}`}>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {label}
        <Chevron />
      </button>
      {open && (
        <div className="nav-menu" id={id}>
          {items.map((i) => (
            <a key={i.id} href={`/${i.id}`} aria-current={route === i.id ? "page" : undefined} onClick={() => setOpen(false)}>
              <strong>{i.label}</strong>
              <span>{i.desc}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function AppButton({ className = "btn btn-primary btn-small" }: { className?: string }) {
  const { status } = useAccount();
  const label = status === "unlocked" ? "My account" : status === "locked" ? "Unlock account" : "Open the app";
  return (
    <a className={className} href="/account">
      {label}
    </a>
  );
}

function LockButton() {
  const { status, lock } = useAccount();
  if (status !== "unlocked") return null;
  return (
    <button type="button" className="chip chip-btn chip-keep" onClick={lock}>
      Lock
    </button>
  );
}

function Shell() {
  const route = useRoute();
  const { qday, canary } = useApp();
  const realQDay = !!canary.data?.contract?.isQDay;
  const [menu, setMenu] = useState<"proof" | "tools" | "sheet" | null>(null);
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    meta?.setAttribute("content", qday ? "#120B0A" : "#07080A");
  }, [qday]);

  // Scroll reveals: pick up [data-reveal] elements whenever the page content changes (routes, late data).
  useEffect(() => {
    const main = document.getElementById("main");
    if (!main) return;
    let raf = 0;
    const scan = () => {
      raf = 0;
      scanReveals(main);
    };
    const mo = new MutationObserver(() => {
      if (!raf) raf = requestAnimationFrame(scan);
    });
    mo.observe(main, { childList: true, subtree: true });
    scan();
    return () => {
      mo.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);

  // Menus close on navigation, Escape, and a click anywhere outside them.
  useEffect(() => setMenu(null), [route]);
  useEffect(() => {
    if (!menu) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    const click = (e: MouseEvent) => {
      if (menu !== "sheet" && navRef.current && !navRef.current.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("click", click);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("click", click);
    };
  }, [menu]);
  useEffect(() => {
    document.body.style.overflow = menu === "sheet" ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [menu]);

  const page = (() => {
    switch (route) {
      case "scanner":
        return <Scanner />;
      case "index":
        return <ExposureIndex />;
      case "canary":
        return <Canary />;
      case "qday":
        return <QDayClock />;
      case "inherit":
        return <Inherit />;
      case "otc":
        return <Otc />;
      case "lifeboat":
        return <Lifeboat />;
      case "account":
        return <AccountPage />;
      case "flywheel":
        return <Flywheel />;
      case "docs":
        return <Docs />;
      default:
        return <Home />;
    }
  })();

  useEffect(() => applyHead(route, location.pathname), [route]);

  return (
    <>
      <a
        className="skip"
        href="#main"
        onClick={(e) => {
          // Move focus without adding #main to the URL.
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to content
      </a>
      {realQDay ? (
        <div className="qday-banner" role="alert">
          The Quantum Canary has fired: its balance dropped, which only happens if secp256k1 keys can be broken. Elliptic-curve
          admins and guardians are frozen out. Move assets into a {BRAND.accountName}.
        </div>
      ) : qday ? (
        <div className="qday-banner">
          Q-Day theme preview. The canary has not fired; turn the preview off on the <a href="/canary">Canary page</a>.
        </div>
      ) : null}
      <header className="masthead">
        <div className="wrap masthead-inner">
          <a href="/" className="wordmark" aria-label={`${BRAND.name} home`}>
            <Wordmark />
          </a>
          <nav aria-label="Primary" className="nav" ref={navRef}>
            {TOP.map((n) => (
              <a key={n.id} href={`/${n.id}`} aria-current={route === n.id ? "page" : undefined}>
                {n.label}
              </a>
            ))}
            <NavGroup label="Proof" items={PROOF} route={route} open={menu === "proof"} setOpen={(v) => setMenu(v ? "proof" : null)} />
            <NavGroup label="Tools" items={TOOLS} route={route} open={menu === "tools"} setOpen={(v) => setMenu(v ? "tools" : null)} />
          </nav>
          <div className="masthead-status">
            <a className="chip" href={BRAND.links.source} target="_blank" rel="noreferrer">
              <GithubMark />
              GitHub
            </a>
            <CanaryChip />
            <LockButton />
            <AppButton />
            <button
              type="button"
              className="menu-btn"
              aria-expanded={menu === "sheet"}
              aria-controls="sheet"
              aria-label={menu === "sheet" ? "Close menu" : "Open menu"}
              onClick={() => setMenu(menu === "sheet" ? null : "sheet")}
            >
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                {menu === "sheet" ? <path d="M5 5l10 10M15 5 5 15" /> : <path d="M3 6h14M3 10h14M3 14h14" />}
              </svg>
            </button>
          </div>
        </div>
      </header>
      <nav id="sheet" className="sheet" aria-label="Menu" hidden={menu !== "sheet"}>
        <CanaryChip keep />
        {[
          ["Check", TOP],
          ["Proof", PROOF],
          ["Tools", TOOLS],
        ].map(([title, items]) => (
          <div key={title as string}>
            <h2>{title as string}</h2>
            {(items as Link[]).map((i) => (
              <a key={i.id} href={`/${i.id}`} aria-current={route === i.id ? "page" : undefined}>
                <strong>{i.label}</strong>
                <span>{i.desc}</span>
              </a>
            ))}
          </div>
        ))}
        <div>
          <h2>Links</h2>
          <a href={BRAND.links.source} target="_blank" rel="noreferrer">
            <strong>GitHub</strong>
            <span>The full source code</span>
          </a>
          <a href={BRAND.links.x} target="_blank" rel="noreferrer">
            <strong>X</strong>
            <span>@anyonyxhq, where releases are announced</span>
          </a>
        </div>
        <AppButton className="btn btn-primary btn-lg" />
      </nav>
      {IS_LOCAL_RPC && (
        <div className="devbar">
          Connected to a local node at <span className="mono">{RPC_URL}</span> (chain {chain.id}). Not mainnet.
        </div>
      )}
      <main id="main" className={route === "home" ? "is-landing" : "wrap"} tabIndex={-1}>
        <div key={route} className="route">
          <ErrorBoundary resetKey={route}>
            <Suspense fallback={<Loading label="Loading page" />}>{page}</Suspense>
          </ErrorBoundary>
        </div>
      </main>
      <footer className="colophon">
        <div className="wrap colophon-top">
          <div className="colophon-about">
            <a href="/" className="wordmark" aria-label={`${BRAND.name} home`}>
              <Wordmark />
            </a>
            <p>
              A wallet that signs with one-time hash keys instead of an elliptic-curve key. Runs on Elysium (chain {chain.id}),
              gas in HYPE.
            </p>
            <p>
              <a href={BRAND.links.x} target="_blank" rel="noreferrer">
                X: @anyonyxhq
              </a>
              {" · "}
              <a href={BRAND.links.source} target="_blank" rel="noreferrer">
                Source code
              </a>
            </p>
          </div>
          <div>
            <h2>Use it</h2>
            <ul>
              <li>
                <a href="/account">Open the app</a>
              </li>
              {TOP.map((i) => (
                <li key={i.id}>
                  <a href={`/${i.id}`}>{i.label}</a>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h2>Proof</h2>
            <ul>
              {PROOF.map((i) => (
                <li key={i.id}>
                  <a href={`/${i.id}`}>{i.label}</a>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h2>Tools</h2>
            <ul>
              {TOOLS.map((i) => (
                <li key={i.id}>
                  <a href={`/${i.id}`}>{i.label}</a>
                </li>
              ))}
              <li>
                <a href={BRAND.launchpad.url} target="_blank" rel="noreferrer">
                  {BRAND.tickerTag} on {BRAND.launchpad.name}
                </a>
              </li>
            </ul>
          </div>
        </div>
        <div className="wrap colophon-bottom">
          <p>The contracts are unaudited. Nothing here is investment advice.</p>
          <p>Keys, phrases and passphrases never leave this browser.</p>
        </div>
      </footer>
    </>
  );
}
