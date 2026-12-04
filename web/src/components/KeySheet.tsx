import { useMemo } from "react";

/**
 * The 1024 one-time keys of a QWOTS tree as a 32 × 32 sheet. Burned keys are filled, the next key is marked in the
 * signal colour. While a tree is being generated, `generated` cells fill in as the worker reports progress.
 */
export function KeySheet({
  total = 1024,
  burned,
  reserved = -1,
  next,
  generated,
  label,
  compact,
}: {
  total?: number;
  /** burned[i] = key i is used on-chain */
  burned?: boolean[];
  /** highest key index reserved locally (burned even if never landed on-chain) */
  reserved?: number;
  next?: number;
  /** number of keys generated so far (for the generation animation) */
  generated?: number;
  label: string;
  compact?: boolean;
}) {
  const cols = Math.ceil(Math.sqrt(total));
  const rows = Math.ceil(total / cols);
  const cell = 10;
  const gap = 2;
  const cells = useMemo(() => {
    const out: { x: number; y: number; cls: string }[] = [];
    for (let i = 0; i < total; i++) {
      const x = (i % cols) * (cell + gap);
      const y = Math.floor(i / cols) * (cell + gap);
      let cls = "k";
      if (generated !== undefined) cls = i < generated ? "k k-gen" : "k";
      else if (burned?.[i]) cls = "k k-used";
      else if (i <= reserved) cls = "k k-reserved";
      if (next === i) cls = "k k-next";
      out.push({ x, y, cls });
    }
    return out;
  }, [total, cols, burned, reserved, next, generated]);
  const w = cols * (cell + gap) - gap;
  const h = rows * (cell + gap) - gap;
  return (
    <svg className={`keysheet ${compact ? "keysheet-compact" : ""}`} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label}>
      {cells.map((c, i) => (
        <rect key={i} x={c.x} y={c.y} width={cell} height={cell} className={c.cls} />
      ))}
    </svg>
  );
}
