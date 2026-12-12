// Step 14: the Tasks extension's three custom methods (src/tasks.ts),
// layered on generate_sales_report (src/index.ts) and the same Workflow
// src/sales-report-workflow.test.ts already exercises end to end. These
// tests cover what's specific to Tasks: tenant isolation on a guessed task
// id (practice question 3), cancellation actually terminating the
// Workflow run (practice question 4), and the multi-year
// confirmation/input_required gate, including who may answer it.
import { env, introspectWorkflowInstance, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuthorizedUser, createAuthorizedUserInOrg } from "./test-auth-helpers";
import { withTenantConnection } from "./db";

async function callRaw(token: string, method: string, params: Record<string, unknown>) {
  const res = await SELF.fetch(`${env.BETTER_AUTH_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      Host: new URL(env.BETTER_AUTH_URL).host,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`No "data:" line in response body:\n${text}`);
  return JSON.parse(dataLine.slice("data:".length).trim());
}

async function callTool(token: string, name: string, arguments_: Record<string, unknown>) {
  return callRaw(token, "tools/call", { name, arguments: arguments_ });
}

async function pollTask(
  token: string,
  taskId: string,
  until: string[],
  timeoutMs = 45000,
): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await callRaw(token, "tasks/get", { taskId });
    const status = result.result?.status;
    if (status && until.includes(status)) return result.result;
    // 1s, not a tighter interval: each poll opens a fresh Postgres
    // connection (db.ts never pools), and a short interval multiplies
    // that into hundreds of rapid connects/disconnects to Neon per test —
    // fine on a fast local network, but CI's path to Neon is far more
    // exposed to transient "socket has been closed" drops under that much
    // churn, which was turning this test into several minutes of retry
    // noise. The per-attempt and overall timeouts are unchanged, so this
    // only reduces connection churn, not how long a real wait can take.
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting for task ${taskId} to reach one of ${until}`);
}

/** Mirrors sales-report-workflow.test.ts's seedOrder, but with a unique
 * category/product/customer name per call — several of this file's tests
 * seed two years of data for the *same* company (a multi-year report needs
 * both years in one go), and categories/products/customers are each unique
 * per (org_id, name); a fixed "Test Category" name would collide on the
 * second call for the same org. */
async function seedOrder(orgId: string, year: number, revenue: number): Promise<void> {
  const unique = crypto.randomUUID();
  await withTenantConnection(env.DATABASE_URL, orgId, async (client) => {
    const categoryId = crypto.randomUUID();
    const productId = crypto.randomUUID();
    const customerId = crypto.randomUUID();
    const orderId = `TEST-${crypto.randomUUID()}`;
    await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)", [
      orgId,
      categoryId,
      `Test Category ${unique}`,
    ]);
    await client.query(
      "INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, $2, $3, $4, $5)",
      [orgId, productId, categoryId, `Test Product ${unique}`, revenue],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city, phone) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, customerId, "Test Customer", `${unique}@test.example`, "Karachi", "+1-000-0000"],
    );
    await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)", [
      orgId,
      orderId,
      customerId,
      `${year}-06-15`,
    ]);
    await client.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, $4, $5)",
      [orgId, orderId, productId, 1, revenue],
    );
  });
}

describe("tasks/get: tenant isolation", () => {
  it("refuses a task id from another company exactly like a nonexistent one (practice question 3)", async () => {
    const owner = await createAuthorizedUser(`task-owner-${crypto.randomUUID()}@karachifoods.test`);
    const outsider = await createAuthorizedUser(`task-outsider-${crypto.randomUUID()}@karachifoods.test`);
    await seedOrder(owner.orgId, 2026, 100);

    const started = await callTool(owner.accessToken, "generate_sales_report", { year: 2026 });
    const taskId = started.result.structuredContent.reportId;

    const guessed = await callRaw(outsider.accessToken, "tasks/get", { taskId });
    const missing = await callRaw(outsider.accessToken, "tasks/get", { taskId: crypto.randomUUID() });
    expect(guessed.error).toBeTruthy();
    expect(missing.error).toBeTruthy();
    // Both messages echo back the taskId that was asked for, so they
    // aren't byte-identical — what must match is the code and the rest of
    // the template, so a guessed real ID learns nothing a random one
    // wouldn't (the ID itself came from this same test, not from guessing).
    expect(guessed.error.code).toBe(missing.error.code);
    expect(guessed.error.message.replace(taskId, "X")).toBe(
      missing.error.message.replace(missing.error.message.match(/no task (\S+) found/)[1], "X"),
    );
  });
});

