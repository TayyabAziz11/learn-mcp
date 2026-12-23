// A small coloured label for a stock status (ok, low, out) or a purchase
// order's status. Colour is never the only signal: the word is always shown.
const TONE: Record<string, "good" | "warn" | "bad" | "neutral"> = {
  ok: "good",
  low: "warn",
  out: "bad",
  pending_approval: "warn",
  approved: "neutral",
  sent: "neutral",
  received: "good",
  rejected: "bad",
  cancelled: "bad",
};

export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge badge-${TONE[status] ?? "neutral"}`}>{status.replace("_", " ")}</span>;
}
