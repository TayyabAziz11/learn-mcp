// Calls a server tool from a widget and handles the sealed confirmation in
// place. When a tool answers "confirmationRequired", nothing has happened
// yet: the panel shows the server's own message and asks the person to type
// the word the server named. The sealed token arrives only in the result's
// `_meta`, which the model never sees (src/confirmations.ts), so only the
// person's typing here can send the confirming call: never the widget on
// its own, and never the model.
import { useCallback, useState } from "react";
import { toToolResult, type AppInstance, type ToolResult } from "../use-app";

export interface PendingConfirmation {
  tool: string;
  args: Record<string, unknown>;
  message: string;
  requiredWord: string;
  confirmationToken: string;
}

interface ConfirmationFields {
  confirmationRequired?: boolean;
  message?: string;
  requiredWord?: string;
}

/** The confirmation a result asks for, if any: the word and message from
 * structuredContent, the tool, arguments and token from `_meta`. */
export function pendingFrom(result: ToolResult | null): PendingConfirmation | null {
  if (!result || result.isError || !result.confirmation) return null;
  const sc = result.structuredContent as ConfirmationFields | undefined;
  if (!sc?.confirmationRequired || !sc.requiredWord) return null;
  return {
    tool: result.confirmation.tool,
    args: result.confirmation.arguments,
    message: sc.message ?? "Please confirm.",
    requiredWord: sc.requiredWord,
    confirmationToken: result.confirmation.token,
  };
}

export function useServerAction(app: AppInstance | null, onResult: (tool: string, result: ToolResult) => void) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const [error, setError] = useState<string | null>(null);

  const call = useCallback(
    async (tool: string, args: Record<string, unknown>) => {
      if (!app) return;
      setBusy(true);
      setError(null);
      try {
        const result = toToolResult(await app.callServerTool({ name: tool, arguments: args }));
        const asked = pendingFrom(result);
        if (asked) {
          setPending(asked);
          return;
        }
        setPending(null);
        if (result.isError) setError(result.text ?? "That didn't work.");
        else onResult(tool, result);
      } catch {
        setError("The server could not be reached. Try again.");
      } finally {
        setBusy(false);
      }
    },
    [app, onResult],
  );

  const confirm = useCallback(
    (typed: string) => {
      if (!pending) return;
      void call(pending.tool, { ...pending.args, confirm: typed, confirmationToken: pending.confirmationToken });
    },
    [pending, call],
  );

  // `ask` shows the panel for a confirmation the model's own call asked for
  // (the widget's first result), so the person can confirm right there.
  return { call, busy, pending, confirm, ask: setPending, cancel: () => setPending(null), error };
}

export function ConfirmPanel({
  pending,
  busy,
  onConfirm,
  onCancel,
}: {
  pending: PendingConfirmation;
  busy: boolean;
  onConfirm: (typed: string) => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  return (
    <div className="card confirm">
      <p style={{ margin: 0 }}>{pending.message}</p>
      <label className="field">
        <span className="field-label">
          Type <strong>{pending.requiredWord}</strong> to confirm
        </span>
        <input className="wide" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Confirmation word" />
      </label>
      <div className="row-between">
        <button className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={() => onConfirm(typed)} disabled={busy || typed !== pending.requiredWord}>
          {busy ? "Working…" : "Confirm"}
        </button>
      </div>
    </div>
  );
}
