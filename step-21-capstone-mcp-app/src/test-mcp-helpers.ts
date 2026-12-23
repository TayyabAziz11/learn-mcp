// Shared by the test files: calls this Worker's /mcp endpoint the way a real
// client does, with a real access token from test-auth-helpers.ts. Steps 7
// to 20 copied these two functions into every test file; they live here once.
import { env, SELF } from "cloudflare:test";

/** POSTs one JSON-RPC request to /mcp and returns the raw Response, for
 * tests that check the HTTP status or headers themselves. */
export function postRpc(token: string, method: string, params: Record<string, unknown>): Promise<Response> {
  return SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      // SELF.fetch sets no Host header, but the MCP SDK's DNS-rebinding
      // protection requires one.
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
  });
}

/** Reads a JSON-RPC payload: the membership re-check answers 403 with plain
 * JSON, and the MCP handler with a one-shot SSE stream whose "data:" line
 * holds it. */
export async function parseRpcBody(res: Response): Promise<any> {
  const text = await res.text();
  if (res.status === 403 || res.headers.get("Content-Type")?.includes("application/json")) {
    return JSON.parse(text);
  }
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`No "data:" line in response body (HTTP ${res.status}):\n${text}`);
  return JSON.parse(dataLine.slice("data:".length).trim());
}

export async function callRpc(token: string, method: string, params: Record<string, unknown>) {
  const res = await postRpc(token, method, params);
  return { res, body: await parseRpcBody(res) };
}

/** Calls one tool and returns the JSON-RPC payload ({ result } or { error }). */
export async function callTool(token: string, name: string, arguments_: Record<string, unknown> = {}) {
  return (await callRpc(token, "tools/call", { name, arguments: arguments_ })).body;
}

/** The text of a tool result's first content block. */
export function resultText(payload: any): string {
  return payload?.result?.content?.[0]?.text ?? payload?.error?.message ?? "";
}
