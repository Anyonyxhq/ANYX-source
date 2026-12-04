import { useCallback, useEffect, useRef, useState } from "react";
import { errMsg } from "./format";
import { resetScroll } from "../motion/motion";
import SEO from "../seo.json";

export interface AsyncState<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => void;
}

/**
 * Runs `fn` when deps change (and every `interval` ms if given). Keeps the last good data on refresh errors so a
 * flaky RPC does not blank the page.
 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], opts: { interval?: number; enabled?: boolean } = {}): AsyncState<T> {
  const enabled = opts.enabled ?? true;
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(enabled);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let live = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    // The next poll is scheduled only after this one settles, so a slow RPC never gets its answer thrown away.
    const next = () => {
      if (live && opts.interval) t = setTimeout(() => setTick((x) => x + 1), opts.interval);
    };
    setLoading(true);
    fnRef.current().then(
      (d) => {
        if (!live) return;
        setData(d);
        setError(undefined);
        setLoading(false);
        next();
      },
      (e) => {
        if (!live) return;
        setError(errMsg(e));
        setLoading(false);
        next();
      },
    );
    return () => {
      live = false;
      if (t) clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, enabled]);

  const reload = useCallback(() => setTick((x) => x + 1), []);
  return { data, error, loading, reload };
}

/** The first path segment: "/account" → "account", "/" → "home". */
export const routeOf = (path: string) => (path.replace(/^\/+/, "").split(/[?/#]/)[0] || "home").toLowerCase();

const NAV = "anyx:navigate";

/** Moves to an in-app path without a page load. */
export function navigate(to: string, replace = false) {
  if (replace) history.replaceState(null, "", to);
  else history.pushState(null, "", to);
  window.dispatchEvent(new Event(NAV));
}

/** Links shared before the move to real paths (/#/docs/token) still land on the right page. */
export function upgradeLegacyHash() {
  if (location.hash.startsWith("#/")) history.replaceState(null, "", location.hash.slice(1) || "/");
}

/** Same-origin <a href="/..."> clicks become in-app navigation; new tabs, downloads and modified clicks are left alone. */
function onLinkClick(e: MouseEvent) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element | null)?.closest?.("a");
  if (!a || a.target || a.hasAttribute("download")) return;
  const href = a.getAttribute("href");
  if (!href || !href.startsWith("/") || href.startsWith("//")) return;
  const url = new URL(a.href);
  // Only app pages; files (/SHA256SUMS, /data/*.json, /og.png) load normally.
  if (url.origin !== location.origin || !(routeOf(url.pathname) in SEO.routes)) return;
  e.preventDefault();
  if (url.pathname + url.search + url.hash === location.pathname + location.search + location.hash) return;
  navigate(url.pathname + url.search + url.hash);
}

/** History routing: "/account" → "account". */
export function useRoute(): string {
  const [r, setR] = useState(() => routeOf(location.pathname));
  useEffect(() => {
    let last = location.pathname;
    const on = () => {
      setR(routeOf(location.pathname));
      // Only a new page resets the scroll; a query or #anchor change on the same page does not.
      if (location.pathname !== last) resetScroll();
      last = location.pathname;
    };
    const legacy = () => {
      if (!location.hash.startsWith("#/")) return;
      upgradeLegacyHash();
      on();
    };
    window.addEventListener(NAV, on);
    window.addEventListener("popstate", on);
    window.addEventListener("hashchange", legacy);
    document.addEventListener("click", onLinkClick);
    return () => {
      window.removeEventListener(NAV, on);
      window.removeEventListener("popstate", on);
      window.removeEventListener("hashchange", legacy);
      document.removeEventListener("click", onLinkClick);
    };
  }, []);
  return r;
}
