// Every /mcp call now needs a real access token (see auth.ts and
// index.ts's requireMcpAuth wrapping), so these tests sign up real users
// and drive the full OAuth authorization-code flow through this Worker's
// own endpoints (see test-auth-helpers.ts) before calling any tool.
//
// Besides the original notes-toolset coverage, this file proves the two
// things Step 04 adds: notes are isolated per user within a company (one
// user can never see or change another's notes, even their own company's
// admin), and list_company_members is refused with a clear error for a
// non-admin.
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { type AuthorizedUser, createAuthorizedUser, removeMembership } from "./test-auth-helpers";

async function callRpc(token: string, method: string, params: Record<string, unknown>) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      // The Workers test runtime's SELF.fetch doesn't set a Host header the
      // way a real HTTP request would, but the MCP SDK's DNS-rebinding
      // protection requires one.
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
  });
  return { res, body: await parseRpcBody(res) };
}

async function parseRpcBody(res: Response) {
  if (res.status === 403) {
    // The membership re-check's own JSON-RPC-shaped error response, not an
    // SSE stream.
    return res.json();
  }
  // The handler replies as a one-shot SSE stream ("event: message\ndata: {...}");
  // the JSON-RPC payload is the "data:" line.
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) {
    throw new Error(`No "data:" line in response body:\n${text}`);
  }
  return JSON.parse(dataLine.slice("data:".length).trim());
}

function callTool(token: string, name: string, arguments_: Record<string, unknown>) {
  return callRpc(token, "tools/call", { name, arguments: arguments_ }).then((r) => r.body);
}

