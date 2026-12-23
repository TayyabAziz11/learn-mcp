// Widget for show_stock: products with how many are on hand, the reorder
// point and a status, worst first. The filter chips and "Load more" call
// show_stock again from the widget (read-only), so the person can look
// around without another turn of the conversation. "Reorder what's low"
// hands back to the model, which opens the reorder form.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { DataTable, StatusBadge, WidgetMessage } from "../shared/components";
import { toToolResult, useApp } from "../shared/use-app";

type Filter = "all" | "low" | "out";

interface StockRow {
  sku: string;
  name: string;
  unit: string;
  onHand: number;
  reorderPoint: number;
  supplierName: string | null;
  status: "ok" | "low" | "out";
}

interface ShowStockResult {
  rows: StockRow[];
  total: number;
  filter: Filter;
}

function isShowStockResult(value: unknown): value is ShowStockResult {
  return !!value && typeof value === "object" && Array.isArray((value as ShowStockResult).rows) && "filter" in value;
}

const PAGE = 25;

function StockTable() {
  const { app, input, result } = useApp("StockTable");
  const [rows, setRows] = useState<StockRow[]>([]);
  const [total, setTotal] = useState(0);
  const [filter, setFilter] = useState<Filter>("all");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The model's own call fills the table first.
  useEffect(() => {
    if (result && !result.isError && isShowStockResult(result.structuredContent)) {
      setRows(result.structuredContent.rows);
      setTotal(result.structuredContent.total);
      setFilter(result.structuredContent.filter);
    }
  }, [result]);

  const load = useCallback(
    async (nextFilter: Filter, offset: number) => {
      if (!app) return;
      setLoading(true);
      setError(null);
      try {
        const search = typeof input?.search === "string" ? input.search : undefined;
        const r = toToolResult(await app.callServerTool({ name: "show_stock", arguments: { filter: nextFilter, search, limit: PAGE, offset } }));
        if (r.isError || !isShowStockResult(r.structuredContent)) {
          setError(r.text ?? "Could not load the stock.");
          return;
        }
        const page = r.structuredContent;
        setRows((prev) => (offset === 0 ? page.rows : [...prev, ...page.rows]));
        setTotal(page.total);
        setFilter(nextFilter);
      } catch {
        setError("The server could not be reached. Try again.");
      } finally {
        setLoading(false);
      }
    },
    [app, input],
  );

  if (!result) return <WidgetMessage kind="waiting">Loading the stock…</WidgetMessage>;
  if (result.isError) return <WidgetMessage kind="error">{result.text ?? "Could not load the stock."}</WidgetMessage>;

  const lowCount = rows.filter((r) => r.status !== "ok").length;

  return (
    <div className="stack">
      <div className="row-between">
        <div className="chips" role="group" aria-label="Filter">
          {(["all", "low", "out"] as const).map((f) => (
            <button key={f} className="btn chip" aria-pressed={filter === f} disabled={loading} onClick={() => load(f, 0)}>
              {f === "all" ? "All" : f === "low" ? "Low or out" : "Out"}
            </button>
          ))}
        </div>
        <span className="muted">
          {rows.length} of {total}
        </span>
      </div>
      {error && <WidgetMessage kind="error">{error}</WidgetMessage>}
      <DataTable<StockRow>
        columns={[
          { key: "sku", label: "SKU" },
          { key: "name", label: "Product" },
          { key: "onHand", label: "On hand", format: "count", render: (r) => `${r.onHand} ${r.unit}` },
          { key: "reorderPoint", label: "Reorder at", format: "count" },
          { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status} /> },
          { key: "supplierName", label: "Supplier", render: (r) => r.supplierName ?? <span className="muted">none</span> },
        ]}
        rows={rows}
        rowKey={(r) => r.sku}
        emptyText={filter === "all" ? "No products yet." : "Nothing is low. Every product is above its reorder point."}
        onLoadMore={rows.length < total ? () => load(filter, rows.length) : undefined}
        loadingMore={loading}
      />
      {lowCount > 0 && app && (
        <div>
          <button
            className="btn btn-primary"
            onClick={() =>
              app.sendMessage({ role: "user", content: [{ type: "text", text: "Suggest what to reorder for the products that are low or out." }] })
            }
          >
            Reorder what's low
          </button>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
