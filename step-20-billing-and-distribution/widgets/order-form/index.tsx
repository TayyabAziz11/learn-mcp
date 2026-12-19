// Widget for create_order and view_draft.
//
// - After create_order it shows the receipt and lets the user adjust the
//   quantities and place another order for the same customer and products,
//   by calling create_order directly (a widget-initiated write).
// - After view_draft it shows the draft order kept in the user's Durable
//   Object (step 11), read-only: submitting a draft stays a model decision
//   through submit_draft, so the user confirms it in the conversation.
//
// There's no list_products/list_customers tool to build a picker from, so
// this is not a "start from scratch" order form.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { DataTable, Field, Form, WidgetMessage } from "../shared/components";
import { formatDate, formatMoney } from "../shared/format";
import { toToolResult, useApp, type AppInstance } from "../shared/use-app";

interface LineItem {
  productId: string;
  quantity: number;
}

interface CreateOrderResult {
  orderId: string;
  orderDate: string;
  total: string;
}

interface ViewDraftResult {
  draft: { draftId: string; customerId: string | null; lineItems: LineItem[] } | null;
}

function isCreateOrderResult(value: unknown): value is CreateOrderResult {
  return !!value && typeof value === "object" && typeof (value as CreateOrderResult).orderId === "string";
}

function isViewDraftResult(value: unknown): value is ViewDraftResult {
  return !!value && typeof value === "object" && "draft" in value;
}

function DraftView({ draft }: { draft: ViewDraftResult["draft"] }) {
  if (!draft || draft.lineItems.length === 0) {
    return <WidgetMessage kind="empty">No draft order in progress.</WidgetMessage>;
  }
  return (
    <div>
      <DataTable<LineItem>
        title="Draft order"
        columns={[
          { key: "productId", label: "Product" },
          { key: "quantity", label: "Quantity", format: "count" },
        ]}
        rows={draft.lineItems}
        rowKey={(li) => li.productId}
      />
      <p className="muted">
        {draft.customerId ? `Customer ${draft.customerId}. ` : "No customer chosen yet. "}
        Ask in the chat to add items or submit the draft.
      </p>
    </div>
  );
}

function OrderForm() {
  const { app, input, result, setResult } = useApp("OrderForm");
  const [lineItems, setLineItems] = useState<LineItem[]>([]);
  const [submitting, setSubmitting] = useState(false);

  // Start the editable quantities from what the model ordered.
  useEffect(() => {
    const items = input?.lineItems as LineItem[] | undefined;
    if (items) setLineItems(items.map((li) => ({ ...li })));
  }, [input]);

  const placeAnother = useCallback(async () => {
    const customerId = input?.customerId as string | undefined;
    if (!app || !customerId || lineItems.length === 0) return;
    setSubmitting(true);
    try {
      const response = await app.callServerTool({ name: "create_order", arguments: { customerId, lineItems } });
      setResult(toToolResult(response));
      if (!response.isError && isCreateOrderResult(response.structuredContent)) {
        tellTheConversation(app, response.structuredContent);
      }
    } catch {
      setResult({ structuredContent: undefined, text: "The order could not be placed.", isError: true });
    } finally {
      setSubmitting(false);
    }
  }, [app, input, lineItems, setResult]);

  if (!result) return <WidgetMessage kind="waiting">Waiting for the order…</WidgetMessage>;
  if (isViewDraftResult(result.structuredContent)) return <DraftView draft={result.structuredContent.draft} />;

  const receipt = !result.isError && isCreateOrderResult(result.structuredContent) ? result.structuredContent : null;

  return (
    <div className="stack">
      {result.isError && <WidgetMessage kind="error">{result.text ?? "The order could not be placed."}</WidgetMessage>}
      {receipt && (
        <p style={{ margin: 0 }}>
          Order <strong>{receipt.orderId}</strong> placed for <strong>{formatMoney(receipt.total)}</strong> on{" "}
          {formatDate(receipt.orderDate)}.
        </p>
      )}
      {lineItems.length > 0 && (
        <Form submitLabel="Place another order" submittingLabel="Placing…" submitting={submitting} onSubmit={placeAnother}>
          {lineItems.map((item, i) => (
            <Field key={item.productId} label={<span className="muted">{item.productId}</span>}>
              <input
                type="number"
                min={1}
                max={100000}
                value={item.quantity}
                onChange={(e) => {
                  const quantity = Math.min(100000, Math.max(1, Number(e.target.value) || 1));
                  setLineItems((prev) => prev.map((li, j) => (j === i ? { ...li, quantity } : li)));
                }}
              />
            </Field>
          ))}
        </Form>
      )}
    </div>
  );
}

// Lets the model know a widget-initiated order went through, so the user
// doesn't have to describe it back.
function tellTheConversation(app: AppInstance, order: CreateOrderResult) {
  app.sendMessage({
    role: "user",
    content: [{ type: "text", text: `Placed order ${order.orderId} for ${order.total} on ${order.orderDate}.` }],
  });
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
