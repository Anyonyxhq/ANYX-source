/**
 * Motion runtime: Lenis smooth scrolling driven by GSAP's ticker, ScrollTrigger kept in sync, and helpers shared by
 * the landing sections. Everything is a no-op under prefers-reduced-motion.
 */
import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";

gsap.registerPlugin(ScrollTrigger);

export { gsap, ScrollTrigger };

export const reducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

let lenis: Lenis | undefined;

export function getLenis(): Lenis | undefined {
  return lenis;
}

/** Starts smooth scrolling once. Returns a cleanup for hot reload. */
export function initMotion(): () => void {
  if (lenis || reducedMotion()) return () => {};
  lenis = new Lenis({ lerp: 0.11, wheelMultiplier: 0.95, smoothWheel: true });
  lenis.on("scroll", ScrollTrigger.update);
  const raf = (time: number) => lenis?.raf(time * 1000);
  gsap.ticker.add(raf);
  gsap.ticker.lagSmoothing(0);

  // The masthead hides while scrolling down and returns on any scroll up.
  let last = 0;
  const onScroll = ({ scroll }: { scroll: number }) => {
    const head = document.querySelector(".masthead");
    if (head) head.classList.toggle("is-hidden", scroll > 160 && scroll > last);
    last = scroll;
  };
  lenis.on("scroll", onScroll);

  return () => {
    gsap.ticker.remove(raf);
    lenis?.destroy();
    lenis = undefined;
  };
}

/** Jumps to the top without smoothing (route changes). */
export function resetScroll() {
  if (lenis) lenis.scrollTo(0, { immediate: true, force: true });
  else window.scrollTo(0, 0);
  requestAnimationFrame(() => ScrollTrigger.refresh());
}

// Hex only: in a monospaced font every glyph has the same width, so the line never reflows while it decodes.
const GLYPHS = "0123456789abcdef";
const running = new WeakMap<HTMLElement, number>();

/**
 * Decodes `el`'s text from random glyphs, left to right. Resolves when done. Keeps the final text in the DOM so
 * screen readers and copy/paste always see the real string.
 */
export function scramble(el: HTMLElement, text: string, opts: { duration?: number; delay?: number } = {}): Promise<void> {
  const duration = opts.duration ?? 900;
  const delay = opts.delay ?? 0;
  if (reducedMotion()) {
    el.textContent = text;
    return Promise.resolve();
  }
  el.setAttribute("aria-label", text);
  // A newer scramble on the same element cancels the older one (fast scrolling fires several).
  const token = (running.get(el) ?? 0) + 1;
  running.set(el, token);
  return new Promise((resolve) => {
    const start = performance.now() + delay;
    const tick = (now: number) => {
      if (running.get(el) !== token) return resolve();
      const t = Math.min(1, Math.max(0, (now - start) / duration));
      const fixed = Math.floor(t * text.length);
      let out = text.slice(0, fixed);
      for (let i = fixed; i < text.length; i++) {
        const c = text[i];
        out += c === " " ? " " : t === 0 && now < start ? " " : GLYPHS[(Math.random() * GLYPHS.length) | 0];
      }
      el.textContent = out;
      if (t < 1) requestAnimationFrame(tick);
      else {
        el.textContent = text;
        el.removeAttribute("aria-label");
        resolve();
      }
    };
    requestAnimationFrame(tick);
  });
}

