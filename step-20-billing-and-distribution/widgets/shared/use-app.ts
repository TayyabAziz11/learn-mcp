// The one piece of setup every widget repeats: create the ext-apps App,
// follow the host's theme, and keep the latest tool input and result in
// React state. Each widget then only decides how to *show* that result,
// which is what keeps the widgets small enough to compose into a dashboard.
import { useEffect, useState } from "react";
import { App } from "./ext-apps-shim";

export type AppInstance = InstanceType<typeof App>;

export interface ToolResult {
  structuredContent: unknown;
  /** The text summary, used for error messages when isError is true. */
  text: string | undefined;
  isError: boolean;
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
}): ToolResult {
  return {
    structuredContent: response.structuredContent,
    text: response.content?.find((c) => c.type === "text")?.text,
    isError: response.isError === true,
  };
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
