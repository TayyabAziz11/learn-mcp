// The two extras (NOTES.md, "Extras"): the purchase-order draft in each
// person's Durable Object, and the approval Workflow that carries a
// submitted order to "sent". Through /mcp against the real Neon staging
// branch, with the Workflow running in the test runtime.
import { env, introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser, createAuthorizedUserInOrg, removeMembership, type AuthorizedUser } from "./test-auth-helpers";
import { callTool, resultText } from "./test-mcp-helpers";
import { withTenantConnection } from "./db";
import { createPurchaseOrder, transition } from "./purchase-orders";
import { PO_CHANGED_EVENT } from "./po-workflow";

/** A manager's company with one supplier and two products, made through the
 * tools. `threshold` is the approval threshold (default 500, USD). */
async function company(label: string, threshold?: number): Promise<AuthorizedUser & { supplier: string; skus: [string, string] }> {
  const manager = await createAuthorizedUser(`po-${label}-${crypto.randomUUID()}@karachifoods.test`);
  const supplier = `Supplier ${label}`;
  const skus: [string, string] = [`A-${label}`.toUpperCase().slice(0, 40), `B-${label}`.toUpperCase().slice(0, 40)];
  await callTool(manager.accessToken, "add_supplier", { name: supplier });
  for (const sku of skus) {
    const added = await callTool(manager.accessToken, "add_product", { sku, name: `Product ${sku}`, unitCost: 10, reorderPoint: 5, reorderQuantity: 20, supplierName: supplier });
    expect(added.result.isError, resultText(added)).toBeFalsy();
  }
  if (threshold !== undefined) {
    const set = await callTool(manager.accessToken, "update_company_settings", { approvalThreshold: threshold });
    expect(set.result.isError, resultText(set)).toBeFalsy();
  }
  return { ...manager, supplier, skus };
}

/** Calls a confirmed tool twice: once to be asked, once with the word. */
async function confirmed(token: string, tool: string, args: Record<string, unknown> = {}) {
  const asked = await callTool(token, tool, args);
  expect(asked.result.structuredContent?.confirmationRequired, resultText(asked)).toBe(true);
  // The word from what the model sees, the token from _meta, as the
  // confirmation card in the widget does it.
  const { requiredWord } = asked.result.structuredContent;
  const confirmationToken = asked.result._meta["stockroom/confirmation"].token;
  return callTool(token, tool, { ...args, confirm: requiredWord, confirmationToken });
}

/** Reads an order until `done` says it has arrived; the Workflow runs on
 * its own, so the test waits for it rather than assuming its timing. */
