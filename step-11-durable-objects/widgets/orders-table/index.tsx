// Widget for the list_orders tool. Displays the current page of orders as a
// table and, while there's a nextCursor, lets the user page further without
// a new model turn by calling list_orders again directly through
// app.callServerTool — the same tool, same filters, just the next cursor.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { App } from "../shared/ext-apps-shim";
import { formatDate, formatMoney } from "../shared/format";

interface OrderProduct {
  productId: string;
  name: string;
}

interface Order {
  orderId: string;
  orderDate: string;
  customerId: string;
  customer: string;
  products: OrderProduct[];
  total: string;
}

interface ListOrdersResult {
  orders: Order[];
  nextCursor: string | null;
}

interface ListOrdersFilters {
  fromDate?: string;
  toDate?: string;
  customerId?: string;
  productId?: string;
}

// The server returns a human-readable summary as content[0].text (e.g. "No
// matching orders.") and the actual data as structuredContent — the widget
// must read structuredContent, never try to JSON.parse the text summary.
function isListOrdersResult(value: unknown): value is ListOrdersResult {
  return !!value && typeof value === "object" && Array.isArray((value as ListOrdersResult).orders);
}

function OrdersTable() {
  const [app, setApp] = useState<InstanceType<typeof App> | null>(null);
  const [filters, setFilters] = useState<ListOrdersFilters>({});
  const [orders, setOrders] = useState<Order[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const instance = new App({ name: "OrdersTable", version: "0.1.0" }, {}, { autoResize: true });

    instance.ontoolinput = ({ arguments: args }) => {
      // The filters the model called list_orders with, minus cursor — kept
      // so "Load more" repeats the same search on later pages.
      const { cursor: _cursor, ...rest } = (args as ListOrdersFilters & { cursor?: string }) ?? {};
      setFilters(rest);
    };

    instance.ontoolresult = ({ structuredContent }) => {
      const result = structuredContent;
      if (!isListOrdersResult(result)) {
        setError("Could not read the orders result.");
        return;
      }
      setError(null);
      setOrders(result.orders);
      setNextCursor(result.nextCursor);
    };

    const applyTheme = () => {
      const theme = instance.getHostContext()?.theme;
      document.documentElement.classList.toggle("dark", theme === "dark");
    };
    instance.onhostcontextchanged = applyTheme;

    instance.connect().then(() => {
      applyTheme();
      setApp(instance);
    });
  }, []);

  const loadMore = useCallback(async () => {
    if (!app || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const response = await app.callServerTool({
        name: "list_orders",
        arguments: { ...filters, cursor: nextCursor },
      });
      const result = response.structuredContent;
      if (!isListOrdersResult(result)) {
        setError("Could not load more orders.");
        return;
      }
      setOrders((prev) => [...prev, ...result.orders]);
      setNextCursor(result.nextCursor);
    } catch {
      setError("Could not load more orders.");
    } finally {
      setLoadingMore(false);
    }
  }, [app, nextCursor, filters, loadingMore]);

  if (error) {
    return <p className="error-text">{error}</p>;
  }

  if (orders.length === 0) {
    return <p className="muted">No matching orders.</p>;
  }

  return (
    <div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Customer</th>
            <th>Items</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((order) => (
            <tr key={order.orderId}>
              <td>{formatDate(order.orderDate)}</td>
              <td>{order.customer}</td>
              <td>{order.products.map((p) => p.name).join(", ")}</td>
              <td className="num">{formatMoney(order.total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {nextCursor && (
        <div style={{ marginTop: 10, textAlign: "center" }}>
          <button className="btn" onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
