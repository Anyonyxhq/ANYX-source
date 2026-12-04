import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

/**
 * A small time-series line chart for percentages: one y-axis (0 to a clean max), hairline grid, 2px lines, direct
 * end labels, a crosshair with one tooltip for every series (pointer and arrow keys), and a data-table twin.
 * Colours come from CSS classes (.ln-<key>), so the Q-Day theme restyles it.
 */
export interface Series {
  key: string;
  label: string;
  values: number[];
}

const fmtTime = (t: number, withTime: boolean) =>
  new Date(t * 1000).toLocaleString("en-US", withTime ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric" });

function niceMax(v: number): number {
  if (v <= 0) return 10;
  const steps = [1, 2, 2.5, 5, 10];
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const s of steps) if (s * mag >= v) return s * mag;
  return 10 * mag;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(640);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth || 640);
    const ro = new ResizeObserver(() => setW(el.clientWidth || 640));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

export function LineChart({ times, series, label, unit = "%", height = 240 }: { times: number[]; series: Series[]; label: string; unit?: string; height?: number }) {
  const [wrapRef, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number>();
  const n = times.length;
  const m = { top: 12, right: 92, bottom: 28, left: 44 };
  const iw = Math.max(80, width - m.left - m.right);
  const ih = height - m.top - m.bottom;
  const max = niceMax(Math.max(...series.flatMap((s) => s.values), 0) * 1.1);
  const t0 = times[0] ?? 0;
  const t1 = times[n - 1] ?? 1;
  const x = (t: number) => m.left + (t1 === t0 ? iw / 2 : ((t - t0) / (t1 - t0)) * iw);
  const y = (v: number) => m.top + ih - (v / max) * ih;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const spanDays = (t1 - t0) / 86400;
  const xTicks = useMemo(() => {
    const k = Math.min(n, Math.max(2, Math.floor(iw / 110)));
    if (n < 2) return times.slice(0, 1);
    return Array.from({ length: k }, (_, i) => t0 + ((t1 - t0) * i) / (k - 1));
  }, [n, iw, t0, t1, times]);

  const pick = (clientX: number, el: Element) => {
    const r = el.getBoundingClientRect();
    const px = clientX - r.left;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(x(times[i]) - px);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    setHover(best);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowLeft") setHover((h) => Math.max(0, (h ?? n) - 1));
    else if (e.key === "ArrowRight") setHover((h) => Math.min(n - 1, (h ?? -1) + 1));
    else if (e.key === "Escape") setHover(undefined);
    else return;
    e.preventDefault();
  };
  useEffect(() => setHover(undefined), [n]);

  const path = (vals: number[]) => vals.map((v, i) => `${i ? "L" : "M"}${x(times[i]).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const h = hover;
  const tipLeft = h !== undefined ? Math.min(Math.max(x(times[h]) + 12, 0), width - 190) : 0;

  return (
    <div className="chart" ref={wrapRef}>
      <ul className="legend chart-legend">
        {series.map((s) => (
          <li key={s.key}>
            <span className={`linekey ln-${s.key}`} aria-hidden="true" />
            {s.label}
          </li>
        ))}
      </ul>
      <div className="chart-plot">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={`${label}. ${n} points. Use the left and right arrow keys to read values.`}
          tabIndex={0}
          onKeyDown={onKey}
          onPointerMove={(e: PointerEvent<SVGSVGElement>) => pick(e.clientX, e.currentTarget)}
          onPointerLeave={() => setHover(undefined)}
          onBlur={() => setHover(undefined)}
        >
          {ticks.map((v) => (
            <g key={v}>
              <line className="chart-grid" x1={m.left} x2={m.left + iw} y1={y(v)} y2={y(v)} />
              <text className="chart-tick" x={m.left - 8} y={y(v)} textAnchor="end" dominantBaseline="middle">
                {Number.isInteger(v) ? v : v.toFixed(1)}
                {unit}
              </text>
            </g>
          ))}
          {xTicks.map((t, i) => (
            <text
              key={i}
              className="chart-tick"
              x={x(t)}
              y={m.top + ih + 18}
              textAnchor={xTicks.length === 1 ? "middle" : i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"}
            >
              {fmtTime(t, spanDays < 3)}
            </text>
          ))}
          {series.map((s) => (
            <g key={s.key} className={`ln-${s.key}`}>
              {n > 1 && <path className="chart-line" d={path(s.values)} />}
              <circle className="chart-dot" cx={x(times[n - 1])} cy={y(s.values[n - 1])} r={4} />
              <text className="chart-endlabel" x={x(times[n - 1]) + 10} y={y(s.values[n - 1])} dominantBaseline="middle">
                {s.values[n - 1].toFixed(1)}
                {unit}
              </text>
            </g>
          ))}
          {h !== undefined && (
            <g aria-hidden="true">
              <line className="chart-cross" x1={x(times[h])} x2={x(times[h])} y1={m.top} y2={m.top + ih} />
              {series.map((s) => (
                <circle key={s.key} className={`chart-dot ln-${s.key}`} cx={x(times[h])} cy={y(s.values[h])} r={4} />
              ))}
            </g>
          )}
        </svg>
        {h !== undefined && (
          <div className="chart-tip" style={{ left: tipLeft, top: m.top }} role="status">
            <p className="chart-tip-head">{fmtTime(times[h], true)}</p>
            {series.map((s) => (
              <p key={s.key} className="chart-tip-row">
                <span className={`linekey ln-${s.key}`} aria-hidden="true" />
                <strong className="mono">
                  {s.values[h].toFixed(2)}
                  {unit}
                </strong>
                <span>{s.label}</span>
              </p>
            ))}
          </div>
        )}
      </div>
      <details className="chart-table">
        <summary>Show the data as a table</summary>
        <div className="table-scroll">
          <table className="data">
            <caption className="sr-only">{label}</caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                {series.map((s) => (
                  <th key={s.key} scope="col" className="num">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {times
                .map((t, i) => ({ t, i }))
                .reverse()
                .slice(0, 200)
                .map(({ t, i }) => (
                  <tr key={t}>
                    <td className="mono">{fmtTime(t, true)}</td>
                    {series.map((s) => (
                      <td key={s.key} className="num mono">
                        {s.values[i].toFixed(2)}
                        {unit}
                      </td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
