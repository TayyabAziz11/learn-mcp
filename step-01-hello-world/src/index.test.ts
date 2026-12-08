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

  it("rejects an empty name", async () => {
    const result = await callGreet("");
    expect(result.result.isError).toBe(true);
  });

  it("rejects a whitespace-only name", async () => {
    const result = await callGreet("   ");
    expect(result.result.isError).toBe(true);
  });

  it("rejects a name over 100 characters", async () => {
    const result = await callGreet("x".repeat(101));
    expect(result.result.isError).toBe(true);
  });

  it("accepts a name exactly at the 100-character limit", async () => {
    const name = "x".repeat(100);
    const result = await callGreet(name);
    expect(result.result.isError).toBeFalsy();
    expect(result.result.content[0].text).toBe(
      `Hello, ${name}! Welcome to Stockroom's MCP server.`,
    );
  });

  it("trims surrounding whitespace from a valid name", async () => {
    const result = await callGreet("  Ayesha  ");
    expect(result.result.isError).toBeFalsy();
    expect(result.result.content[0].text).toBe(
      `Hello, Ayesha! Welcome to Stockroom's MCP server.`,
    );
  });

  it("rejects a tools/call with no arguments object at all", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "missing-args",
        method: "tools/call",
        params: { name: "greet" },
      }),
    });
    expect(res.ok).toBe(true);
    const body = await res.text();
    const dataLine = body.split("\n").find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No "data:" line in response body:\n${body}`);
    const result = JSON.parse(dataLine.slice("data:".length).trim());
    expect(result.result.isError).toBe(true);
  });
});

describe("get_time", () => {
  async function callGetTime(timezone?: string) {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "get-time",
        method: "tools/call",
        params: {
          name: "get_time",
          arguments: timezone === undefined ? {} : { timezone },
        },
      }),
    });
    expect(res.ok).toBe(true);
    const body = await res.text();
    const dataLine = body.split("\n").find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No "data:" line in response body:\n${body}`);
    return JSON.parse(dataLine.slice("data:".length).trim());
  }

  it("defaults to UTC when no timezone is given", async () => {
    const result = await callGetTime();
    expect(result.result.isError).toBeFalsy();
    expect(result.result.content[0].text).toContain("in UTC is");
  });

  it("returns a clear, recoverable error for an invalid IANA timezone", async () => {
    const result = await callGetTime("Not/A_Real_Zone");
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("not a recognized IANA timezone");
  });

  it("rejects a whitespace-only timezone", async () => {
    const result = await callGetTime("   ");
    expect(result.result.isError).toBe(true);
  });

  it("formats a valid IANA timezone correctly", async () => {
    const result = await callGetTime("Asia/Karachi");
    expect(result.result.isError).toBeFalsy();
    expect(result.result.content[0].text).toContain("in Asia/Karachi is");
  });
});