describe("tasks/cancel: actually terminates the Workflow run", () => {
  it("stops the run — the report never reaches published after a cancel (practice question 4)", async () => {
    const admin = await createAuthorizedUser(`task-cancel-${crypto.randomUUID()}@karachifoods.test`);
    await seedOrder(admin.orgId, 2026, 300);

    const started = await callTool(admin.accessToken, "generate_sales_report", { year: 2026 });
    const taskId = started.result.structuredContent.reportId;

    // Let the run reach "working" for real (it has already been reading
    // pages) before cancelling, so this exercises terminate() racing a
    // live run, not just a run that never started.
    await pollTask(admin.accessToken, taskId, ["working", "completed", "failed", "cancelled"]);

    const cancelled = await callRaw(admin.accessToken, "tasks/cancel", { taskId });
    expect(cancelled.error).toBeFalsy();

    const task = await pollTask(admin.accessToken, taskId, ["cancelled"]);
    expect(task.status).toBe("cancelled");

    const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
    const status = await instance.status();
    // "terminated" if the cancel reached the Workflow before it finished on
    // its own, "complete" if the run had already reached save-report and
    // moved on to waiting for approval by the time terminate() ran — either
    // way the row above is "cancelled", never "published", which is what
    // this test actually guards.
    expect(["terminated", "complete"]).toContain(status.status);
  }, 60000);
});

