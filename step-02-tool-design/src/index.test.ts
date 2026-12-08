// Proves the notes toolset is stateless and backed by KV, not Worker
// memory: creating a note through one call is visible to a `list_notes`
// call that follows, and 20 concurrent create_note calls each get back
// their own id with no cross-talk between them.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function callTool(name: string, arguments_: Record<string, unknown>) {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: { name, arguments: arguments_ },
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

  it("rejects an empty customer name on create_note", async () => {
    const result = await callTool("create_note", { customer: "", text: "some text" });
    expect(result.result.isError).toBe(true);
  });

  it("rejects a whitespace-only customer name on create_note", async () => {
    const result = await callTool("create_note", { customer: "   ", text: "some text" });
    expect(result.result.isError).toBe(true);
  });

  it("rejects a whitespace-only note text on create_note", async () => {
    const result = await callTool("create_note", { customer: "Karachi Foods", text: "   " });
    expect(result.result.isError).toBe(true);
  });

  it("trims surrounding whitespace from customer and text on create_note", async () => {
    const created = await callTool("create_note", {
      customer: "  Trimmed Co  ",
      text: "  trimmed note  ",
    });
    expect(created.result.structuredContent.note.customer).toBe("Trimmed Co");
    expect(created.result.structuredContent.note.text).toBe("trimmed note");
  });

  it("rejects a malformed note id on delete_note", async () => {
    const result = await callTool("delete_note", { id: "not-a-uuid" });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("UUID");
  });

  it("paginates list_notes with a cursor when more notes exist than the limit", async () => {
    const prefix = `Cursor-${crypto.randomUUID()}-`;
    for (let i = 0; i < 3; i++) {
      await callTool("create_note", { customer: `${prefix}${i}`, text: `note ${i}` });
    }

    const firstPage = await callTool("list_notes", { limit: 1 });
    expect(firstPage.result.structuredContent.notes.length).toBeLessThanOrEqual(1);
    // With at least 4 notes now in the namespace (3 just created, plus
    // earlier tests' notes) and a limit of 1, KV must report there's more.
    expect(typeof firstPage.result.structuredContent.cursor).toBe("string");

    const secondPage = await callTool("list_notes", {
      limit: 1,
      cursor: firstPage.result.structuredContent.cursor,
    });
    expect(secondPage.result.structuredContent.notes.length).toBeLessThanOrEqual(1);
  });

  it("rejects a list_notes limit above the maximum", async () => {
    const result = await callTool("list_notes", { limit: 101 });
    expect(result.result.isError).toBe(true);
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
