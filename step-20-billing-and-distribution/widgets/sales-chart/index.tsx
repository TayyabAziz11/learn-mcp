// Widget for get_sales_summary: one revenue breakdown as a bar chart.
import { createRoot } from "react-dom/client";
import { BarChart, WidgetMessage } from "../shared/components";
import { formatMonth } from "../shared/format";
import { useApp } from "../shared/use-app";

type GroupBy = "month" | "product" | "customer";

interface SalesSummaryResult {
  groupBy: GroupBy;
  rows: Record<string, unknown>[];
}

// The data is in structuredContent; content[0].text is only a summary for
// the model, so the widget never parses it.
function isSalesSummaryResult(value: unknown): value is SalesSummaryResult {
  return !!value && typeof value === "object" && Array.isArray((value as SalesSummaryResult).rows);
}

// Month rows are { month, revenue }; product and customer rows are
// { label, revenue }. Normalized here so BarChart sees one shape.
function toBars(result: SalesSummaryResult) {
  return result.rows.map((row, i) => {
    const raw = (row.label as string | undefined) ?? (row.month as string | undefined) ?? String(i);
    return {
      key: String(row.month ?? row.label ?? i),
      label: result.groupBy === "month" ? formatMonth(raw) : raw,
      value: Number(row.revenue) || 0,
    };
  });
}

function SalesChart() {
  const { result } = useApp("SalesChart");
  if (!result) return <WidgetMessage kind="waiting">Waiting for the sales summary…</WidgetMessage>;
  if (!isSalesSummaryResult(result.structuredContent)) {
    return <WidgetMessage kind="error">{result.text ?? "Could not read the sales summary."}</WidgetMessage>;
  }
  const summary = result.structuredContent;
  // Months read best in calendar order; rankings by size are already sorted.
  return (
    <BarChart
      title={`Revenue by ${summary.groupBy}`}
      bars={toBars(summary)}
      format="money"
      maxBars={summary.groupBy === "month" ? 24 : 12}
      emptyText="No revenue yet."
    />
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
