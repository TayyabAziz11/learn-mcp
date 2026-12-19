// The one place widgets show "waiting", "empty" and error states, so every
// widget says them the same way.
export function WidgetMessage({ kind, children }: { kind: "waiting" | "empty" | "error"; children: string }) {
  return <p className={kind === "error" ? "error-text" : "muted"}>{children}</p>;
}
