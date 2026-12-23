// Widget for list_purchase_orders, get_purchase_order and the order's
// decisions (approve_purchase_order, reject_purchase_order,
// confirm_delivery, submit_po_draft's result).
//
// - A list shows each order's number, supplier, status and total; choosing
//   one opens it in place through get_purchase_order (read-only).
// - One order shows its lines, total and timeline, and only the buttons the
//   server listed in `actions` for this person and this status. The server
//   decides who may approve; the widget never guesses from a role, and the
//   tool checks again when it is called. Every decision is confirmed: the
//   ConfirmPanel makes the person type the word the server names.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { ConfirmPanel, DataTable, pendingFrom, StatusBadge, useServerAction, WidgetMessage } from "../shared/components";
import { formatDate, formatMoney, setDisplayCurrency } from "../shared/format";
import { tellModel, useApp, type ToolResult } from "../shared/use-app";

type PoAction = "approve" | "reject" | "confirm_delivery";

interface PoSummary {
  poNumber: string;
  supplierName: string;
  status: string;
  total: number;
  lineCount: number;
  createdAt: string;
  remindersSent: number;
}

interface PoDetail extends PoSummary {
  lines: { lineNo: number; sku: string; name: string; quantity: number; unitCost: number; lineTotal: number }[];
  timeline: { step: string; at: string }[];
  actions?: PoAction[];
}

type View = { kind: "list"; rows: PoSummary[]; total: number } | { kind: "detail"; po: PoDetail };

function viewOf(structured: unknown): View | null {
  if (!structured || typeof structured !== "object") return null;
  const s = structured as Record<string, unknown>;
  if (typeof s.currency === "string") setDisplayCurrency(s.currency);
  if (Array.isArray(s.rows)) return { kind: "list", rows: s.rows as PoSummary[], total: Number(s.total ?? 0) };
  if (Array.isArray(s.lines) && typeof s.poNumber === "string") return { kind: "detail", po: s as unknown as PoDetail };
  return null;
}

const ACTION_TOOL: Record<PoAction, { tool: string; label: string; primary: boolean }> = {
  approve: { tool: "approve_purchase_order", label: "Approve", primary: true },
  reject: { tool: "reject_purchase_order", label: "Reject", primary: false },
  confirm_delivery: { tool: "confirm_delivery", label: "Confirm delivery", primary: true },
};

function Detail({ po, call, busy, onBack }: { po: PoDetail; call: (tool: string, args: Record<string, unknown>) => void; busy: boolean; onBack?: () => void }) {
  const [reason, setReason] = useState("");
  const actions = po.actions ?? [];
  return (
    <div className="stack">
      {onBack && (
        <button className="link-button" onClick={onBack}>
          ← All orders
        </button>
      )}
      <div className="row-between">
        <strong>
          {po.poNumber} · {po.supplierName}
        </strong>
        <StatusBadge status={po.status} />
      </div>
      <ol className="timeline" aria-label="Timeline">
        {po.timeline.map((t) => (
          <li key={t.step}>
            {t.step} {formatDate(t.at)}
          </li>
        ))}
      </ol>
      <DataTable
        columns={[
          { key: "name", label: "Product", render: (l: PoDetail["lines"][number]) => `${l.name} (${l.sku})` },
          { key: "quantity", label: "Qty", format: "count" },
          { key: "unitCost", label: "Unit cost", format: "money" },
          { key: "lineTotal", label: "Line total", format: "money" },
        ]}
        rows={po.lines}
        rowKey={(l) => String(l.lineNo)}
      />
      <div className="row-between">
        <span className="muted">{po.remindersSent > 0 ? `${po.remindersSent} reminder(s) sent` : ""}</span>
        <strong className="tabular">Total {formatMoney(po.total)}</strong>
      </div>
      {actions.includes("reject") && (
        <label className="field">
          <span className="field-label">Reason (for a rejection)</span>
          <input className="wide" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
      )}
      {actions.length > 0 && (
        <div className="chips">
          {actions.map((a) => (
            <button
              key={a}
              className={`btn${ACTION_TOOL[a].primary ? " btn-primary" : ""}`}
              disabled={busy || (a === "reject" && reason.trim() === "")}
              onClick={() => call(ACTION_TOOL[a].tool, a === "reject" ? { poNumber: po.poNumber, reason: reason.trim() } : { poNumber: po.poNumber })}
            >
              {ACTION_TOOL[a].label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function PoCard() {
  const { app, result } = useApp("PurchaseOrderCard");
  const [view, setView] = useState<View | null>(null);
  const [list, setList] = useState<Extract<View, { kind: "list" }> | null>(null);

  const onResult = useCallback(
    (tool: string, r: ToolResult) => {
      const v = viewOf(r.structuredContent);
      if (!v) return;
      setView(v);
      if (v.kind === "detail" && tool !== "get_purchase_order") {
        tellModel(app, `The person confirmed it in the card: ${v.po.poNumber} is now ${v.po.status.replace("_", " ")}.`);
      }
    },
    [app],
  );
  const action = useServerAction(app, onResult);
  const { ask } = action;

  // The model's own call: an order or a list, or a decision waiting for the
  // person's word (the panel, above the order it is about).
  useEffect(() => {
    if (!result || result.isError) return;
    const v = viewOf(result.structuredContent);
    setView(v);
    if (v?.kind === "list") setList(v);
    ask(pendingFrom(result));
  }, [result, ask]);

  if (!result) return <WidgetMessage kind="waiting">Loading the purchase orders…</WidgetMessage>;
  if (result.isError) return <WidgetMessage kind="error">{result.text ?? "Could not load the purchase orders."}</WidgetMessage>;
  if (!view && !action.pending) return <WidgetMessage kind="empty">Nothing to show.</WidgetMessage>;

  return (
    <div className="stack">
      {action.error && <WidgetMessage kind="error">{action.error}</WidgetMessage>}
      {action.pending && <ConfirmPanel pending={action.pending} busy={action.busy} onConfirm={action.confirm} onCancel={action.cancel} />}
      {!view ? null : view.kind === "list" ? (
        <DataTable<PoSummary>
          title={`${view.total} purchase order(s)`}
          columns={[
            {
              key: "poNumber",
              label: "Order",
              render: (o) => (
                <button className="link-button" disabled={action.busy} onClick={() => action.call("get_purchase_order", { poNumber: o.poNumber })}>
                  {o.poNumber}
                </button>
              ),
            },
            { key: "supplierName", label: "Supplier" },
            { key: "status", label: "Status", render: (o) => <StatusBadge status={o.status} /> },
            { key: "createdAt", label: "Submitted", format: "date" },
            { key: "total", label: "Total", format: "money" },
          ]}
          rows={view.rows}
          rowKey={(o) => o.poNumber}
          emptyText="No purchase orders match."
        />
      ) : (
        <Detail po={view.po} call={action.call} busy={action.busy} onBack={list ? () => setView(list) : undefined} />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PoCard />);
