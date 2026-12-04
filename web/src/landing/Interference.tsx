import { useEffect, useRef } from "react";
import { reducedMotion } from "../motion/motion";

/**
 * The ANYONYX field: waves from a few point sources interfering, the double-slit picture of superposition, drawn as
 * 1-bit pixels with an 8×8 ordered dither. Plain 2D canvas, no WebGL: each frame computes one value per pixel at a low
 * resolution and the browser scales it up with crisp edges.
 *
 * Three tones: black, the accent (where the waves add up) and ivory (the brightest fringes). The pointer adds a moving
 * source when `follow` is set. It renders only while on screen, at about 30 frames a second, and draws one still frame
 * under reduced motion.
 */

type Fade = "hero" | "band" | "panel" | "none";

const BAYER8 = (() => {
  const m = [
    [0, 32, 8, 40, 2, 34, 10, 42],
    [48, 16, 56, 24, 50, 18, 58, 26],
    [12, 44, 4, 36, 14, 46, 6, 38],
    [60, 28, 52, 20, 62, 30, 54, 22],
    [3, 35, 11, 43, 1, 33, 9, 41],
    [51, 19, 59, 27, 49, 17, 57, 25],
    [15, 47, 7, 39, 13, 45, 5, 37],
    [63, 31, 55, 23, 61, 29, 53, 21],
  ];
  const out = new Float32Array(64);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) out[y * 8 + x] = (m[y][x] + 0.5) / 64;
  return out;
})();

/** Reads a CSS colour as 0xAABBGGRR for an ImageData Uint32 view (little-endian). */
function rgba32(css: string, fallback: number): number {
  const m = css.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (255 << 24) | (b << 16) | (g << 8) | r;
}

