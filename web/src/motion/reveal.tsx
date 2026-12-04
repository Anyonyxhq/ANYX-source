/**
 * Scroll reveals without a timeline library: an IntersectionObserver adds `.is-in` to `[data-reveal]` elements and CSS
 * does the rest (see "motion" in styles.css). Content rendered later (live data) is picked up on the next render, and
 * nothing stays hidden if the observer never fires: `html.motion` is only set once this module has loaded.
 *
 * Under prefers-reduced-motion the CSS keeps the fades and drops the movement; counters still count, quickly.
 */
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { reducedMotion } from "./motion";

const seen = new WeakSet<Element>();
let io: IntersectionObserver | undefined;

function observer(): IntersectionObserver | undefined {
  if (typeof IntersectionObserver === "undefined") return undefined;
  io ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add("is-in");
        io!.unobserve(e.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.01 },
  );
  return io;
}

/** Observes every `[data-reveal]` under root that is not observed yet. Cheap enough to call on every render. */
export function scanReveals(root: ParentNode = document): void {
  const o = observer();
  root.querySelectorAll("[data-reveal]").forEach((el) => {
    if (seen.has(el)) return;
    seen.add(el);
    if (o) o.observe(el);
    else el.classList.add("is-in");
  });
}

/** Call in a page component: re-scans after every render so late content reveals too. */
export function useReveals(): void {
  useEffect(() => scanReveals());
}

export function enableMotionClass(): void {
  document.documentElement.classList.add("motion");
}

/** True once the element has been on screen (stays true). */
export function useInView<T extends Element>(margin = "0px 0px -10% 0px") {
  const ref = useRef<T>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || inView) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const o = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setInView(true);
          o.disconnect();
        }
      },
      { rootMargin: margin, threshold: 0.01 },
    );
    o.observe(el);
    return () => o.disconnect();
  }, [inView, margin]);
  return [ref, inView] as const;
}

const easeOutExpo = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));

/**
 * A number that counts up from 0 when it first scrolls into view, and glides to new values after that. Screen readers
 * get the final value only.
 */
export function CountUp({ value, format, duration = 1600, className }: { value: number; format: (v: number) => string; duration?: number; className?: string }) {
  const [ref, inView] = useInView<HTMLSpanElement>();
  // Until it scrolls into view the final value is in the DOM, so crawlers, no-JS readers and copy-paste get it.
  const [shown, setShown] = useState<number | undefined>(undefined);
  const from = useRef(0);
  useEffect(() => {
    if (!inView) return;
    const start = performance.now();
    const a = from.current;
    const d = reducedMotion() ? Math.min(duration, 500) : duration;
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / d);
      const v = a + (value - a) * easeOutExpo(t);
      from.current = v;
      setShown(v);
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [inView, value, duration]);
  return (
    <span ref={ref} className={className}>
      <span aria-hidden="true">{format(shown ?? value)}</span>
      <span className="sr-only">{format(value)}</span>
    </span>
  );
}

/**
 * Splits a headline into words that rise out of a mask, one after another, when the nearest `[data-reveal]` ancestor
 * (or the element itself, via `reveal`) comes into view.
 */
export function Split({ text, delay = 0, step = 55 }: { text: string; delay?: number; step?: number }) {
  const words = text.split(/\s+/).filter(Boolean);
  return (
    <>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true" className="splitw">
        {words.map((w, i) => (
          <Fragment key={i}>
            <span className="split-w">
              <span style={{ "--d": `${delay + i * step}ms` } as CSSProperties}>{w}</span>
            </span>
            {i < words.length - 1 ? " " : null}
          </Fragment>
        ))}
      </span>
    </>
  );
}

/** Wraps children in an element that fades and rises in, with an optional delay (ms). */
export function Reveal({ children, delay = 0, as: Tag = "div", className }: { children: ReactNode; delay?: number; as?: "div" | "li" | "section" | "p"; className?: string }) {
  return (
    <Tag data-reveal="" className={className} style={delay ? ({ "--rd": `${delay}ms` } as CSSProperties) : undefined}>
      {children}
    </Tag>
  );
}