/** Splits an element's text into word spans (for staggered reveals). Idempotent. */
export function splitWords(el: HTMLElement): HTMLElement[] {
  if (el.dataset.split === "done") return Array.from(el.querySelectorAll<HTMLElement>(".w > span"));
  const walk = (node: Node): Node[] => {
    if (node.nodeType === Node.TEXT_NODE) {
      const parts = (node.textContent ?? "").split(/(\s+)/);
      return parts.map((p) => {
        if (!p.trim()) return document.createTextNode(p);
        const w = document.createElement("span");
        w.className = "w";
        const inner = document.createElement("span");
        inner.textContent = p;
        w.appendChild(inner);
        return w;
      });
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const e = node as HTMLElement;
      const kids = Array.from(e.childNodes).flatMap(walk);
      e.replaceChildren(...kids);
      return [e];
    }
    return [node];
  };
  const kids = Array.from(el.childNodes).flatMap(walk);
  el.replaceChildren(...kids);
  el.dataset.split = "done";
  return Array.from(el.querySelectorAll<HTMLElement>(".w > span"));
}

/**
 * Wires the standard reveals inside `root`:
 *   [data-reveal]          fade up when it enters
 *   [data-split]           words rise from a mask, staggered
 *   [data-scramble]        text decodes when it enters
 *   [data-count]           counts up to its numeric value (data-count="37.98", data-decimals, data-prefix/suffix)
 * Returns a cleanup.
 */
export function wireReveals(root: HTMLElement): () => void {
  if (reducedMotion()) return () => {};
  const ctx = gsap.context(() => {
    root.querySelectorAll<HTMLElement>("[data-reveal]").forEach((el) => {
      gsap.from(el, {
        y: 28,
        opacity: 0,
        duration: 1.1,
        ease: "expo.out",
        delay: Number(el.dataset.delay ?? 0),
        scrollTrigger: { trigger: el, start: "top 88%", once: true },
      });
    });
    root.querySelectorAll<HTMLElement>("[data-split]").forEach((el) => {
      const words = splitWords(el);
      gsap.from(words, {
        yPercent: 110,
        rotate: 4,
        duration: 1.05,
        ease: "expo.out",
        stagger: 0.045,
        delay: Number(el.dataset.delay ?? 0),
        scrollTrigger: { trigger: el, start: "top 85%", once: true },
      });
    });
    root.querySelectorAll<HTMLElement>("[data-scramble]").forEach((el) => {
      const text = el.textContent ?? "";
      ScrollTrigger.create({
        trigger: el,
        start: "top 90%",
        once: true,
        onEnter: () => void scramble(el, text, { duration: Number(el.dataset.duration ?? 800) }),
      });
    });
    root.querySelectorAll<HTMLElement>("[data-count]").forEach((el) => {
      const target = Number(el.dataset.count);
      if (!Number.isFinite(target)) return;
      const dec = Number(el.dataset.decimals ?? 0);
      const pre = el.dataset.prefix ?? "";
      const suf = el.dataset.suffix ?? "";
      const o = { v: 0 };
      const fmt = (v: number) => pre + v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }) + suf;
      el.textContent = fmt(0);
      gsap.to(o, {
        v: target,
        duration: 2.2,
        ease: "expo.out",
        scrollTrigger: { trigger: el, start: "top 90%", once: true },
        onUpdate: () => (el.textContent = fmt(o.v)),
      });
    });
  }, root);
  requestAnimationFrame(() => ScrollTrigger.refresh());
  return () => ctx.revert();
}

/** Magnetic pull toward the pointer for [data-magnetic] elements inside root. */
export function wireMagnetic(root: HTMLElement): () => void {
  if (reducedMotion() || !matchMedia("(pointer: fine)").matches) return () => {};
  const els = Array.from(root.querySelectorAll<HTMLElement>("[data-magnetic]"));
  const offs = els.map((el) => {
    const xTo = gsap.quickTo(el, "x", { duration: 0.6, ease: "elastic.out(1, 0.4)" });
    const yTo = gsap.quickTo(el, "y", { duration: 0.6, ease: "elastic.out(1, 0.4)" });
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      xTo((e.clientX - (r.left + r.width / 2)) * 0.35);
      yTo((e.clientY - (r.top + r.height / 2)) * 0.35);
    };
    const leave = () => {
      xTo(0);
      yTo(0);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    return () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
    };
  });
  return () => offs.forEach((f) => f());
}
