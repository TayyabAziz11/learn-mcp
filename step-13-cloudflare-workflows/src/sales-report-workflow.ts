// Step 13: generate_sales_report, driven by start_sales_report /
// get_report_status / approve_report (src/index.ts). Reads a year of this
// company's orders in pages, computes totals by month/product/customer,
// saves the report, and waits for an admin's approval before publishing —
// re-checking, right before that publish, that both the approver and the
// run's starter still hold the role they had when the run began (AGENTS.md's
// "Authority at run time" rule). Mirrors src/import.ts's shape (tenant
// envelope, idempotent writes, live re-check before a consequential write),
// just with Workflow steps standing in for a queue consumer.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { TenantEnvelope, TenantContext } from "./tenant";
import { forTenant, resolveTenantTier } from "./tenant-router";
import {
  readOrderPage,
  mergeInto,
  finalizeTotals,
  saveReportSummary,
  refuseReport,
  publishReport,
  type PartialTotals,
} from "./sales-report-queries";

export interface SalesReportParams {
  envelope: TenantEnvelope;
  year: number;
}

const ORDER_PAGE_SIZE = 500;
// 25,000 orders/year safety cap, matching MAX_IMPORT_ROWS's precedent in
// src/import.ts — a report that needs more pages than this ends "failed"
// with a clear reason rather than looping forever.
const MAX_PAGES = 50;
const APPROVAL_TIMEOUT = "7 days";

function emptyTotals(): PartialTotals {
  return { byMonth: {}, byProduct: {}, byCustomer: {} };
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportParams> {
  async run(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep): Promise<void> {
    const { envelope, year } = event.payload;
    // start_sales_report creates this Workflow instance with id = the
    // report row's own report_id, so there is only ever one id to track.
    const reportId = event.instanceId;
    // Captured once — `this` is unreliable inside a closure passed to
    // step.do, so the env is pulled out up front and every helper below
    // closes over this plain variable instead.
    const env = this.env;

    async function tenantCtx(): Promise<Pick<TenantContext, "env" | "orgId" | "tier" | "databaseBindingName">> {
      const { tier, databaseBindingName } = await resolveTenantTier(env, envelope.orgId);
      return { env, orgId: envelope.orgId, tier, databaseBindingName };
    }

    // Running totals live as a plain variable between step.do calls. This
    // is safe only because nothing below outside step.do ever performs an
    // effect (a query, a write) — it only merges numbers a completed,
    // already-cached step already returned. See this step's practice
    // question 2.
    const totals = emptyTotals();
    let cursor: string | null = null;
    let pagesRead = 0;
    for (; pagesRead < MAX_PAGES; pagesRead++) {
      const result = await step.do(`read-page-${pagesRead}`, async () => {
        const ctx = await tenantCtx();
        return forTenant(ctx, (client) => readOrderPage(client, envelope.orgId, year, cursor, ORDER_PAGE_SIZE));
      });
      mergeInto(totals, result.partial);
      cursor = result.nextCursor;
      if (!cursor) {
        pagesRead++;
        break;
      }
    }
    if (cursor) {
      // Ran out of pages before running out of data — the report is too
      // big for this step's safety cap, not something retrying would fix.
      await step.do("fail-too-large", async () => {
        const ctx = await tenantCtx();
        await forTenant(ctx, (client) =>
          refuseReport(
            client,
            envelope.orgId,
            reportId,
            `this year has too many orders for one report run (over ${MAX_PAGES * ORDER_PAGE_SIZE})`,
          ),
        );
      });
      return;
    }

    await step.do("save-report", async () => {
      const ctx = await tenantCtx();
      await forTenant(ctx, (client) =>
        saveReportSummary(client, envelope.orgId, reportId, finalizeTotals(totals)),
      );
    });

    let approverUserId: string;
    try {
      const approval = await step.waitForEvent<{ approverUserId: string }>("manager-approval", {
        type: "report-approval",
        timeout: APPROVAL_TIMEOUT,
      });
      approverUserId = approval.payload.approverUserId;
    } catch {
      await step.do("refuse-timeout", async () => {
        const ctx = await tenantCtx();
        await forTenant(ctx, (client) =>
          refuseReport(client, envelope.orgId, reportId, `no approval was received within ${APPROVAL_TIMEOUT}`),
        );
      });
      return;
    }

    await step.do("publish-report", async () => {
      // Authority at run time (AGENTS.md): re-check both roles live,
      // against the database, right before the one consequential write —
      // never trust envelope.userId's role from when the run started, or
      // approverUserId's role from whenever they called approve_report.
      const starterStillMember = await env.DB.prepare(
        "SELECT 1 FROM member WHERE userId = ? AND organizationId = ?",
      )
        .bind(envelope.userId, envelope.orgId)
        .first();
      const approver = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
        .bind(approverUserId, envelope.orgId)
        .first<{ role: string }>();

      const ctx = await tenantCtx();
      if (!starterStillMember) {
        await forTenant(ctx, (client) =>
          refuseReport(
            client,
            envelope.orgId,
            reportId,
            "refused: the user who started this report is no longer a member of the company",
          ),
        );
        return;
      }
      if (approver?.role !== "admin") {
        await forTenant(ctx, (client) =>
          refuseReport(client, envelope.orgId, reportId, "refused: the approver is no longer a company admin"),
        );
        return;
      }
      await forTenant(ctx, (client) => publishReport(client, envelope.orgId, reportId, approverUserId));
    });
  }
}
