import { useId } from "react";

/**
 * The ANYONYX mark, "the sealed state": a solid disc (a qubit, a stone of onyx) whose middle band is redacted by a bar
 * that runs past both edges. The disc is cut around the bar, so the mark sits on any background. It reads as θ, the
 * angle that describes a qubit's state, with the readout blacked out.
 *
 * The same geometry is written out in public/favicon.svg and design/brand/anyonyx/ (keep them in step).
 */
export const MARK = {
  r: 25,
  cut: { y: 23, h: 18 },
  bar: { x: 1, y: 27, w: 62, h: 10 },
} as const;

export function Mark({ className = "wordmark-mark", title }: { className?: string; title?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <svg
      className={className}
      viewBox="0 0 64 64"
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      focusable="false"
    >
      <defs>
        <mask id={`axm-${id}`} maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
          <rect width="64" height="64" fill="#fff" />
          <rect x="0" y={MARK.cut.y} width="64" height={MARK.cut.h} fill="#000" />
        </mask>
      </defs>
      <circle className="mk-disc" cx="32" cy="32" r={MARK.r} mask={`url(#axm-${id})`} />
      <rect className="mk-bar" x={MARK.bar.x} y={MARK.bar.y} width={MARK.bar.w} height={MARK.bar.h} />
    </svg>
  );
}