async function waitForPo(token: string, poNumber: string, done: (po: { status: string; remindersSent: number; decisionNote: string | null }) => boolean) {
  // Up to a minute: a Workflow step against Neon takes seconds in the test runtime.
  for (let i = 0; i < 120; i++) {
    const res = await callTool(token, "get_purchase_order", { poNumber });
    const po = res.result.structuredContent;
    if (po && done(po)) return po;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${poNumber} never reached the expected state`);
}

describe("extra 1: the purchase-order draft (Durable Object)", () => {
  it("starts a draft for one supplier, changes and removes lines, and prices it from Neon", async () => {
    const c = await company("draft");
    const noSupplier = await callTool(c.accessToken, "add_to_po_draft", { lines: [{ sku: c.skus[0], quantity: 3 }] });
    expect(resultText(noSupplier)).toContain("Give supplierName");

    const started = await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0].toLowerCase(), quantity: 3 }] });
    expect(started.result.structuredContent.draft).toMatchObject({ supplierName: c.supplier, total: 30, lines: [{ sku: c.skus[0], quantity: 3 }] });

    // The quantity given replaces the one on the draft; a new SKU is added.
    const more = await callTool(c.accessToken, "add_to_po_draft", { lines: [{ sku: c.skus[0], quantity: 5 }, { sku: c.skus[1], quantity: 1 }] });
    expect(more.result.structuredContent.draft.total).toBe(60);

    const removed = await callTool(c.accessToken, "remove_from_po_draft", { sku: c.skus[1] });
    expect(removed.result.structuredContent.draft.lines).toHaveLength(1);

    // A cost change shows on the draft at once: it holds SKUs, not prices.
    await callTool(c.accessToken, "update_product", { sku: c.skus[0], unitCost: 20 });
    const viewed = await callTool(c.accessToken, "view_po_draft");
    expect(viewed.result.structuredContent.draft.total).toBe(100);
  });

  it("refuses a second supplier on the same draft, and unknown products", async () => {
    const c = await company("onesupplier");
    await callTool(c.accessToken, "add_supplier", { name: "Other Supplier" });
    await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 1 }] });
    const other = await callTool(c.accessToken, "add_to_po_draft", { supplierName: "Other Supplier", lines: [{ sku: c.skus[1], quantity: 1 }] });
    expect(resultText(other)).toContain(`Your draft is for ${c.supplier}`);
    const unknown = await callTool(c.accessToken, "add_to_po_draft", { lines: [{ sku: "NOPE-9", quantity: 1 }] });
    expect(resultText(unknown)).toContain("No product with SKU");
  });

  it("is each person's own: a colleague and another company see an empty draft", async () => {
    const c = await company("perperson");
    const colleague = await createAuthorizedUserInOrg(`po-colleague-${crypto.randomUUID()}@karachifoods.test`, { orgId: c.orgId, role: "member" });
    const outsider = await company("perperson-other");
    await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 2 }] });
    expect((await callTool(colleague.accessToken, "view_po_draft")).result.structuredContent.draft).toBeNull();
    expect((await callTool(outsider.accessToken, "view_po_draft")).result.structuredContent.draft).toBeNull();
  });

  it("clear_po_draft asks first, refuses the wrong word or someone else's token, and clears on CLEAR", async () => {
    const c = await company("clear");
    const colleague = await createAuthorizedUserInOrg(`po-clear-colleague-${crypto.randomUUID()}@karachifoods.test`, { orgId: c.orgId, role: "member" });
    await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 2 }] });

    const asked = await callTool(c.accessToken, "clear_po_draft");
    expect(asked.result.structuredContent).toMatchObject({ cleared: false, confirmationRequired: true, requiredWord: "CLEAR" });
    const token = asked.result._meta["stockroom/confirmation"].token;

    const wrongWord = await callTool(c.accessToken, "clear_po_draft", { confirm: "clear", confirmationToken: token });
    expect(wrongWord.result.isError).toBe(true);
    // A token is bound to the person it was issued to.
    const stolen = await callTool(colleague.accessToken, "clear_po_draft", { confirm: "CLEAR", confirmationToken: token });
    expect(stolen.result.isError === true || stolen.result.structuredContent?.cleared === false).toBe(true);
    expect((await callTool(c.accessToken, "view_po_draft")).result.structuredContent.draft).not.toBeNull();

    const cleared = await callTool(c.accessToken, "clear_po_draft", { confirm: "CLEAR", confirmationToken: token });
    expect(cleared.result.structuredContent.cleared).toBe(true);
    expect((await callTool(c.accessToken, "view_po_draft")).result.structuredContent.draft).toBeNull();
  });

  it("the same draft submitted twice makes one order", async () => {
    const c = await company("twice");
    const draftId = crypto.randomUUID();
    const [first, second] = await withTenantConnection(env.HYPERDRIVE.connectionString, c.orgId, async (client) => [
      await createPurchaseOrder(client, c.orgId, c.userId, { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 1 }], draftId }),
      await createPurchaseOrder(client, c.orgId, c.userId, { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 1 }], draftId }),
    ]);
    expect(first.isNew).toBe(true);
    expect(second).toMatchObject({ isNew: false, poId: first.poId });
  });
});

describe("extra 2: the approval Workflow", () => {
  it("under the threshold: submit asks first, then the order is approved and sent automatically, and the draft is cleared", async () => {
    const c = await company("auto"); // threshold 500; this order is 50
    await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 5 }] });
    const asked = await callTool(c.accessToken, "submit_po_draft");
    expect(asked.result.structuredContent.message).toContain("approved and marked sent automatically");

    const submitted = await confirmed(c.accessToken, "submit_po_draft");
    expect(submitted.result.structuredContent).toMatchObject({ done: true, poNumber: "PO-000001", status: "pending_approval" });
    expect((await callTool(c.accessToken, "view_po_draft")).result.structuredContent.draft).toBeNull();

    const po = await waitForPo(c.accessToken, "PO-000001", (p) => p.status === "sent");
    expect(po.decisionNote).toContain("Approved automatically");

    // Delivery: anyone confirms it, and the stock arrives once.
    const staff = await createAuthorizedUserInOrg(`po-auto-staff-${crypto.randomUUID()}@karachifoods.test`, { orgId: c.orgId, role: "member" });
    const delivered = await confirmed(staff.accessToken, "confirm_delivery", { poNumber: "PO-000001" });
    expect(delivered.result.structuredContent.status).toBe("received");
    expect((await callTool(c.accessToken, "get_product", { sku: c.skus[0] })).result.structuredContent.onHand).toBe(5);
  }, 120000);

  it("over the threshold: it waits for a manager; staff can't approve; the manager's approval sends it", async () => {
    const c = await company("manual", 10); // this order is 50
    const staff = await createAuthorizedUserInOrg(`po-manual-staff-${crypto.randomUUID()}@karachifoods.test`, { orgId: c.orgId, role: "member" });
    await callTool(staff.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 5 }] });
    const submitted = await confirmed(staff.accessToken, "submit_po_draft", { notes: "for the weekend" });
    expect(submitted.result.isError, resultText(submitted)).toBeFalsy();

    // Give the run time to reach its wait, then check it's still waiting.
    await new Promise((r) => setTimeout(r, 1500));
    expect((await callTool(c.accessToken, "get_purchase_order", { poNumber: "PO-000001" })).result.structuredContent.status).toBe("pending_approval");

    const byStaff = await callTool(staff.accessToken, "approve_purchase_order", { poNumber: "PO-000001" });
    expect(resultText(byStaff)).toContain("only a manager");

    const approved = await confirmed(c.accessToken, "approve_purchase_order", { poNumber: "PO-000001" });
    expect(approved.result.structuredContent.status).toBe("approved");
    await waitForPo(c.accessToken, "PO-000001", (p) => p.status === "sent");
  }, 120000);

  it("a rejection ends the run with the reason saved, and a decided order can't be approved after", async () => {
    const c = await company("reject", 10);
    await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 5 }] });
    await confirmed(c.accessToken, "submit_po_draft");
    const rejected = await confirmed(c.accessToken, "reject_purchase_order", { poNumber: "PO-000001", reason: "Too expensive this month" });
    expect(rejected.result.structuredContent).toMatchObject({ status: "rejected", decisionNote: "Too expensive this month" });
    // Refused at once: no card asks for a confirmation that can't work.
    const late = await callTool(c.accessToken, "approve_purchase_order", { poNumber: "PO-000001" });
    expect(late.result.isError).toBe(true);
    expect(resultText(late)).toContain("is rejected");
  }, 120000);

  it("reminds when nobody decides within the reminder interval", async () => {
    const c = await company("remind", 10);
    await using workflows = await introspectWorkflow(env.PO_WORKFLOW);
    await workflows.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.forceEventTimeout({ name: "wait-decision-0" });
    });
    await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 5 }] });
    await confirmed(c.accessToken, "submit_po_draft");
    const po = await waitForPo(c.accessToken, "PO-000001", (p) => p.remindersSent >= 1);
    expect(po.status).toBe("pending_approval");
  }, 120000);
});

describe("authority at run time: the Workflow re-checks people before it acts", () => {
  /** An order over the threshold, submitted through the tools by `submitter`. */
  async function waitingOrder(c: Awaited<ReturnType<typeof company>>, submitter: AuthorizedUser) {
    await callTool(submitter.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 5 }] });
    const submitted = await confirmed(submitter.accessToken, "submit_po_draft");
    expect(submitted.result.isError, resultText(submitted)).toBeFalsy();
    return submitted.result.structuredContent.poNumber as string;
  }

  /** Approves in Neon directly (no wake-up event), so the test can change
   * someone's membership before the run's send step looks. */
  async function approveQuietly(orgId: string, approverId: string) {
    await withTenantConnection(env.HYPERDRIVE.connectionString, orgId, (client) => transition(client, orgId, 1, "approve", approverId));
    const { rows } = await withTenantConnection(env.HYPERDRIVE.connectionString, orgId, (client) =>
      client.query<{ po_id: string }>("SELECT po_id FROM purchase_orders WHERE org_id = $1 AND po_number = 1", [orgId]),
    );
    return rows[0]!.po_id;
  }

  it("cancels instead of sending when the approving manager was demoted before the send", async () => {
    const c = await company("demoted", 10);
    const approver = await createAuthorizedUserInOrg(`po-approver-${crypto.randomUUID()}@karachifoods.test`, { orgId: c.orgId, role: "admin" });
    const poNumber = await waitingOrder(c, c);
    const poId = await approveQuietly(c.orgId, approver.userId);
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(approver.userId, c.orgId).run();

    await using instance = await introspectWorkflowInstance(env.PO_WORKFLOW, poId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: PO_CHANGED_EVENT, payload: {} });
    });
    const po = await waitForPo(c.accessToken, poNumber, (p) => p.status === "cancelled" || p.status === "sent");
    expect(po.status).toBe("cancelled");
    expect(po.decisionNote).toContain("no longer a manager");
  }, 120000);

  it("cancels instead of sending when the person who submitted it was removed from the company", async () => {
    const c = await company("removed", 10);
    const staff = await createAuthorizedUserInOrg(`po-removed-staff-${crypto.randomUUID()}@karachifoods.test`, { orgId: c.orgId, role: "member" });
    const poNumber = await waitingOrder(c, staff);
    const poId = await approveQuietly(c.orgId, c.userId);
    await removeMembership(staff.userId, c.orgId);

    await using instance = await introspectWorkflowInstance(env.PO_WORKFLOW, poId);
    await instance.modify(async (m) => {
      await m.mockEvent({ type: PO_CHANGED_EVENT, payload: {} });
    });
    const po = await waitForPo(c.accessToken, poNumber, (p) => p.status === "cancelled" || p.status === "sent");
    expect(po.status).toBe("cancelled");
    expect(po.decisionNote).toContain("no longer a member");
  }, 120000);
});

describe("fixes from the ChatGPT eval (evals/results.md)", () => {
  /** An order made straight in Neon, as the seed makes them: no Workflow run. */
  async function orderWithoutRun(c: Awaited<ReturnType<typeof company>>) {
    await withTenantConnection(env.HYPERDRIVE.connectionString, c.orgId, (client) =>
      createPurchaseOrder(client, c.orgId, c.userId, { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 5 }] }),
    );
  }

  it("an order with no Workflow run is still sent once a manager approves it", async () => {
    const c = await company("norun", 10);
    await orderWithoutRun(c);
    const approved = await confirmed(c.accessToken, "approve_purchase_order", { poNumber: "PO-000001" });
    expect(approved.result.structuredContent.status).toBe("approved");
    await waitForPo(c.accessToken, "PO-000001", (p) => p.status === "sent");
  }, 120000);

  it("asks for no confirmation when the order's status doesn't allow the decision", async () => {
    const c = await company("nocard", 10);
    await orderWithoutRun(c);
    await withTenantConnection(env.HYPERDRIVE.connectionString, c.orgId, (client) => transition(client, c.orgId, 1, "approve", c.userId));
    for (const [tool, args] of [
      ["reject_purchase_order", { poNumber: "PO-000001", reason: "overstocked" }],
      ["approve_purchase_order", { poNumber: "PO-000001" }],
      ["confirm_delivery", { poNumber: "PO-000001" }],
    ] as const) {
      const res = await callTool(c.accessToken, tool, args);
      expect(res.result.isError, tool).toBe(true);
      expect(resultText(res), tool).toContain("PO-000001 is approved");
      expect(res.result.structuredContent?.confirmationRequired, tool).toBeUndefined();
      expect(res.result._meta?.["stockroom/confirmation"], tool).toBeUndefined();
    }
    // Cancelling an approved order is allowed, so that one still asks.
    const cancel = await callTool(c.accessToken, "cancel_purchase_order", { poNumber: "PO-000001", reason: "supplier can't deliver" });
    expect(cancel.result.structuredContent.confirmationRequired, resultText(cancel)).toBe(true);
    expect((await callTool(c.accessToken, "get_purchase_order", { poNumber: "PO-000001" })).result.structuredContent.status).toBe("approved");
  }, 120000);
});

describe("cross-tenant: decisions only reach the caller's own orders", () => {
  it("another company's manager can't approve, cancel or confirm an order by its number", async () => {
    const c = await company("xt-owner", 10);
    const other = await company("xt-other");
    await callTool(c.accessToken, "add_to_po_draft", { supplierName: c.supplier, lines: [{ sku: c.skus[0], quantity: 5 }] });
    await confirmed(c.accessToken, "submit_po_draft");
    for (const tool of ["approve_purchase_order", "cancel_purchase_order", "confirm_delivery"]) {
      const args = tool === "cancel_purchase_order" ? { poNumber: "PO-000001", reason: "x" } : { poNumber: "PO-000001" };
      const res = await callTool(other.accessToken, tool, args);
      expect(resultText(res), tool).toContain("No purchase order PO-000001 in your company");
    }
    expect((await callTool(c.accessToken, "get_purchase_order", { poNumber: "PO-000001" })).result.structuredContent.status).toBe("pending_approval");
  }, 120000);
});
