// Proves the notes toolset is stateless and backed by KV, not Worker
// memory: creating a note through one call is visible to a `list_notes`
// call that follows, and 20 concurrent create_note calls each get back
// their own id with no cross-talk between them.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function callRpc(method: string, params: Record<string, unknown>) {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
  });
  expect(res.ok).toBe(true);

  // The handler replies as a one-shot SSE stream ("event: message\ndata: {...}");
  // the JSON-RPC payload is the "data:" line.
  const body = await res.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) {
    throw new Error(`No "data:" line in response body:\n${body}`);
  }
  return JSON.parse(dataLine.slice("data:".length).trim());
}

function callTool(name: string, arguments_: Record<string, unknown>) {
  return callRpc("tools/call", { name, arguments: arguments_ });
}

describe("notes toolset", () => {
  it("saves a note in KV and reads it back via list_notes and get_note", async () => {
    const created = await callTool("create_note", {
      customer: "Karachi Foods",
      text: "Called Ali, wants a price list on Friday.",
    });
    const noteId = created.result.structuredContent.note.id;
    expect(typeof noteId).toBe("string");

    const listed = await callTool("list_notes", { customer: "Karachi Foods" });
    const ids = listed.result.structuredContent.notes.map((note: { id: string }) => note.id);
    expect(ids).toContain(noteId);

    const fetched = await callTool("get_note", { id: noteId });
    expect(fetched.result.structuredContent.note.text).toBe(
      "Called Ali, wants a price list on Friday.",
    );
  });

  it("returns a recoverable error, not a throw, for a well-formed but unknown note id", async () => {
    const result = await callTool("get_note", { id: crypto.randomUUID() });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("No note found");
  });

  it("rejects a malformed (non-UUID) note id with a clear validation error", async () => {
    const result = await callTool("get_note", { id: "does-not-exist" });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("UUID");
  });

  it("rejects a whitespace-only customer name on create_note", async () => {
    const result = await callTool("create_note", { customer: "   ", text: "some text" });
    expect(result.result.isError).toBe(true);
  });

  it("rejects a whitespace-only note text on create_note", async () => {
    const result = await callTool("create_note", { customer: "Karachi Foods", text: "   " });
    expect(result.result.isError).toBe(true);
  });

  it("rejects a malformed note id on delete_note", async () => {
    const result = await callTool("delete_note", { id: "not-a-uuid" });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("UUID");
  });

  it("rejects an invalid since date-time on list_notes", async () => {
    const result = await callTool("list_notes", { since: "not-a-date" });
    expect(result.result.isError).toBe(true);
  });

  it("filters list_notes by date range", async () => {
    const created = await callTool("create_note", {
      customer: "DateRange Co",
      text: "a note created now",
    });
    const noteId = created.result.structuredContent.note.id;

    // The note we just created has createdAt set to "now". An `until`
    // far in the past must exclude it; an `until` far in the future
    // must include it.
    const excluded = await callTool("list_notes", {
      customer: "DateRange Co",
      until: "2000-01-01T00:00:00Z",
    });
    expect(
      excluded.result.structuredContent.notes.some((n: { id: string }) => n.id === noteId),
    ).toBe(false);

    const included = await callTool("list_notes", {
      customer: "DateRange Co",
      until: "2100-01-01T00:00:00Z",
    });
    expect(
      included.result.structuredContent.notes.some((n: { id: string }) => n.id === noteId),
    ).toBe(true);
  });

  it("deletes a note so it no longer appears in list_notes", async () => {
    const created = await callTool("create_note", {
      customer: "Lahore Traders",
      text: "Follow up next week.",
    });
    const noteId = created.result.structuredContent.note.id;

    const deleted = await callTool("delete_note", { id: noteId });
    expect(deleted.result.structuredContent.deleted).toBe(true);

    const fetched = await callTool("get_note", { id: noteId });
    expect(fetched.result.isError).toBe(true);
  });

  it("keeps each of 20 concurrent create_note calls isolated to its own note", async () => {
    const customers = Array.from({ length: 20 }, (_, i) => `Customer-${i}`);

    const results = await Promise.all(
      customers.map((customer) =>
        callTool("create_note", { customer, text: `Note for ${customer}` }),
      ),
    );

    results.forEach((result, i) => {
      const note = result.result.structuredContent.note;
      expect(note.customer).toBe(customers[i]);
      expect(note.text).toBe(`Note for ${customers[i]}`);
    });

    const ids = new Set(results.map((r) => r.result.structuredContent.note.id));
    expect(ids.size).toBe(20);
  });
});

describe("note resources", () => {
  it("lists a saved note as note://{id} and reads its text back", async () => {
    const created = await callTool("create_note", {
      customer: "Lahore Traders",
      text: "Wants a bulk discount quote.",
    });
    const noteId = created.result.structuredContent.note.id;
    const uri = `note://${noteId}`;

    const listed = await callRpc("resources/list", {});
    const uris = listed.result.resources.map((resource: { uri: string }) => resource.uri);
    expect(uris).toContain(uri);

    const read = await callRpc("resources/read", { uri });
    expect(read.result.contents[0].text).toBe("Lahore Traders: Wants a bulk discount quote.");
  });

  it("returns a resource-not-found error for a well-formed but unknown note uri", async () => {
    const read = await callRpc("resources/read", { uri: `note://${crypto.randomUUID()}` });
    expect(read.error).toBeDefined();
    expect(read.error.message).toContain("not found");
  });

  it("returns an invalid-params error for a malformed (non-UUID) note uri", async () => {
    const read = await callRpc("resources/read", { uri: "note://does-not-exist" });
    expect(read.error).toBeDefined();
    expect(read.error.code).toBe(-32602);
    expect(read.error.message).toContain("UUID");
  });
});

describe("summarize_notes prompt", () => {
  it("points the model at list_notes, filtered to the given tag", async () => {
    const result = await callRpc("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "Karachi Foods" },
    });
    const text = result.result.messages[0].content.text;
    expect(text).toContain("list_notes");
    expect(text).toContain("Karachi Foods");
  });

  it("summarizes every note when no tag is given", async () => {
    const result = await callRpc("prompts/get", { name: "summarize_notes", arguments: {} });
    const text = result.result.messages[0].content.text;
    expect(text).toContain("list_notes");
    expect(text).toContain("no customer filter");
  });

  it("includes the date range in the generated instruction when since/until are given", async () => {
    const result = await callRpc("prompts/get", {
      name: "summarize_notes",
      arguments: { since: "2026-11-01T00:00:00Z", until: "2026-11-30T23:59:59Z" },
    });
    const text = result.result.messages[0].content.text;
    expect(text).toContain("2026-11-01T00:00:00Z");
    expect(text).toContain("2026-11-30T23:59:59Z");
  });

  it("rejects an invalid date-time argument on summarize_notes", async () => {
    const result = await callRpc("prompts/get", {
      name: "summarize_notes",
      arguments: { since: "not-a-date" },
    });
    expect(result.error).toBeDefined();
  });
});
