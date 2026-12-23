// Widget for suggest_reorders and for the purchase-order draft
// (view_po_draft, add_to_po_draft, remove_from_po_draft, submit_po_draft,
// clear_po_draft).
//
// - After suggest_reorders it shows what to order, grouped by supplier, with
//   quantities the person can change, and "Start a draft" for one supplier
//   (a purchase order goes to one supplier).
// - With a draft it shows the draft's lines from the person's own Durable
//   Object: change a quantity, remove a line, add a note, then "Submit".
//   Submitting and clearing are confirmed: the server asks, and the
//   ConfirmPanel makes the person type the word it names before anything
//   happens, whether the widget or the model asked.
//
// Every change goes through the server's own tools, so the same checks run
// as when the model calls them; the widget holds no state the server lacks.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { ConfirmPanel, pendingFrom, StatusBadge, useServerAction, WidgetMessage } from "../shared/components";
import { formatMoney, setDisplayCurrency } from "../shared/format";
import { tellModel, useApp, type ToolResult } from "../shared/use-app";

interface SuggestionLine {
  sku: string;
  name: string;
  onHand: number;
  reorderPoint: number;
  suggestedQuantity: number;
  unitCost: number;
}

interface SuggestionGroup {
  supplierName: string | null;
  lines: SuggestionLine[];
  total: number;
}

interface DraftLine {
  sku: string;
  name: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
}

interface Draft {
  draftId: string;
  supplierName: string;
  lines: DraftLine[];
  total: number;
}

interface Submitted {
  poNumber: string;
  status: string;
  total: number;
  supplierName: string;
}

type View =
  | { kind: "suggestions"; groups: SuggestionGroup[] }
  | { kind: "draft"; draft: Draft | null }
  | { kind: "submitted"; po: Submitted }
  | { kind: "cleared" };

function viewOf(structured: unknown): View | null {
  if (!structured || typeof structured !== "object") return null;
  const s = structured as Record<string, unknown>;
  if (typeof s.currency === "string") setDisplayCurrency(s.currency);
  if (Array.isArray(s.groups)) return { kind: "suggestions", groups: s.groups as SuggestionGroup[] };
  if ("draft" in s) return { kind: "draft", draft: (s.draft as Draft | null) ?? null };
  if (typeof s.poNumber === "string") return { kind: "submitted", po: s as unknown as Submitted };
  if (s.cleared === true) return { kind: "cleared" };
  return null;
}

function clampQty(value: string): number {
  return Math.min(100000, Math.max(1, Math.round(Number(value)) || 1));
}

