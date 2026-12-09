// Widget for the get_sales_summary tool. Renders a simple horizontal bar
// chart — CSS bars, no charting library — since this is a single-series
// revenue breakdown, not a case that needs a full charting dependency.
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { App } from "../shared/ext-apps-shim";
import { formatDate, formatMoney } from "../shared/format";

type GroupBy = "month" | "product" | "customer";

interface SalesSummaryResult {
  groupBy: GroupBy;
  rows: Record<string, unknown>[];
}

interface Bar {
  key: string;
  label: string;
  revenue: number;
}

// The server returns a human-readable summary as content[0].text (e.g. "No
// data yet, grouped by month.") and the actual data as structuredContent —
// the widget must read structuredContent, never try to JSON.parse the text.
function isSalesSummaryResult(value: unknown): value is SalesSummaryResult {
  return !!value && typeof value === "object" && Array.isArray((value as SalesSummaryResult).rows);
}

// month rows are { month, revenue }; product/customer rows are { label,
// revenue } — normalized here so the rest of the component doesn't care.
function toBars(result: SalesSummaryResult): Bar[] {
  return result.rows.map((row, i) => {
    const rawLabel = (row.label as string | undefined) ?? (row.month as string | undefined) ?? String(i);
    const label = result.groupBy === "month" ? formatDate(`${rawLabel}-01`) : rawLabel;
    return {
      key: String(row.month ?? row.label ?? i),
      label,
      revenue: Number(row.revenue) || 0,
    };
  });
}

function SalesChart() {
  const [bars, setBars] = useState<Bar[] | null>(null);
  const [groupBy, setGroupBy] = useState<GroupBy | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const instance = new App({ name: "SalesChart", version: "0.1.0" }, {}, { autoResize: true });

    instance.ontoolresult = ({ structuredContent }) => {
      const result = structuredContent;
      if (!isSalesSummaryResult(result)) {
        setError("Could not read the sales summary result.");
        return;
      }
      setError(null);
      setGroupBy(result.groupBy);
      setBars(toBars(result));
    };

    const applyTheme = () => {
      const theme = instance.getHostContext()?.theme;
      document.documentElement.classList.toggle("dark", theme === "dark");
    };
    instance.onhostcontextchanged = applyTheme;

    instance.connect().then(applyTheme);
  }, []);

  if (error) {
    return <p className="error-text">{error}</p>;
  }

  if (!bars || bars.length === 0) {
    return <p className="muted">{bars ? "No revenue yet." : "Waiting for get_sales_summary result…"}</p>;
  }

  const max = Math.max(...bars.map((b) => b.revenue), 1);

  return (
    <div>
      <p className="muted" style={{ margin: "0 0 10px" }}>
        Revenue by {groupBy}
      </p>
      {bars.map((bar) => (
        <div key={bar.key} style={{ marginBottom: 10 }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: 12,
              marginBottom: 3,
            }}
          >
            <span>{bar.label}</span>
            <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatMoney(String(bar.revenue))}</span>
          </div>
          <div style={{ background: "var(--row-hover)", borderRadius: 4, height: 8 }}>
            <div
              style={{
                width: `${(bar.revenue / max) * 100}%`,
                background: "var(--accent)",
                borderRadius: 4,
                height: 8,
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
