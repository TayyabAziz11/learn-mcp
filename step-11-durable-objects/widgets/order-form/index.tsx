// Widget for the create_order tool. There's no list_products/list_customers
// tool to build a picker from (find_products needs a free-text search
// query, not a flat listing), so this widget doesn't try to be a full
// "start from scratch" order form. Instead it shows the receipt for the
// order the model just placed, and lets the user adjust quantities and
// place another order with the same customer and products by calling
// create_order again directly via app.callServerTool — demonstrating a
// widget-initiated write, not just a display.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { App } from "../shared/ext-apps-shim";
import { formatDate, formatMoney } from "../shared/format";

interface LineItem {
  productId: string;
  quantity: number;
}

interface CreateOrderInput {
  customerId: string;
  lineItems: LineItem[];
}

interface CreateOrderResult {
  orderId: string;
  orderDate: string;
  total: string;
}

// On success the server puts the receipt data in structuredContent (never
// in content[0].text, which is just a human-readable summary). On failure
// there's no structuredContent — content[0].text has the actual message.
function errorTextOf(content: { type: string; text?: string }[] | undefined): string | undefined {
  return content?.find((c) => c.type === "text")?.text;
}

function isCreateOrderResult(value: unknown): value is CreateOrderResult {
  return !!value && typeof value === "object" && typeof (value as CreateOrderResult).orderId === "string";
}

function OrderForm() {
  const [app, setApp] = useState<InstanceType<typeof App> | null>(null);
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [lineItems, setLineItems] = useState<LineItem[]>([]);
  const [receipt, setReceipt] = useState<CreateOrderResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const instance = new App({ name: "OrderForm", version: "0.1.0" }, {}, { autoResize: true });

    instance.ontoolinput = ({ arguments: args }) => {
      const input = args as Partial<CreateOrderInput> | undefined;
      if (input?.customerId) setCustomerId(input.customerId);
      if (input?.lineItems) setLineItems(input.lineItems.map((li) => ({ ...li })));
    };

    instance.ontoolresult = ({ content, structuredContent, isError }) => {
      if (isError) {
        setError(errorTextOf(content) ?? "The order could not be placed.");
        setReceipt(null);
        return;
      }
      const result = structuredContent;
      if (!isCreateOrderResult(result)) {
        setError("Could not read the order result.");
        return;
      }
      setError(null);
      setReceipt(result);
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

  const setQuantity = useCallback((index: number, quantity: number) => {
    setLineItems((prev) => prev.map((li, i) => (i === index ? { ...li, quantity } : li)));
  }, []);

  const placeAnother = useCallback(async () => {
    if (!app || !customerId || lineItems.length === 0 || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await app.callServerTool({
        name: "create_order",
        arguments: { customerId, lineItems },
      });
      if (response.isError) {
        setError(errorTextOf(response.content) ?? "The order could not be placed.");
        return;
      }
      const result = response.structuredContent;
      if (!isCreateOrderResult(result)) {
        setError("Could not read the order result.");
        return;
      }
      setReceipt(result);
      sendPlacedMessage(app, result);
    } catch {
      setError("The order could not be placed.");
    } finally {
      setSubmitting(false);
    }
  }, [app, customerId, lineItems, submitting]);

  return (
    <div>
      {error && <p className="error-text">{error}</p>}

      {receipt && !error && (
        <p>
          Order <strong>{receipt.orderId}</strong> placed for{" "}
          <strong>{formatMoney(receipt.total)}</strong> on {formatDate(receipt.orderDate)}.
        </p>
      )}

      {lineItems.length > 0 && (
        <>
          <table className="data-table">
            <thead>
              <tr>
                <th>Product</th>
                <th className="num">Quantity</th>
              </tr>
            </thead>
            <tbody>
              {lineItems.map((item, i) => (
                <tr key={item.productId}>
                  <td className="muted">{item.productId}</td>
                  <td className="num">
                    <input
                      type="number"
                      min={1}
                      value={item.quantity}
                      onChange={(e) => setQuantity(i, Math.max(1, Number(e.target.value) || 1))}
                      style={{ width: 60, textAlign: "right" }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ marginTop: 10 }}>
            <button className="btn btn-primary" onClick={placeAnother} disabled={submitting}>
              {submitting ? "Placing…" : "Place another order"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// Lets the conversation know a widget-initiated order went through, without
// requiring the user to describe it back to the model themselves.
function sendPlacedMessage(app: InstanceType<typeof App>, result: CreateOrderResult) {
  app.sendMessage({
    role: "user",
    content: [
      {
        type: "text",
        text: `Placed order ${result.orderId} for ${result.total} on ${result.orderDate}.`,
      },
    ],
  });
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
