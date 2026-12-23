// Widget for get_inventory_kpis: the stockroom's headline numbers on one
// screen. Each card that points at work to do (low stock, orders waiting
// for approval) has a button that asks the model for the screen that does
// it, so the dashboard leads into the stock table or the purchase-order
// card rather than duplicating them.
import { createRoot } from "react-dom/client";
import { WidgetMessage } from "../shared/components";
import { formatCount, formatMoney, setDisplayCurrency } from "../shared/format";
import { useApp, type AppInstance } from "../shared/use-app";

interface Kpis {
  stockValue: number;
  activeProducts: number;
  lowStock: number;
  outOfStock: number;
  openOrders: { pendingApproval: number; approved: number; sent: number };
  openOrderValue: number;
  averageDeliveryDays: number | null;
  currency: string;
}

function isKpis(value: unknown): value is Kpis {
  return !!value && typeof value === "object" && typeof (value as Kpis).stockValue === "number";
}

function Card({ label, value, note, ask, app, tone }: { label: string; value: string; note?: string; ask?: string; app: AppInstance | null; tone?: "warn" | "bad" }) {
  return (
    <div className="card kpi">
      <div className="kpi-label">{label}</div>
      <div className={`kpi-value${tone ? ` text-${tone}` : ""}`}>{value}</div>
      {note && <div className="muted" style={{ fontSize: 12 }}>{note}</div>}
      {ask && app && (
        <button className="link-button" style={{ fontSize: 12 }} onClick={() => app.sendMessage({ role: "user", content: [{ type: "text", text: ask }] })}>
          Show me
        </button>
      )}
    </div>
  );
}

function KpiDashboard() {
  const { app, result } = useApp("InventoryKpis");
  if (!result) return <WidgetMessage kind="waiting">Loading the numbers…</WidgetMessage>;
  if (result.isError || !isKpis(result.structuredContent)) {
    return <WidgetMessage kind="error">{result.text ?? "Could not load the numbers."}</WidgetMessage>;
  }
  const k = result.structuredContent;
  setDisplayCurrency(k.currency);
  const open = k.openOrders.pendingApproval + k.openOrders.approved + k.openOrders.sent;

  return (
    <div className="kpi-row">
      <Card app={app} label="Stock value (at cost)" value={formatMoney(k.stockValue)} note={`${formatCount(k.activeProducts)} active products`} />
      <Card
        app={app}
        label="Low or out of stock"
        value={formatCount(k.lowStock + k.outOfStock)}
        note={`${k.outOfStock} out, ${k.lowStock} low`}
        tone={k.outOfStock > 0 ? "bad" : k.lowStock > 0 ? "warn" : undefined}
        ask={k.lowStock + k.outOfStock > 0 ? "Show me the stock that is low or out." : undefined}
      />
      <Card
        app={app}
        label="Open purchase orders"
        value={formatCount(open)}
        note={`${k.openOrders.pendingApproval} waiting for approval, ${k.openOrders.approved} approved, ${k.openOrders.sent} sent · ${formatMoney(k.openOrderValue)}`}
        tone={k.openOrders.pendingApproval > 0 ? "warn" : undefined}
        ask={k.openOrders.pendingApproval > 0 ? "Show me the purchase orders waiting for approval." : open > 0 ? "Show me the open purchase orders." : undefined}
      />
      <Card
        app={app}
        label="Average delivery"
        value={k.averageDeliveryDays === null ? "—" : `${k.averageDeliveryDays} days`}
        note={k.averageDeliveryDays === null ? "No deliveries in the last 90 days" : "Sent to received, last 90 days"}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<KpiDashboard />);
