// One headline number, with its change since the previous period.
import { formatChange, formatValue } from "../format";

export interface KpiCardProps {
  label: string;
  value: number;
  previous?: number | null;
  format: "money" | "count";
  /** What "previous" refers to, for the change line, e.g. "last month". */
  versus?: string;
}

export function KpiCard({ label, value, previous, format, versus = "previous period" }: KpiCardProps) {
  const change = formatChange(value, previous, versus);
  const direction = previous === null || previous === undefined || value === previous ? "" : value > previous ? "up" : "down";
  return (
    <div className="card kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{formatValue(value, format)}</div>
      {change && <div className={`kpi-change ${direction}`}>{change}</div>}
    </div>
  );
}

/** A responsive row of KPI cards. */
export function KpiRow({ cards }: { cards: KpiCardProps[] }) {
  return (
    <div className="kpi-row">
      {cards.map((card) => (
        <KpiCard key={card.label} {...card} />
      ))}
    </div>
  );
}
