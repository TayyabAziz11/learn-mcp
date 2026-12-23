// The purchase-order approval Workflow (NOTES.md, "Extras": Cloudflare
// Workflows, step 13). One run per order, started by submit_po_draft, with
// the order's own po_id as its instance ID. It carries the order through:
//
//   decide   under the company's approval threshold: approved automatically
//            (as the service identity); over it: wait for a manager
//   wait     for approve/reject/cancel, reminding every reminderIntervalHours
//            (a count and a log line; no email goes out), and cancelling the
//            order if nobody decides after MAX_APPROVAL_REMINDERS
//   send     mark the approved order sent
//   deliver  wait for confirm_delivery, reminding the same way
//
// Neon is the source of truth, not this run: every step reads the order's
// status fresh, and an event only wakes the run up (its payload is never
// trusted). The tools make the decisions with the person's own live checks
// and then send the event; the run only takes the steps after them.
//
// Authority at run time (AGENTS.md): right before each consequential step
// (approving automatically, marking sent) the run re-checks, in D1, that
// the person who submitted the order is still a member, and before sending
// that the manager who approved it is still a manager. If not, it cancels
// the order with the reason and stops.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { currentMembershipRole, type TenantEnvelope } from "./tenant";
import { forTenant } from "./tenant-router";
import { getCompanySettingsFromDb } from "./settings";
import { getPoState, poLabel, recordReminder, transition, type PoStatus } from "./purchase-orders";
import { PO_WORKFLOW_IDENTITY, recordServiceAudit } from "./audit";

export interface PoWorkflowParams {
  envelope: TenantEnvelope;
  poNumber: number;
}

/** The single event type every decision tool sends. It carries nothing the
 * run relies on; it only says "look at the order again now". */
export const PO_CHANGED_EVENT = "po-changed";

export const MAX_APPROVAL_REMINDERS = 7;
export const MAX_DELIVERY_REMINDERS = 14;

