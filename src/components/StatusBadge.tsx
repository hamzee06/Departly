import type { ArrivalStatus } from "@/modules/commute/departure";

const LABEL: Record<ArrivalStatus, { text: string; bg: string; fg: string }> = {
  on_track: { text: "On track", bg: "var(--ok-soft)", fg: "var(--ok)" },
  minor_delay: { text: "Minor delay", bg: "var(--warn-soft)", fg: "var(--warn)" },
  at_risk: { text: "At risk", bg: "var(--warn-soft)", fg: "var(--warn)" },
  likely_late: { text: "Likely late", bg: "var(--err-soft)", fg: "var(--err)" },
  unknown: { text: "Status unknown", bg: "var(--brand-soft)", fg: "var(--badge-ink)" },
};

/** Always text, never colour alone. */
export function StatusBadge({ status }: { status: ArrivalStatus }) {
  const s = LABEL[status];
  return <span className="badge" style={{ background: s.bg, color: s.fg, fontSize: ".9rem", padding: ".2rem .7rem" }}>{s.text}</span>;
}
