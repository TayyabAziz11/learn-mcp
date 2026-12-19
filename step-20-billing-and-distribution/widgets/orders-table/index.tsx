// Widget for list_orders. Shows the current page of orders and, while there
// is a nextCursor, lets the user page further without a new model turn, by
// calling list_orders again through app.callServerTool with the same
// filters and the next cursor.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { DataTable, WidgetMessage } from "../shared/components";
import { useApp } from "../shared/use-app";

interface Order {
  orderId: string;
  orderDate: string;
  customerId: string;
  customer: string;
  products: { productId: string; name: string }[];
  total: string;
}

interface ListOrdersResult {
  orders: Order[];
  nextCursor: string | null;
}

function isListOrdersResult(value: unknown): value is ListOrdersResult {
  return !!value && typeof value === "object" && Array.isArray((value as ListOrdersResult).orders);
}

function OrdersTable() {
  const { app, input, result } = useApp("OrdersTable");
  const [orders, setOrders] = useState<Order[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new result from the model replaces the list; "Load more" appends.
  useEffect(() => {
    if (!result) return;
    if (!isListOrdersResult(result.structuredContent)) {
      setError(result.text ?? "Could not read the orders.");
      return;
    }
    setError(null);
    setOrders(result.structuredContent.orders);
    setNextCursor(result.structuredContent.nextCursor);
  }, [result]);

  const loadMore = useCallback(async () => {
    if (!app || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      // Repeat the model's own filters, minus its cursor.
      const { cursor: _cursor, ...filters } = input ?? {};
      const response = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor: nextCursor } });
      const more = response.structuredContent;
      if (!isListOrdersResult(more)) {
        setError("Could not load more orders.");
        return;
      }
      setOrders((prev) => [...prev, ...more.orders]);
      setNextCursor(more.nextCursor);
    } catch {
      setError("Could not load more orders.");
    } finally {
      setLoadingMore(false);
    }
  }, [app, input, nextCursor, loadingMore]);

  if (error) return <WidgetMessage kind="error">{error}</WidgetMessage>;
  if (!result) return <WidgetMessage kind="waiting">Waiting for the orders…</WidgetMessage>;

  return (
    <DataTable<Order>
      title="Orders"
      columns={[
        { key: "orderDate", label: "Date", format: "date" },
        { key: "customer", label: "Customer" },
        { key: "products", label: "Items", render: (o) => o.products.map((p) => p.name).join(", ") },
        { key: "total", label: "Total", format: "money" },
      ]}
      rows={orders}
      rowKey={(o) => o.orderId}
      emptyText="No matching orders."
      onLoadMore={nextCursor ? loadMore : undefined}
      loadingMore={loadingMore}
    />
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