const MANAGER_ROLES = new Set(["admin", "owner"]);

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoWorkflowParams> {
  async run(event: WorkflowEvent<PoWorkflowParams>, step: WorkflowStep): Promise<void> {
    const { envelope, poNumber } = event.payload;
    const env = this.env;
    const ctx = { env, orgId: envelope.orgId };
    const label = poLabel(poNumber);

    const readState = (name: string) =>
      step.do(name, async () => {
        const [state, settings] = await forTenant(ctx, async (client) => [
          await getPoState(client, envelope.orgId, poNumber),
          await getCompanySettingsFromDb(client, envelope.orgId),
        ] as const);
        return { status: state.status, total: state.total, decidedBy: state.decidedBy, threshold: settings.approvalThreshold, hours: settings.reminderIntervalHours };
      });

    /** Cancels the order with a reason, unless someone already moved it on. */
    const refuse = (name: string, reason: string) =>
      step.do(name, async () => {
        const state = await forTenant(ctx, (client) => getPoState(client, envelope.orgId, poNumber));
        if (state.status === "pending_approval" || state.status === "approved") {
          await forTenant(ctx, (client) => transition(client, envelope.orgId, poNumber, "cancel", PO_WORKFLOW_IDENTITY, reason));
          await recordServiceAudit(ctx, "workflow:cancel_purchase_order", "ok");
        }
        console.log(JSON.stringify({ event: "po_workflow_refused", orgId: envelope.orgId, po: label, reason, requestId: envelope.requestId }));
      });

    // --- decide ---------------------------------------------------------
    let state = await readState("read-submitted");
    if (state.status === "pending_approval" && state.total <= state.threshold) {
      const outcome = await step.do("auto-approve", async () => {
        if (!(await currentMembershipRole(env, envelope.orgId, envelope.userId))) return "submitter-gone";
        const current = await forTenant(ctx, (client) => getPoState(client, envelope.orgId, poNumber));
        if (current.status !== "pending_approval") return "already-decided";
        await forTenant(ctx, (client) =>
          transition(client, envelope.orgId, poNumber, "approve", PO_WORKFLOW_IDENTITY, `Approved automatically: under the approval threshold of ${state.threshold}.`),
        );
        await recordServiceAudit(ctx, "workflow:approve_purchase_order", "ok");
        return "approved";
      });
      if (outcome === "submitter-gone") {
        await refuse("refuse-submitter-gone", "Cancelled: the person who submitted it is no longer a member of the company.");
        return;
      }
      state = await readState("read-after-auto-approve");
    }

    // --- wait for a manager ---------------------------------------------
    for (let i = 0; state.status === "pending_approval"; i++) {
      if (i >= MAX_APPROVAL_REMINDERS) {
        await refuse("refuse-no-decision", `Cancelled: no manager decided after ${MAX_APPROVAL_REMINDERS} reminders.`);
        return;
      }
      try {
        await step.waitForEvent(`wait-decision-${i}`, { type: PO_CHANGED_EVENT, timeout: `${state.hours} hours` });
      } catch {
        // Timed out: remind, if it's still waiting.
        await step.do(`remind-approval-${i}`, async () => {
          const current = await forTenant(ctx, (client) => getPoState(client, envelope.orgId, poNumber));
          if (current.status !== "pending_approval") return;
          await forTenant(ctx, (client) => recordReminder(client, envelope.orgId, poNumber));
          await recordServiceAudit(ctx, "workflow:remind_approval", "ok");
          console.log(JSON.stringify({ event: "po_reminder", kind: "approval", orgId: envelope.orgId, po: label, requestId: envelope.requestId }));
        });
      }
      state = await readState(`read-after-decision-${i}`);
    }
    if (state.status !== "approved") return; // rejected or cancelled: nothing more to do

    // --- send -----------------------------------------------------------
    const sent = await step.do("send", async () => {
      if (!(await currentMembershipRole(env, envelope.orgId, envelope.userId))) return "submitter-gone";
      const current = await forTenant(ctx, (client) => getPoState(client, envelope.orgId, poNumber));
      if (current.status !== "approved") return "not-approved";
      // A person approved it: they must still be a manager now. The
      // service identity approved it only under the threshold, as above.
      if (current.decidedBy && current.decidedBy !== PO_WORKFLOW_IDENTITY) {
        const role = await currentMembershipRole(env, envelope.orgId, current.decidedBy);
        if (!role || !MANAGER_ROLES.has(role)) return "approver-not-manager";
      }
      await forTenant(ctx, (client) => transition(client, envelope.orgId, poNumber, "send", PO_WORKFLOW_IDENTITY));
      await recordServiceAudit(ctx, "workflow:send_purchase_order", "ok");
      return "sent";
    });
    if (sent === "submitter-gone") {
      await refuse("refuse-submitter-gone-before-send", "Cancelled: the person who submitted it is no longer a member of the company.");
      return;
    }
    if (sent === "approver-not-manager") {
      await refuse("refuse-approver-demoted", "Cancelled: the manager who approved it is no longer a manager. Submit it again for a new approval.");
      return;
    }
    if (sent !== "sent") return;

    // --- wait for the delivery ------------------------------------------
    let status: PoStatus = "sent";
    for (let i = 0; status === "sent" && i < MAX_DELIVERY_REMINDERS; i++) {
      try {
        await step.waitForEvent(`wait-delivery-${i}`, { type: PO_CHANGED_EVENT, timeout: `${state.hours} hours` });
      } catch {
        await step.do(`remind-delivery-${i}`, async () => {
          const current = await forTenant(ctx, (client) => getPoState(client, envelope.orgId, poNumber));
          if (current.status !== "sent") return;
          await forTenant(ctx, (client) => recordReminder(client, envelope.orgId, poNumber));
          await recordServiceAudit(ctx, "workflow:remind_delivery", "ok");
          console.log(JSON.stringify({ event: "po_reminder", kind: "delivery", orgId: envelope.orgId, po: label, requestId: envelope.requestId }));
        });
      }
      status = (await readState(`read-after-delivery-${i}`)).status;
    }
  }
}
