// Widget for get_sales_kpis: the headline numbers for one period, each
// compared with the period before it.
import { createRoot } from "react-dom/client";
import { KpiRow, WidgetMessage } from "../shared/components";
import { formatDate } from "../shared/format";
import { useApp } from "../shared/use-app";

interface PeriodKpis {
  from: string;
  to: string;
  revenue: number;
  orders: number;
  averageOrderValue: number;
  activeCustomers: number;
}

interface SalesKpisResult {
  period: "month" | "quarter" | "year";
  current: PeriodKpis;
  previous: PeriodKpis;
}

function isSalesKpisResult(value: unknown): value is SalesKpisResult {
  return !!value && typeof value === "object" && "current" in value && "previous" in value;
}

const VERSUS: Record<SalesKpisResult["period"], string> = {
  month: "last month",
  quarter: "last quarter",
  year: "last year",
};

function KpiCards() {
  const { result } = useApp("KpiCards");
  if (!result) return <WidgetMessage kind="waiting">Waiting for the sales numbers…</WidgetMessage>;
  if (!isSalesKpisResult(result.structuredContent)) {
    return <WidgetMessage kind="error">{result.text ?? "Could not read the sales numbers."}</WidgetMessage>;
  }
  const { period, current, previous } = result.structuredContent;
  const versus = VERSUS[period];
  return (
    <div>
      <p className="widget-title">
        This {period}: {formatDate(current.from)} to {formatDate(current.to)}
      </p>
      <KpiRow
        cards={[
          { label: "Revenue", value: current.revenue, previous: previous.revenue, format: "money", versus },
          { label: "Orders", value: current.orders, previous: previous.orders, format: "count", versus },
          {
            label: "Average order",
            value: current.averageOrderValue,
            previous: previous.averageOrderValue,
            format: "money",
            versus,
          },
          {
            label: "Active customers",
            value: current.activeCustomers,
            previous: previous.activeCustomers,
            format: "count",
            versus,
          },
        ]}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<KpiCards />);
