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
  cancelReport,
  markWaitingConfirmation,
  markProgress,
  publishReport,
  type PartialTotals,
} from "./sales-report-queries";
import { withSpan } from "./observability";
import { planRefusalForWork } from "./billing/usage";

export interface SalesReportParams {
  envelope: TenantEnvelope;
  year: number;
  /** When set and greater than `year`, the report covers year..endYear
   * (inclusive) instead of a single calendar year — gated behind the
   * confirmation step below. Omit or equal to `year` for a single-year
   * report, which skips the gate entirely (step 13's original behavior). */
  endYear?: number;
}

const ORDER_PAGE_SIZE = 500;
// 25,000 orders total safety cap (across every year in the range), matching
// MAX_IMPORT_ROWS's precedent in src/import.ts — a report that needs more
// pages than this ends "failed" with a clear reason rather than looping
// forever.
const MAX_PAGES = 50;
const APPROVAL_TIMEOUT = "7 days";
const CONFIRMATION_TIMEOUT = "1 hour";

function emptyTotals(): PartialTotals {
  return { byMonth: {}, byProduct: {}, byCustomer: {} };
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportParams> {
  async run(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep): Promise<void> {
    const { envelope, year, endYear } = event.payload;
    const lastYear = endYear && endYear > year ? endYear : year;
    // start_sales_report / generate_sales_report both create this Workflow
    // instance with id = the report row's own report_id (and the Tasks
    // extension's taskId — src/tasks.ts), so there is only ever one id to
    // track.
    const reportId = event.instanceId;
    // Captured once — `this` is unreliable inside a closure passed to
    // step.do, so the env is pulled out up front and every helper below
    // closes over this plain variable instead.
    const env = this.env;

    async function tenantCtx(): Promise<Pick<TenantContext, "env" | "orgId" | "tier" | "databaseBindingName">> {
      const { tier, databaseBindingName } = await resolveTenantTier(env, envelope.orgId);
      return { env, orgId: envelope.orgId, tier, databaseBindingName };
    }

    // A multi-year run reads a lot more data than this server normally
    // hands back from one request, so — unlike a single-year report — it
    // waits for the starting user to confirm its size first. Mapped by
    // src/tasks.ts to the Tasks extension's "input_required" status, with
    // an elicitation form asking the user to confirm; approve_report's
    // admin gate further down is unrelated and untouched by this.
    if (lastYear > year) {
      const message = `This report covers ${lastYear - year + 1} years of orders (${year}-${lastYear}), which can take a while. Continue?`;
      await step.do("mark-waiting-confirmation", async () => {
        const ctx = await tenantCtx();
        await forTenant(ctx, (client) => markWaitingConfirmation(client, envelope.orgId, reportId, message));
      });
      try {
        const confirmation = await step.waitForEvent<{ accept: boolean }>("size-confirmation", {
          type: "report-size-confirmation",
          timeout: CONFIRMATION_TIMEOUT,
        });
        if (!confirmation.payload.accept) {
          await step.do("cancel-declined", async () => {
            const ctx = await tenantCtx();
            await forTenant(ctx, (client) =>
              cancelReport(client, envelope.orgId, reportId, "cancelled: the user declined to confirm the report's size"),
            );
          });
          return;
        }
      } catch {
        await step.do("cancel-confirmation-timeout", async () => {
          const ctx = await tenantCtx();
          await forTenant(ctx, (client) =>
            cancelReport(
              client,
              envelope.orgId,
              reportId,
              `cancelled: no confirmation was received within ${CONFIRMATION_TIMEOUT}`,
            ),
          );
        });
        return;
      }
    }

    // Running totals live as a plain variable between step.do calls. This
    // is safe only because nothing below outside step.do ever performs an
    // effect (a query, a write) — it only merges numbers a completed,
    // already-cached step already returned. See this step's practice
    // question 2.
    const totals = emptyTotals();
    let pagesRead = 0;
    let tooLarge = false;
    yearLoop: for (let y = year; y <= lastYear; y++) {
      let cursor: string | null = null;
      for (; pagesRead < MAX_PAGES; pagesRead++) {
        const result = await step.do(`read-page-${pagesRead}`, async () => {
          const ctx = await tenantCtx();
          return forTenant(ctx, (client) => readOrderPage(client, envelope.orgId, y, cursor, ORDER_PAGE_SIZE));
        });
        mergeInto(totals, result.partial);
        cursor = result.nextCursor;
        if (!cursor) break;
        if (pagesRead % 5 === 4) {
          // Not on every page — a progress line is informational only,
          // and writing one is a DB round trip this loop can otherwise
          // skip most of the time.
          await step.do(`progress-${pagesRead}`, async () => {
            const ctx = await tenantCtx();
            await forTenant(ctx, (client) =>
              markProgress(client, envelope.orgId, reportId, `reading ${y}, page ${pagesRead + 2}`),
            );
          });
        }
      }
      if (pagesRead >= MAX_PAGES && cursor) {
        tooLarge = true;
        break yearLoop;
      }
    }
    if (tooLarge) {
      // Ran out of pages before running out of data — the report is too
      // big for this step's safety cap, not something retrying would fix.
      await step.do("fail-too-large", async () => {
        const ctx = await tenantCtx();
        await forTenant(ctx, (client) =>
          refuseReport(
            client,
            envelope.orgId,
            reportId,
            `this report has too many orders for one run (over ${MAX_PAGES * ORDER_PAGE_SIZE})`,
          ),
        );
      });
      return;
    }

    await step.do("save-report", () =>
      withSpan("sales_report.save", envelope.requestId, async () => {
        const ctx = await tenantCtx();
        await forTenant(ctx, (client) =>
          saveReportSummary(client, envelope.orgId, reportId, finalizeTotals(totals)),
        );
      }),
    );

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

    await step.do("publish-report", () =>
      withSpan("sales_report.publish", envelope.requestId, async () => {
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
      // Step 20: the plan re-check. A cancellation after the report
      // started means it was charged on a plan the company no longer has.
      // event.timestamp is when the tool created this run, right after
      // charging it, so no query is needed to know when it started.
      const planRefusal = await planRefusalForWork(ctx, new Date(event.timestamp));
      if (planRefusal) {
        await forTenant(ctx, (client) => refuseReport(client, envelope.orgId, reportId, planRefusal));
        return;
      }
        await forTenant(ctx, (client) => publishReport(client, envelope.orgId, reportId, approverUserId));
      }),
    );
  }
}