describe("the multi-year confirmation gate (input_required)", () => {
  it("moves to input_required, and the starting user's decline cancels the run", async () => {
    const admin = await createAuthorizedUser(`task-decline-${crypto.randomUUID()}@karachifoods.test`);
    await seedOrder(admin.orgId, 2025, 100);
    await seedOrder(admin.orgId, 2026, 100);

    const started = await callTool(admin.accessToken, "generate_sales_report", { year: 2025, endYear: 2026 });
    expect(started.result.structuredContent.status).toBe("waiting_confirmation");
    const taskId = started.result.structuredContent.reportId;

    const waiting = await pollTask(admin.accessToken, taskId, ["input_required"]);
    expect(waiting.inputRequests).toHaveProperty("confirm-report-size");

    const updated = await callRaw(admin.accessToken, "tasks/update", {
      taskId,
      inputResponses: { "confirm-report-size": { action: "decline" } },
    });
    expect(updated.error).toBeFalsy();

    const finished = await pollTask(admin.accessToken, taskId, ["cancelled", "failed"]);
    expect(finished.status).toBe("cancelled");
  });

  it("continues past the gate once the starting user accepts", async () => {
    const admin = await createAuthorizedUser(`task-accept-${crypto.randomUUID()}@karachifoods.test`);
    await seedOrder(admin.orgId, 2025, 100);
    await seedOrder(admin.orgId, 2026, 200);

    const started = await callTool(admin.accessToken, "generate_sales_report", { year: 2025, endYear: 2026 });
    const taskId = started.result.structuredContent.reportId;
    await pollTask(admin.accessToken, taskId, ["input_required"]);

    const updated = await callRaw(admin.accessToken, "tasks/update", {
      taskId,
      inputResponses: { "confirm-report-size": { action: "accept", content: { confirm: true } } },
    });
    expect(updated.error).toBeFalsy();

    const waitingApproval = await pollTask(admin.accessToken, taskId, ["working", "completed", "cancelled", "failed"]);
    // "working" (still reading/saving) or already "completed" if the poll
    // is slow to land — either is fine; "cancelled" would mean the accept
    // was ignored, which is the actual regression this guards against.
    expect(waitingApproval.status).not.toBe("cancelled");
  });

  it("refuses an answer from anyone other than the user who started the task", async () => {
    const admin = await createAuthorizedUser(`task-wronguser-${crypto.randomUUID()}@karachifoods.test`);
    const otherAdmin = await createAuthorizedUserInOrg(`task-otheradmin-${crypto.randomUUID()}@karachifoods.test`, {
      orgId: admin.orgId,
      role: "admin",
    });
    await seedOrder(admin.orgId, 2025, 100);
    await seedOrder(admin.orgId, 2026, 100);

    const started = await callTool(admin.accessToken, "generate_sales_report", { year: 2025, endYear: 2026 });
    const taskId = started.result.structuredContent.reportId;
    await pollTask(admin.accessToken, taskId, ["input_required"]);

    const attempt = await callRaw(otherAdmin.accessToken, "tasks/update", {
      taskId,
      inputResponses: { "confirm-report-size": { action: "accept" } },
    });
    expect(attempt.error).toBeTruthy();
    expect(attempt.error.message).toContain("403");

    // Unaffected: still waiting, for the actual starter to answer.
    const still = await callRaw(admin.accessToken, "tasks/get", { taskId });
    expect(still.result.status).toBe("input_required");
  });

  it("cancels on its own once the confirmation wait times out", async () => {
    const admin = await createAuthorizedUser(`task-confirm-timeout-${crypto.randomUUID()}@karachifoods.test`);
    await seedOrder(admin.orgId, 2025, 100);
    await seedOrder(admin.orgId, 2026, 100);

    const started = await callTool(admin.accessToken, "generate_sales_report", { year: 2025, endYear: 2026 });
    const taskId = started.result.structuredContent.reportId;

    // No retries.* is set on any step.do in sales-report-workflow.ts, so
    // every step uses the Workflows engine's default retry config —
    // exponential backoff starting around 10s. A dropped Postgres
    // connection in mark-waiting-confirmation (the step that must finish
    // before the engine ever starts "size-confirmation") was very likely
    // the real source of this test's multi-minute CI stalls: not the
    // forceEventTimeout race below, but real wall-clock time spent
    // sleeping between retries of that one step. Disabling retry delays
    // for this instance keeps retry behavior (a failed attempt still
    // retries, up to the same limit) but removes the backoff sleep, so a
    // flaky connection costs a few failed attempts, not tens of seconds
    // each.
    // generate_sales_report's instance.create() is synchronous, but the
    // Workflow engine's first tick isn't — introspecting immediately can
    // throw "instance.not_found" or "Engine was never started" before the
    // engine has actually registered the instance. Retry past that start-up
    // gap rather than letting it throw: an uncaught exception here doesn't
    // just fail this test, it corrupts the shared Miniflare Workflows
    // runtime for every later test in this file (confirmed — it turned a
    // single flaky test into cascading "instance.not_found" and timeout
    // failures in sibling tests that don't touch this code at all).
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await using earlyInstance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, taskId);
        await earlyInstance.modify(async (m) => {
          await m.disableRetryDelays();
        });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    await pollTask(admin.accessToken, taskId, ["input_required"]);

    // The DB row moves to "waiting_confirmation" a moment before the
    // Workflow engine actually starts listening on "size-confirmation" —
    // same race sales-report-workflow.test.ts's "full run" test hits on
    // "manager-approval" — so the first forceEventTimeout can land in that
    // gap and be ignored. Retry it until the task actually turns.
    // Under heavy concurrent DB load from the rest of the suite, the one
    // step.do that runs before the Workflow engine registers its
    // "size-confirmation" wait (see sales-report-workflow.ts) can itself
    // be stuck retrying a dropped connection for a while — so a
    // forceEventTimeout sent too early isn't just "a moment" too soon, it
    // can miss by tens of seconds. Keep nudging it until the task turns.
    // A single fresh Postgres connection against this Neon branch has been
    // measured taking ~2s round trip (db.ts opens one per call, no
    // pooling) — each pollTask poll costs roughly that, so a short
    // per-attempt window only gets a handful of real polls. 20s per
    // attempt (instead of 10s) gives the race more real chances to land
    // before giving up and re-sending forceEventTimeout; the outer test
    // timeout grows to match so 20 attempts can't blow its own budget.
    //
    // Known, accepted flake: this test still occasionally fails in CI and
    // in a full local run of this file (same assertion, `result` staying
    // undefined, using the full 480s budget). Disabling retry backoff
    // delays above is a real, measured improvement — it removed a separate
    // bug where introspecting too early could throw and corrupt every
    // later test in this file, and on a lightly-loaded run it cut this
    // test's own time from ~570-580s to ~170s — but it does not fully
    // eliminate the flake: under real concurrent DB load from the rest of
    // this file's tests, mark-waiting-confirmation can simply be waiting to
    // *acquire* a Postgres connection against this Neon branch's own
    // connection-capacity limits, which no amount of in-process retry/
    // backoff tuning controls. Treat an isolated failure here as infra
    // flakiness tied to live Neon connection capacity, not a code
    // regression — rerun before suspecting the code.
    let result: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 20 && result?.status !== "cancelled"; attempt++) {
      await using instance = await introspectWorkflowInstance(env.SALES_REPORT_WORKFLOW, taskId);
      await instance.modify(async (m) => {
        await m.forceEventTimeout({ name: "size-confirmation" });
      });
      try {
        result = await pollTask(admin.accessToken, taskId, ["cancelled", "failed"], 20000);
      } catch {
        // Not yet turned after this attempt — try forcing the timeout again.
      }
    }
    expect(result?.status).toBe("cancelled");
    expect(result?.statusMessage).toContain("no confirmation was received");
  }, 480000);
});
