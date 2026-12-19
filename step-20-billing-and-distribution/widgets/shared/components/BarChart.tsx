// A single-series horizontal bar chart in plain CSS: every chart here is a
// revenue breakdown, which doesn't need a charting library (and a library
// would add weight to every widget payload).
import { formatValue } from "../format";

export interface Bar {
  key: string;
  label: string;
  value: number;
}

export interface BarChartProps {
  title?: string;
  bars: Bar[];
  format: "money" | "count";
  /** Bars beyond this are folded into one "Other" bar, to keep it readable. */
  maxBars?: number;
  emptyText?: string;
}

export function foldBars(bars: Bar[], maxBars: number): Bar[] {
  if (bars.length <= maxBars) return bars;
  const kept = bars.slice(0, maxBars);
  const rest = bars.slice(maxBars).reduce((sum, b) => sum + b.value, 0);
  return [...kept, { key: "__other", label: `Other (${bars.length - maxBars})`, value: rest }];
}

export function BarChart({ title, bars, format, maxBars = 12, emptyText = "No data yet." }: BarChartProps) {
  const shown = foldBars(bars, maxBars);
  const max = Math.max(...shown.map((b) => b.value), 1);
  return (
    <div>
      {title && <p className="widget-title">{title}</p>}
      {shown.length === 0 && <p className="muted">{emptyText}</p>}
      {shown.map((bar) => (
        <div key={bar.key} className="bar">
          <div className="bar-head">
            <span>{bar.label}</span>
            <span className="tabular">{formatValue(bar.value, format)}</span>
          </div>
          <div className="bar-track">
            <div className="bar-fill" style={{ width: `${(Math.max(bar.value, 0) / max) * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}
