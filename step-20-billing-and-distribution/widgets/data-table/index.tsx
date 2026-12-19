// Widget for answer_business_question. Each named question returns rows of
// a different shape, so the columns come from the rows themselves, and the
// format of each column is guessed from its name (revenue → money, counts
// → numbers, dates → dates).
import { createRoot } from "react-dom/client";
import { DataTable, WidgetMessage, type Column } from "../shared/components";
import type { ValueFormat } from "../shared/format";
import { useApp } from "../shared/use-app";

type Row = Record<string, unknown>;

interface BusinessAnswer {
  question: string;
  rows: Row[];
}

function isBusinessAnswer(value: unknown): value is BusinessAnswer {
  return !!value && typeof value === "object" && Array.isArray((value as BusinessAnswer).rows);
}

function formatFor(key: string): ValueFormat {
  if (/revenue|total|value|amount|price/i.test(key)) return "money";
  if (/date|month|day/i.test(key)) return /month/i.test(key) ? "text" : "date";
  if (/count|quantity|units|orders|customers/i.test(key)) return "count";
  return "text";
}

// "best_customers_by_revenue" → "Best customers by revenue"
function humanize(name: string): string {
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function columnsOf(rows: Row[]): Column<Row>[] {
  const keys = rows.length > 0 ? Object.keys(rows[0]).filter((k) => !/id$/i.test(k)) : [];
  return keys.map((key) => ({ key, label: humanize(key), format: formatFor(key) }));
}

function BusinessAnswerTable() {
  const { result } = useApp("BusinessAnswer");
  if (!result) return <WidgetMessage kind="waiting">Waiting for the answer…</WidgetMessage>;
  if (!isBusinessAnswer(result.structuredContent)) {
    return <WidgetMessage kind="error">{result.text ?? "Could not read the answer."}</WidgetMessage>;
  }
  const { question, rows } = result.structuredContent;
  return (
    <DataTable<Row>
      title={humanize(question)}
      columns={columnsOf(rows)}
      rows={rows.slice(0, 50)}
      rowKey={(_row, i) => String(i)}
      emptyText="No data yet."
    />
  );
}

createRoot(document.getElementById("root")!).render(<BusinessAnswerTable />);