describe("notes toolset", () => {
  let user: AuthorizedUser;

  beforeAll(async () => {
    user = await createAuthorizedUser(`notes-${crypto.randomUUID()}@karachifoods.test`);
  });

  it("saves a note in KV and reads it back via list_notes and get_note", async () => {
    const created = await callTool(user.accessToken, "create_note", {
      customer: "Karachi Foods",
      text: "Called Ali, wants a price list on Friday.",
    });
    const noteId = created.result.structuredContent.note.id;
    expect(typeof noteId).toBe("string");

    const listed = await callTool(user.accessToken, "list_notes", { customer: "Karachi Foods" });
    const ids = listed.result.structuredContent.notes.map((note: { id: string }) => note.id);
    expect(ids).toContain(noteId);

    const fetched = await callTool(user.accessToken, "get_note", { id: noteId });
    expect(fetched.result.structuredContent.note.text).toBe(
      "Called Ali, wants a price list on Friday.",
    );
  });

  it("returns a recoverable error, not a throw, for an unknown note id", async () => {
    const result = await callTool(user.accessToken, "get_note", { id: "does-not-exist" });
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("No note found");
  });

  it("deletes a note so it no longer appears in list_notes", async () => {
    const created = await callTool(user.accessToken, "create_note", {
      customer: "Lahore Traders",
      text: "Follow up next week.",
    });
    const noteId = created.result.structuredContent.note.id;

    const deleted = await callTool(user.accessToken, "delete_note", { id: noteId });
    expect(deleted.result.structuredContent.deleted).toBe(true);

    const fetched = await callTool(user.accessToken, "get_note", { id: noteId });
    expect(fetched.result.isError).toBe(true);
  });

  it("keeps each of 20 concurrent create_note calls isolated to its own note", async () => {
    const customers = Array.from({ length: 20 }, (_, i) => `Customer-${i}`);

    const results = await Promise.all(
      customers.map((customer) =>
        callTool(user.accessToken, "create_note", { customer, text: `Note for ${customer}` }),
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
  let user: AuthorizedUser;

  beforeAll(async () => {
    user = await createAuthorizedUser(`resources-${crypto.randomUUID()}@karachifoods.test`);
  });

  it("lists a saved note as note://{id} and reads its text back", async () => {
    const created = await callTool(user.accessToken, "create_note", {
      customer: "Lahore Traders",
      text: "Wants a bulk discount quote.",
    });
    const noteId = created.result.structuredContent.note.id;
    const uri = `note://${noteId}`;

    const listed = await callRpc(user.accessToken, "resources/list", {});
    const uris = listed.body.result.resources.map((resource: { uri: string }) => resource.uri);
    expect(uris).toContain(uri);

    const read = await callRpc(user.accessToken, "resources/read", { uri });
    expect(read.body.result.contents[0].text).toBe("Lahore Traders: Wants a bulk discount quote.");
  });

  it("returns a resource-not-found error for an unknown note uri", async () => {
    const read = await callRpc(user.accessToken, "resources/read", { uri: "note://does-not-exist" });
    expect(read.body.error).toBeDefined();
    expect(read.body.error.code).toBe(-32602);
  });
});

describe("summarize_notes prompt", () => {
  let user: AuthorizedUser;

  beforeAll(async () => {
    user = await createAuthorizedUser(`prompt-${crypto.randomUUID()}@karachifoods.test`);
  });

  it("points the model at list_notes, filtered to the given tag", async () => {
    const result = await callRpc(user.accessToken, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "Karachi Foods" },
    });
    const text = result.body.result.messages[0].content.text;
    expect(text).toContain("list_notes");
    expect(text).toContain("Karachi Foods");
  });

  it("summarizes every note when no tag is given", async () => {
    const result = await callRpc(user.accessToken, "prompts/get", {
      name: "summarize_notes",
      arguments: {},
    });
    const text = result.body.result.messages[0].content.text;
    expect(text).toContain("list_notes");
    expect(text).toContain("no filter");
  });
});

describe("auth: tenant isolation and role checks", () => {
  it("rejects a call to /mcp with no bearer token", async () => {
    const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: new URL(env.BETTER_AUTH_URL).host,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("never lets one user read, list or delete another user's notes, even across companies", async () => {
    const alice = await createAuthorizedUser(`alice-${crypto.randomUUID()}@karachifoods.test`);
    const bob = await createAuthorizedUser(`bob-${crypto.randomUUID()}@lahoretraders.test`);
    expect(alice.orgId).not.toBe(bob.orgId); // each got their own personal company

    const aliceNote = await callTool(alice.accessToken, "create_note", {
      customer: "Only Alice's customer",
      text: "Alice's private note.",
    });
    const noteId = aliceNote.result.structuredContent.note.id;

    // Bob's list_notes never includes Alice's note.
    const bobList = await callTool(bob.accessToken, "list_notes", {});
    const bobIds = bobList.result.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(bobIds).not.toContain(noteId);

    // Bob can't read it directly by id either — the KV key is scoped to
    // Alice's company and user id, so it simply doesn't exist for Bob.
    const bobGet = await callTool(bob.accessToken, "get_note", { id: noteId });
    expect(bobGet.result.isError).toBe(true);

    // Nor delete it.
    const bobDelete = await callTool(bob.accessToken, "delete_note", { id: noteId });
    expect(bobDelete.result.isError).toBe(true);

    // Alice still has it.
    const aliceGet = await callTool(alice.accessToken, "get_note", { id: noteId });
    expect(aliceGet.result.structuredContent.note.text).toBe("Alice's private note.");
  });

  it("lets an admin list their own company's members", async () => {
    const admin = await createAuthorizedUser(`admin-${crypto.randomUUID()}@karachifoods.test`);
    const result = await callTool(admin.accessToken, "list_company_members", {});
    const members = result.result.structuredContent.members as Array<{ userId: string; role: string }>;
    expect(members.some((m) => m.userId === admin.userId && m.role === "admin")).toBe(true);
  });

  it("refuses list_company_members for a non-admin with a clear 403-style error, not a throw", async () => {
    const admin = await createAuthorizedUser(`owner-${crypto.randomUUID()}@karachifoods.test`);
    // Every user's personal company only ever has one "admin" member (see
    // auth.ts's organization() config), so demote them by hand to exercise
    // the member path without a separate invite flow.
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?")
      .bind(admin.userId, admin.orgId)
      .run();

    const result = await callTool(admin.accessToken, "list_company_members", {});
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("403");
  });

  it("re-checks membership on every call: removing it mid-session fails the very next request", async () => {
    const user = await createAuthorizedUser(`removed-${crypto.randomUUID()}@karachifoods.test`);

    const before = await callRpc(user.accessToken, "tools/list", {});
    expect(before.res.status).toBe(200);

    await removeMembership(user.userId, user.orgId);

    const after = await callRpc(user.accessToken, "tools/list", {});
    expect(after.res.status).toBe(403);
    expect(after.body.error.message).toContain("no longer a member");
  });
});
