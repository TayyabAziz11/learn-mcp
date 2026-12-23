// The one piece of setup every widget repeats: create the ext-apps App,
// follow the host's theme, and keep the latest tool input and result in
// React state. Each widget then only decides how to *show* that result,
// which is what keeps the widgets small enough to compose into a dashboard.
import { useEffect, useState } from "react";
import { App } from "./ext-apps-shim";

export type AppInstance = InstanceType<typeof App>;

/** A sealed confirmation the server handed to this widget in the result's
 * `_meta` (src/confirmations.ts). The model never sees the token: only the
 * person, typing the word in the ConfirmPanel, can send it back. */
export interface ConfirmationMeta {
  tool: string;
  arguments: Record<string, unknown>;
  token: string;
}

/** Must match CONFIRMATION_META_KEY in src/confirmations.ts. */
const CONFIRMATION_META_KEY = "stockroom/confirmation";

export interface ToolResult {
  structuredContent: unknown;
  /** The text summary, used for error messages when isError is true. */
  text: string | undefined;
  isError: boolean;
  /** Set when the tool asked for confirmation instead of acting. */
  confirmation?: ConfirmationMeta;
}

export interface UseAppState {
  /** Set once connected, so callServerTool / sendMessage are safe to use. */
  app: AppInstance | null;
  /** The arguments the model called the tool with. */
  input: Record<string, unknown> | null;
  /** The latest result, from the model's call or a widget-initiated one. */
  result: ToolResult | null;
  setResult: (result: ToolResult) => void;
}

/** Reads a tools/call result into the widget's own small shape. */
export function toToolResult(response: {
  structuredContent?: unknown;
  content?: { type: string; text?: string }[];
  isError?: boolean;
  _meta?: Record<string, unknown>;
}): ToolResult {
  const meta = response._meta?.[CONFIRMATION_META_KEY] as Partial<ConfirmationMeta> | undefined;
  const confirmation =
    meta && typeof meta.tool === "string" && typeof meta.token === "string" && meta.arguments && typeof meta.arguments === "object"
      ? { tool: meta.tool, arguments: meta.arguments, token: meta.token }
      : undefined;
  return {
    structuredContent: response.structuredContent,
    text: response.content?.find((c) => c.type === "text")?.text,
    isError: response.isError === true,
    confirmation,
  };
}

/**
 * Tells the model what the person just did in a card (confirmed a delivery,
 * submitted an order), for its next turn. Quietly, through the host's model
 * context: claude.ai's eval showed that sendMessage only drops the text in
 * the person's message box, under a prompt-injection caution, after every
 * confirmation. The card itself already shows the person the outcome.
 * Best-effort: a host that refuses the update loses only this note.
 */
export function tellModel(app: AppInstance | null, text: string): void {
  app?.updateModelContext({ content: [{ type: "text", text }] }).catch((err: unknown) => {
    console.warn("could not update the model context:", err);
  });
}

export function useApp(name: string): UseAppState {
  const [app, setApp] = useState<AppInstance | null>(null);
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [result, setResult] = useState<ToolResult | null>(null);

  useEffect(() => {
    const instance = new App({ name, version: "0.2.0" }, {}, { autoResize: true });

    instance.ontoolinput = ({ arguments: args }) => setInput((args as Record<string, unknown>) ?? {});
    instance.ontoolresult = (response) => setResult(toToolResult(response));

    // The host, not the OS, decides light or dark, so follow its context
    // rather than prefers-color-scheme.
    const applyTheme = () => {
      document.documentElement.classList.toggle("dark", instance.getHostContext()?.theme === "dark");
    };
    instance.onhostcontextchanged = applyTheme;

    instance.connect().then(() => {
      applyTheme();
      setApp(instance);
    });
  }, [name]);

  return { app, input, result, setResult };
}
