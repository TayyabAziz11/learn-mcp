// Proves the server is stateless: 20 concurrent `greet` calls, each with a
// different name, must each get back a response for *its own* name. If the
// McpServer were built once at module level instead of fresh per request
// (inside the factory passed to createMcpHandler), concurrent requests could
// read or overwrite each other's in-flight state and this test would flake
// or fail outright.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function callGreet(name: string) {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: { name: "greet", arguments: { name } },
    }),
  });
  expect(res.ok).toBe(true);

  // The handler replies as a one-shot SSE stream ("event: message\ndata: {...}");
  // the JSON-RPC payload is the "data:" line.
  const body = await res.text();
  const dataLine = body
    .split("\n")
    .find((line) => line.startsWith("data:"));
  if (!dataLine) {
    throw new Error(`No "data:" line in response body:\n${body}`);
  }
  return JSON.parse(dataLine.slice("data:".length).trim());
}

describe("greet", () => {
  it("keeps each of 20 concurrent calls isolated to its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Student-${i}`);

    const results = await Promise.all(names.map((name) => callGreet(name)));

    results.forEach((result, i) => {
      const expectedName = names[i];
      expect(result.id).toBe(expectedName);
      expect(result.result.content[0].text).toBe(
        `Hello, ${expectedName}! Welcome to Stockroom's MCP server.`,
      );
    });
  });
});
