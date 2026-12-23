// Shared formatting helpers for widgets. Money arrives as numbers and dates
// as ISO strings; every widget formats them the same way through these.
export type ValueFormat = "money" | "count" | "date" | "text";

// Each widget runs in its own iframe, so this is per widget: set it from
// the company's currency when a tool result carries one.
let displayCurrency = "USD";

export function setDisplayCurrency(currency: string | undefined): void {
  if (currency && /^[A-Z]{3}$/.test(currency)) displayCurrency = currency;
}

export function formatMoney(value: string | number): string {
  const n = Number(value);
  if (Number.isNaN(n)) return String(value);
  return n.toLocaleString(undefined, { style: "currency", currency: displayCurrency });
}

export function formatCount(value: string | number): string {
  const n = Number(value);
  if (Number.isNaN(n)) return String(value);
  return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
}

export function formatDate(isoDate: string): string {
  const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

/** "2026-03" → "Mar 2026", for monthly totals. */
export function formatMonth(yearMonth: string): string {
  const d = new Date(`${yearMonth.slice(0, 7)}-01T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return yearMonth;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", timeZone: "UTC" });
}

export function formatValue(value: unknown, format: ValueFormat): string {
  if (value === null || value === undefined) return "—";
  switch (format) {
    case "money":
      return formatMoney(value as string | number);
    case "count":
      return formatCount(value as string | number);
    case "date":
      return formatDate(String(value));
    default:
      return String(value);
  }
}

/** "+12% vs last month", or null when there's nothing to compare with. */
export function formatChange(current: number, previous: number | null | undefined, versus: string): string | null {
  if (previous === null || previous === undefined) return null;
  if (previous === 0) return current === 0 ? `no change vs ${versus}` : `new vs ${versus}`;
  const pct = ((current - previous) / Math.abs(previous)) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(0)}% vs ${versus}`;
}