function SuggestionGroupCard({ group, onStart, busy }: { group: SuggestionGroup; onStart: (lines: { sku: string; quantity: number }[]) => void; busy: boolean }) {
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(group.lines.map((l) => [l.sku, l.suggestedQuantity])));
  const total = group.lines.reduce((sum, l) => sum + (qty[l.sku] ?? 0) * l.unitCost, 0);
  return (
    <div className="card stack">
      <div className="row-between">
        <strong>{group.supplierName ?? "No supplier set"}</strong>
        <span className="tabular">{formatMoney(total)}</span>
      </div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">On hand</th>
            <th className="num">Order</th>
          </tr>
        </thead>
        <tbody>
          {group.lines.map((l) => (
            <tr key={l.sku}>
              <td>
                {l.name} <span className="muted">{l.sku}</span>
              </td>
              <td className="num">
                {l.onHand} <StatusBadge status={l.onHand <= 0 ? "out" : "low"} />
              </td>
              <td className="num field">
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={qty[l.sku]}
                  aria-label={`Quantity of ${l.sku}`}
                  onChange={(e) => setQty((prev) => ({ ...prev, [l.sku]: clampQty(e.target.value) }))}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {group.supplierName ? (
        <button className="btn btn-primary" disabled={busy} onClick={() => onStart(group.lines.map((l) => ({ sku: l.sku, quantity: qty[l.sku] ?? l.suggestedQuantity })))}>
          Start a purchase-order draft
        </button>
      ) : (
        <p className="muted" style={{ margin: 0 }}>
          Set a preferred supplier for these products first (a manager can, with update_product).
        </p>
      )}
    </div>
  );
}

function DraftCard({ draft, call, busy }: { draft: Draft; call: (tool: string, args: Record<string, unknown>) => void; busy: boolean }) {
  const [qty, setQty] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState("");
  useEffect(() => setQty(Object.fromEntries(draft.lines.map((l) => [l.sku, l.quantity]))), [draft]);
  const changed = draft.lines.filter((l) => qty[l.sku] !== undefined && qty[l.sku] !== l.quantity);
  return (
    <div className="card stack">
      <div className="row-between">
        <strong>Draft for {draft.supplierName}</strong>
        <span className="tabular">{formatMoney(draft.total)}</span>
      </div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Quantity</th>
            <th className="num">Line total</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {draft.lines.map((l) => (
            <tr key={l.sku}>
              <td>
                {l.name} <span className="muted">{l.sku}</span>
              </td>
              <td className="num field">
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={qty[l.sku] ?? l.quantity}
                  aria-label={`Quantity of ${l.sku}`}
                  onChange={(e) => setQty((prev) => ({ ...prev, [l.sku]: clampQty(e.target.value) }))}
                />
              </td>
              <td className="num">{formatMoney(l.lineTotal)}</td>
              <td>
                <button className="link-button" disabled={busy} onClick={() => call("remove_from_po_draft", { sku: l.sku })}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {changed.length > 0 && (
        <button
          className="btn"
          disabled={busy}
          onClick={() => call("add_to_po_draft", { supplierName: draft.supplierName, lines: changed.map((l) => ({ sku: l.sku, quantity: qty[l.sku] })) })}
        >
          Save quantities
        </button>
      )}
      <label className="field">
        <span className="field-label">Note for the order (optional)</span>
        <input className="wide" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      <button className="btn btn-primary" disabled={busy || changed.length > 0} onClick={() => call("submit_po_draft", notes ? { notes } : {})}>
        {changed.length > 0 ? "Save quantities before submitting" : "Submit purchase order"}
      </button>
    </div>
  );
}

function ReorderForm() {
  const { app, result } = useApp("ReorderForm");
  const [view, setView] = useState<View | null>(null);

  const onResult = useCallback(
    (tool: string, r: ToolResult) => {
      const next = viewOf(r.structuredContent);
      if (next) setView(next);
      if (tool === "clear_po_draft" && next?.kind === "cleared") {
        tellModel(app, "The person confirmed it in the card: their purchase-order draft is cleared.");
      }
      if (tool === "submit_po_draft" && next?.kind === "submitted") {
        // Tell the model, so it can follow up without the person
        // describing it back.
        tellModel(
          app,
          `The person confirmed it in the card: purchase order ${next.po.poNumber} to ${next.po.supplierName} is submitted (${next.po.status.replace("_", " ")}).`,
        );
      }
    },
    [app],
  );
  const action = useServerAction(app, onResult);
  const { ask } = action;

  // The model's own call: suggestions or the draft, or a submit or clear
  // waiting for the person's word.
  useEffect(() => {
    if (!result || result.isError) return;
    setView(viewOf(result.structuredContent));
    ask(pendingFrom(result));
  }, [result, ask]);

  if (!result) return <WidgetMessage kind="waiting">Loading…</WidgetMessage>;
  if (result.isError) return <WidgetMessage kind="error">{result.text ?? "Something went wrong."}</WidgetMessage>;
  if (!view && !action.pending) return <WidgetMessage kind="empty">Nothing to show.</WidgetMessage>;

  return (
    <div className="stack">
      {action.error && <WidgetMessage kind="error">{action.error}</WidgetMessage>}
      {action.pending && <ConfirmPanel pending={action.pending} busy={action.busy} onConfirm={action.confirm} onCancel={action.cancel} />}

      {view?.kind === "cleared" && <WidgetMessage kind="empty">Your purchase-order draft is cleared.</WidgetMessage>}

      {view?.kind === "suggestions" &&
        (view.groups.length === 0 ? (
          <WidgetMessage kind="empty">Nothing needs reordering right now.</WidgetMessage>
        ) : (
          view.groups.map((g) => (
            <SuggestionGroupCard
              key={g.supplierName ?? "none"}
              group={g}
              busy={action.busy}
              onStart={(lines) => action.call("add_to_po_draft", { supplierName: g.supplierName, lines })}
            />
          ))
        ))}

      {view?.kind === "draft" &&
        (view.draft && view.draft.lines.length > 0 ? (
          <DraftCard draft={view.draft} call={action.call} busy={action.busy} />
        ) : (
          <WidgetMessage kind="empty">Your purchase-order draft is empty.</WidgetMessage>
        ))}

      {view?.kind === "submitted" && (
        <div className="card">
          Submitted <strong>{view.po.poNumber}</strong> to {view.po.supplierName} for {formatMoney(view.po.total)}:{" "}
          <StatusBadge status={view.po.status} />
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderForm />);
