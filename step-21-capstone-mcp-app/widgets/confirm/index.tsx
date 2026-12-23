// The confirmation card, for a confirmed tool with no screen of its own
// (remove_member). The tool's first call only asks; the sealed token comes
// to this card in the result's `_meta`, never to the model
// (src/confirmations.ts). The person types the word here, the card sends
// the confirming call, and then shows what the server said happened.
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { ConfirmPanel, pendingFrom, useServerAction, WidgetMessage } from "../shared/components";
import { tellModel, useApp, type ToolResult } from "../shared/use-app";

function ConfirmCard() {
  const { app, result } = useApp("ConfirmationCard");
  const [done, setDone] = useState<string | null>(null);

  const onResult = useCallback(
    (_tool: string, r: ToolResult) => {
      const text = r.text ?? "Done.";
      setDone(text);
      // Tell the model, so it knows what the person decided.
      tellModel(app, `The person confirmed it in the card. ${text}`);
    },
    [app],
  );
  const action = useServerAction(app, onResult);
  const { ask } = action;

  useEffect(() => {
    if (result && !result.isError) ask(pendingFrom(result));
  }, [result, ask]);

  if (!result) return <WidgetMessage kind="waiting">Loading…</WidgetMessage>;
  if (result.isError) return <WidgetMessage kind="error">{result.text ?? "Something went wrong."}</WidgetMessage>;
  if (done) return <p style={{ margin: 0 }}>{done}</p>;
  if (action.error) return <WidgetMessage kind="error">{action.error}</WidgetMessage>;
  if (action.pending) return <ConfirmPanel pending={action.pending} busy={action.busy} onConfirm={action.confirm} onCancel={action.cancel} />;
  return <p style={{ margin: 0 }}>{result.text ?? "Nothing to confirm."}</p>;
}

createRoot(document.getElementById("root")!).render(<ConfirmCard />);
