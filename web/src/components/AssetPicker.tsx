import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { getAddress, isAddress } from "viem";
import { KIND_LABEL, findAsset, type Asset, type AssetKind } from "../lib/assets";
import { short } from "../lib/format";

type Filter = "all" | "crypto" | "stock" | "launchpad";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "crypto", label: "Crypto" },
  { id: "stock", label: "Stocks" },
  { id: "launchpad", label: "Launchpad" },
];
const inFilter = (k: AssetKind, f: Filter) => f === "all" || (f === "crypto" ? k === "crypto" || k === "native" : k === f);

/**
 * Pick an Elysium asset from the vetted list, search it by symbol, name or address, or paste any token address
 * (shown as unlisted). `value` is an address string; the native token is the zero address.
 */
export function AssetPicker({
  id,
  label,
  value,
  onChange,
  assets,
  unlistedSymbol,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (address: string) => void;
  assets: Asset[];
  /** On-chain symbol of an unlisted pick, once read. */
  unlistedSymbol?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const picked = findAsset(assets, value);

  const results = useMemo(() => {
    const s = q.trim().toLowerCase();
    const hits = assets.filter(
      (x) =>
        inFilter(x.kind, filter) &&
        (!s || x.symbol.toLowerCase().includes(s) || x.name.toLowerCase().includes(s) || x.address.toLowerCase() === s),
    );
    // exact symbol matches first, then the list order (core assets, then launchpad by market cap)
    if (s) hits.sort((a, b) => Number(b.symbol.toLowerCase() === s) - Number(a.symbol.toLowerCase() === s));
    return hits;
  }, [assets, q, filter]);
  const pasted = isAddress(q.trim()) && !findAsset(assets, q.trim()) ? getAddress(q.trim()) : undefined;
  const count = results.length + (pasted ? 1 : 0);

  useEffect(() => {
    if (!open) return;
    setActive(0);
    const t = requestAnimationFrame(() => input.current?.focus());
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => {
      cancelAnimationFrame(t);
      document.removeEventListener("pointerdown", away);
    };
  }, [open]);
  useEffect(() => setActive(0), [q, filter]);

  const choose = (address: string) => {
    onChange(address);
    setOpen(false);
    setQ("");
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(count - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (pasted && active === 0) choose(pasted);
      else {
        const hit = results[active - (pasted ? 1 : 0)];
        if (hit) choose(hit.address);
      }
    }
  };

  const unlisted = !picked && isAddress(value);
  let groupShown = "";
  return (
    <div className={`ap ${open ? "is-open" : ""}`} ref={root}>
      <span className="ap-l" id={`${id}-l`}>
        {label}
      </span>
      <button
        type="button"
        id={id}
        className="ap-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${id}-l ${id}`}
        onClick={() => setOpen((o) => !o)}
      >
        {picked ? (
          <>
            <Badge sym={picked.symbol} kind={picked.kind} />
            <span className="ap-txt">
              <strong>{picked.symbol}</strong>
              <span>{picked.name}</span>
            </span>
          </>
        ) : unlisted ? (
          <>
            <Badge sym={unlistedSymbol ?? "?"} kind="crypto" />
            <span className="ap-txt">
              <strong>{unlistedSymbol ?? short(value, 4)}</strong>
              <span className="ap-warn">Unlisted · {short(value, 6)}</span>
            </span>
          </>
        ) : (
          <span className="ap-txt">
            <strong>Pick an asset</strong>
            <span>Crypto, stocks or a token address</span>
          </span>
        )}
        <svg className="ap-chev" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M3 5.5 7 9.5l4-4" />
        </svg>
      </button>
      {open && (
        <div className="ap-pop">
          <input
            ref={input}
            className="ap-q"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={count ? `${listId}-${active}` : undefined}
            aria-label={`Search ${label.toLowerCase()}`}
            placeholder="Search a name or paste 0x…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
            spellCheck={false}
            autoComplete="off"
          />
          <div className="ap-tabs" role="group" aria-label="Filter">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}
              </button>
            ))}
          </div>
          <ul className="ap-list" id={listId} role="listbox" aria-label={label}>
            {pasted && (
              <li
                id={`${listId}-0`}
                role="option"
                aria-selected={active === 0}
                className="ap-opt is-paste"
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => choose(pasted)}
                onPointerEnter={() => setActive(0)}
              >
                <Badge sym="0x" kind="crypto" />
                <span className="ap-txt">
                  <strong>Use this address</strong>
                  <span className="mono">{short(pasted, 8)} · not on the list, check it twice</span>
                </span>
              </li>
            )}
            {results.map((x, i) => {
              const k = i + (pasted ? 1 : 0);
              const g = KIND_LABEL[x.kind];
              const head = filter === "all" && g !== groupShown ? g : "";
              groupShown = g;
              return [
                head && (
                  <li key={`g-${g}`} className="ap-group" role="presentation">
                    {head}
                  </li>
                ),
                <li
                  key={x.address}
                  id={`${listId}-${k}`}
                  role="option"
                  aria-selected={active === k}
                  className={`ap-opt ${x.address === picked?.address ? "is-cur" : ""}`}
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => choose(x.address)}
                  onPointerEnter={() => setActive(k)}
                >
                  <Badge sym={x.symbol} kind={x.kind} />
                  <span className="ap-txt">
                    <strong>{x.symbol}</strong>
                    <span>{x.name}</span>
                  </span>
                  <span className="ap-note">{x.note}</span>
                </li>,
              ];
            })}
            {filter === "stock" && !results.length && (
              <li className="ap-empty" role="presentation">
                No stock matches. Paste its Elysium token address above to use it.
              </li>
            )}
            {filter !== "stock" && !count && (
              <li className="ap-empty" role="presentation">
                Nothing matches. Paste the token's Elysium address to use it.
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

function Badge({ sym, kind }: { sym: string; kind: AssetKind }) {
  const core = kind === "stock" ? sym.replace(/^EQ(?=[A-Z])/, "").replace(/^w(?=[A-Z])/, "").replace(/x$/, "") : sym;
  const t = core.replace(/[^a-z0-9$]/gi, "").slice(0, kind === "stock" ? 4 : 2).toUpperCase() || "?";
  return (
    <span className={`ap-badge is-${kind}`} aria-hidden="true">
      {t}
    </span>
  );
}