export function Interference({
  className,
  fade = "none",
  follow = false,
  seed = 0,
  px = 4,
  gain = 1,
  speed = 1,
  sources = [
    [0.62, 0.3],
    [0.86, 0.66],
  ],
  waves = 30,
}: {
  className?: string;
  fade?: Fade;
  follow?: boolean;
  seed?: number;
  /** Size of one field pixel in CSS pixels (raised automatically on big screens to bound the work per frame). */
  px?: number;
  gain?: number;
  speed?: number;
  /** Centres of the two emitters, as fractions of width and height. */
  sources?: [number, number][];
  /** Waves per screen height: lower is wider rings. */
  waves?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);

  const srcKey = JSON.stringify(sources);
  useEffect(() => {
    const src = JSON.parse(srcKey) as [number, number][];
    const cv = ref.current;
    if (!cv) return;
    const ctx = cv.getContext("2d", { alpha: true });
    if (!ctx) return;

    let w = 0;
    let h = 0;
    let img: ImageData | null = null;
    let buf: Uint32Array | null = null;
    let mask: Float32Array | null = null;
    let raf = 0;
    let last = 0;
    let visible = false;
    let t = seed * 7.3;
    const still = reducedMotion();
    const ptr = { x: 0.72, y: 0.4, tx: 0.72, ty: 0.4, on: 0, ton: 0 };

    const style = getComputedStyle(cv);
    let A = rgba32(style.getPropertyValue("--field-a"), 0xffff493d);
    let B = rgba32(style.getPropertyValue("--field-b"), 0xffeee8e4);

    const buildMask = () => {
      mask = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        const v = y / Math.max(1, h - 1);
        for (let x = 0; x < w; x++) {
          const u = x / Math.max(1, w - 1);
          let m = 1;
          if (fade === "hero" && w < h) {
            // Portrait: the copy sits on top, so the field lives in the lower part, behind the demo.
            const up = Math.min(1, Math.max(0, (v - 0.45) / 0.2));
            const low = 1 - Math.min(1, Math.max(0, (v - 0.9) / 0.1));
            m = up * up * (3 - 2 * up) * low;
          } else if (fade === "hero") {
            // Nothing behind the copy on the left; full strength from the middle right, easing out at the bottom.
            const right = Math.min(1, Math.max(0, (u - 0.4) / 0.22));
            const low = 1 - Math.min(1, Math.max(0, (v - 0.78) / 0.22));
            m = right * right * (3 - 2 * right) * low;
          } else if (fade === "band") {
            const c = 1 - Math.abs(v - 0.5) * 2;
            const e = Math.min(1, u * 6, (1 - u) * 6);
            m = Math.min(1, c * 1.6) * e;
          } else if (fade === "panel") {
            const e = Math.min(1, u * 5, (1 - u) * 5, v * 5, (1 - v) * 5);
            m = e;
          }
          mask[y * w + x] = m;
        }
      }
    };

    const size = () => {
      const r = cv.getBoundingClientRect();
      if (!r.width || !r.height) return;
      let p = px;
      while ((r.width / p) * (r.height / p) > 120_000) p += 1;
      const nw = Math.max(8, Math.round(r.width / p));
      const nh = Math.max(8, Math.round(r.height / p));
      if (nw === w && nh === h) return;
      w = nw;
      h = nh;
      cv.width = w;
      cv.height = h;
      // One field pixel becomes one round dot (see .qfield in landing.css), to match the dot-matrix type.
      cv.style.setProperty("--dot-x", `${r.width / w}px`);
      cv.style.setProperty("--dot-y", `${r.height / h}px`);
      img = ctx.createImageData(w, h);
      buf = new Uint32Array(img.data.buffer);
      buildMask();
      const s = getComputedStyle(cv);
      A = rgba32(s.getPropertyValue("--field-a"), A);
      B = rgba32(s.getPropertyValue("--field-b"), B);
      draw();
    };

    const draw = () => {
      if (!buf || !img || !mask) return;
      const asp = w / h;
      // Two emitters drifting on slow orbits, plus the pointer.
      const [a, b] =
        fade === "hero" && w < h
          ? ([
              [0.3, 0.74],
              [0.82, 0.9],
            ] as [number, number][])
          : src;
      const s1x = (a[0] + 0.05 * Math.sin(t * 0.23 + seed)) * asp;
      const s1y = a[1] + 0.07 * Math.cos(t * 0.31 + seed);
      const s2x = (b[0] + 0.05 * Math.cos(t * 0.19 + seed * 2)) * asp;
      const s2y = b[1] + 0.07 * Math.sin(t * 0.27 + seed * 3);
      const s3x = ptr.x * asp;
      const s3y = ptr.y;
      const on = ptr.on;
      const k = waves;
      const ph = t * 2.4;
      const inv = 1 / h;
      let i = 0;
      for (let y = 0; y < h; y++) {
        const fy = y * inv;
        const row = (y & 7) * 8;
        const d1y = (fy - s1y) * (fy - s1y);
        const d2y = (fy - s2y) * (fy - s2y);
        const d3y = (fy - s3y) * (fy - s3y);
        for (let x = 0; x < w; x++, i++) {
          const m = mask[i];
          if (m < 0.01) {
            buf[i] = 0;
            continue;
          }
          const fx = x * inv;
          const r1 = Math.sqrt((fx - s1x) * (fx - s1x) + d1y);
          const r2 = Math.sqrt((fx - s2x) * (fx - s2x) + d2y);
          // Thin crests: each source draws sharp rings; where two crests cross they add up to white.
          let c1 = 0.5 + 0.5 * Math.sin(r1 * k - ph);
          let c2 = 0.5 + 0.5 * Math.sin(r2 * k * 1.12 - ph * 1.07);
          c1 *= c1 * c1 * c1;
          c2 *= c2 * c2 * c2;
          // Quiet at the very centre of each source, so the rings read instead of a blob.
          const a1 = Math.min(1, r1 * 9) / (1 + r1 * 1.5);
          const a2 = Math.min(1, r2 * 9) / (1 + r2 * 1.5);
          let I = c1 * a1 + c2 * a2 + c1 * c2 * 1.1;
          if (on > 0.01) {
            const r3 = Math.sqrt((fx - s3x) * (fx - s3x) + d3y);
            let c3 = 0.5 + 0.5 * Math.sin(r3 * k * 1.3 - ph * 1.4);
            c3 *= c3 * c3 * c3;
            I += (on * c3) / (1 + r3 * 4) + on * c3 * (c1 + c2) * 0.6;
          }
          I *= m * gain;
          const th = BAYER8[row + (x & 7)];
          buf[i] = I > 0.7 + th * 0.45 ? B : I > 0.06 + th * 0.8 ? A : 0;
        }
      }
      ctx.putImageData(img, 0, 0);
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (now - last < 33) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      t += dt * speed;
      ptr.x += (ptr.tx - ptr.x) * 0.06;
      ptr.y += (ptr.ty - ptr.y) * 0.06;
      ptr.on += (ptr.ton - ptr.on) * 0.05;
      draw();
    };

    const start = () => {
      if (still || raf || !visible) return;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };
    const stop = () => {
      cancelAnimationFrame(raf);
      raf = 0;
    };

    const ro = new ResizeObserver(size);
    ro.observe(cv);
    const io = new IntersectionObserver((es) => {
      visible = es.some((e) => e.isIntersecting);
      if (visible) start();
      else stop();
    });
    io.observe(cv);

    const onMove = (e: PointerEvent) => {
      if (!follow || e.pointerType === "touch") return;
      const r = cv.getBoundingClientRect();
      ptr.tx = (e.clientX - r.left) / r.width;
      ptr.ty = (e.clientY - r.top) / r.height;
      ptr.ton = ptr.ty > -0.1 && ptr.ty < 1.1 ? 1 : 0;
    };
    const onLeave = () => (ptr.ton = 0);
    const onVis = () => (document.hidden ? stop() : start());
    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerleave", onLeave);
    document.addEventListener("visibilitychange", onVis);
    size();

    return () => {
      stop();
      ro.disconnect();
      io.disconnect();
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [fade, follow, seed, px, gain, speed, srcKey, waves]);

  return <canvas ref={ref} className={`qfield ${className ?? ""}`} aria-hidden="true" />;
}
