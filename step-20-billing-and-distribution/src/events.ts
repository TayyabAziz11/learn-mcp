// Step 15: the events outbox (db/migrations/0016_events.sql) and
// everything that writes to or reads from it. order.created and
// sales.threshold_reached are recorded here, inside the same transaction
// as the order write that caused them (the transactional outbox
// pattern) — see src/index.ts's create_order and submit_draft handlers,
// which call recordEvent/maybeRecordThresholdEvent with the same `client`
// forTenant already opened for the order itself. Delivery (actually
// telling a subscriber) is a separate, later step: src/index.ts enqueues
// {envelope, eventId} on the EVENTS queue after the transaction commits,
// and the queue consumer (also in src/index.ts) calls deliverEvent below.
import { exports } from "cloudflare:workers";
import type { Client } from "pg";
import { forTenant } from "./tenant-router";
import { tenantCompanyObjectName, type TenantContext, type TenantEnvelope } from "./tenant";

export const EVENT_TYPES = ["order.created", "sales.threshold_reached"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Small and actionable, never a full record or personal data (this
 * step's practice question 1 and README): just enough for a client to
 * decide whether to act, or to fetch more through a tool. */
export interface OrderCreatedPayload {
  orderId: string;
  total: string;
  customerName: string;
}

/** month is "YYYY-MM", so a subscriber can tell two different months'
 * events apart without parsing a timestamp. */
export interface ThresholdReachedPayload {
  month: string;
  total: string;
  threshold: number;
}

export type EventPayload = OrderCreatedPayload | ThresholdReachedPayload;

export interface EventRow {
  eventId: string;
  type: EventType;
  payload: EventPayload;
  createdAt: string;
}

/** The one message shape on the EVENTS queue (and its dead-letter queue):
 * a pointer to an already-committed outbox row, never the payload itself
 * — the consumer re-reads the row from Neon (still scoped by org_id and
 * RLS) rather than trusting whatever a queue message happens to carry.
 * Carries the step 7 tenant envelope, like every other background-work
 * message in this server (AGENTS.md's "Background work" rule). */
export interface EventDeliveryMessage {
  envelope: TenantEnvelope;
  eventId: string;
}

/** Writes one event row inside the caller's own transaction — the
 * transactional outbox pattern this step's README asks for. A rolled-back
 * order (a bad customer or product id, caught after this call but before
 * COMMIT) rolls this row back with it, so a failed create_order never
 * sends an event for an order that never existed; a committed order
 * commits this row in the same COMMIT, so a crash between "insert the
 * order" and "write the event" is impossible — there is no such gap. */
export async function recordEvent(client: Client, orgId: string, type: EventType, payload: EventPayload): Promise<string> {
  const { rows } = await client.query<{ event_id: string }>(
    "INSERT INTO events (org_id, type, payload) VALUES ($1, $2, $3) RETURNING event_id",
    [orgId, type, JSON.stringify(payload)],
  );
  return rows[0].event_id;
}

/** Fires sales.threshold_reached at most once per calendar month per
 * company (this step's practice question 8: managers getting dozens of
 * identical alerts is the bug to avoid). Computes the month's total sales
 * and checks for an already-recorded event for that month *inside the
 * same transaction* as the order that may have just crossed the
 * threshold, so two orders racing to cross it at the same moment can
 * never both record one: forTenant gives each request its own connection
 * and transaction, but Postgres still serializes this SELECT against any
 * row the other transaction has already committed by the time this one's
 * INSERT would run, so only the first to commit ever sees `already`
 * empty. Returns the new event's id, or null if nothing crossed, the
 * threshold isn't configured (0 — see settings.ts's default), or it was
 * already sent this month. */
export async function maybeRecordThresholdEvent(
  client: Client,
  orgId: string,
  month: string,
  threshold: number,
): Promise<string | null> {
  if (threshold <= 0) return null;
  const { rows } = await client.query<{ total: string }>(
    `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total
     FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, month],
  );
  const total = Number(rows[0]?.total ?? 0);
  if (total < threshold) return null;
  const already = await client.query(
    "SELECT 1 FROM events WHERE org_id = $1 AND type = 'sales.threshold_reached' AND payload->>'month' = $2",
    [orgId, month],
  );
  if (already.rowCount && already.rowCount > 0) return null;
  return recordEvent(client, orgId, "sales.threshold_reached", { month, total: total.toFixed(2), threshold });
}

/** Enqueues delivery for an event already committed to Neon. Best-effort:
 * a failure here (the Queue briefly unavailable) is logged but never
 * thrown, so it can never fail the tool call whose own write already
 * committed — "a failed send after the commit never loses an event"
 * (this step's README), because the row is still there for
 * list_recent_events to return. What this doesn't do: automatically retry
 * the enqueue itself if it fails, or sweep for outbox rows that were
 * never even attempted — a real production version would add a periodic
 * sweep job for exactly that gap; out of scope here (see NOTES.md). */
export async function publishEventForDelivery(env: Env, envelope: TenantEnvelope, eventId: string): Promise<void> {
  try {
    await env.EVENTS.send({ envelope, eventId } satisfies EventDeliveryMessage);
  } catch (err) {
    console.error(`failed to enqueue delivery for event ${eventId}:`, err);
  }
}

const MAX_RECENT_EVENTS = 50;

/** list_recent_events's query — the fallback for clients that don't speak
 * the Events extension yet (Claude, as of November 2026 — see this
 * step's README). Scoped to the caller's own company by RLS and an
 * explicit WHERE either way, and returns events regardless of
 * delivered_at, since a client using this tool is polling instead of
 * being pushed to, not catching up on missed pushes. */
export async function listRecentEvents(client: Client, orgId: string, limit: number): Promise<EventRow[]> {
  // to_char, not a bare created_at: node-postgres parses timestamptz
  // columns into JS Date objects, which fails this tool's own output
  // schema (z.string()) — the same reasoning orders.ts gives for
  // formatting order_date with to_char rather than returning a raw
  // timestamp.
  const { rows } = await client.query<{ event_id: string; type: EventType; payload: EventPayload; created_at: string }>(
    `SELECT event_id, type, payload, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
     FROM events WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [orgId, Math.min(Math.max(limit, 1), MAX_RECENT_EVENTS)],
  );
  return rows.map((r) => ({ eventId: r.event_id, type: r.type, payload: r.payload, createdAt: r.created_at }));
}

async function getEventById(client: Client, orgId: string, eventId: string): Promise<EventRow | null> {
  const { rows } = await client.query<{ event_id: string; type: EventType; payload: EventPayload; created_at: string }>(
    `SELECT event_id, type, payload, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
     FROM events WHERE org_id = $1 AND event_id = $2`,
    [orgId, eventId],
  );
  const row = rows[0];
  if (!row) return null;
  return { eventId: row.event_id, type: row.type, payload: row.payload, createdAt: row.created_at };
}

async function markEventDelivered(client: Client, orgId: string, eventId: string): Promise<void> {
  await client.query("UPDATE events SET delivered_at = now() WHERE org_id = $1 AND event_id = $2", [orgId, eventId]);
}

const PRIVATE_HOSTNAME_SUFFIXES = [".local", ".internal", ".test", ".localhost"];

function isLiteralPrivateIp(rawHostname: string): boolean {
  // URL.hostname keeps the brackets for an IPv6 literal ("[::1]"), unlike
  // every other hostname shape — strip them before comparing.
  const hostname = rawHostname.replace(/^\[/, "").replace(/\]$/, "");
  if (hostname === "::1" || hostname.startsWith("fc") || hostname.startsWith("fd") || hostname.startsWith("fe80")) {
    return true; // IPv6 loopback, unique-local, or link-local literal
  }
  const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false; // not a literal IPv4 address — see the module comment on what this check can't see
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (a === 127 || a === 10 || a === 0) return true; // loopback, 10.0.0.0/8, 0.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

/** Checks a subscriber-supplied webhook URL before this server ever POSTs
 * to it (this step's README: "check each URL yourself ... rather than
 * relying on the platform to block internal addresses"): https only, and
 * not an obviously private, loopback or link-local host. This is a
 * same-depth check, not a complete SSRF defense — a hostname that
 * *resolves* to a private address at fetch time (DNS rebinding) isn't
 * caught here, because the Workers runtime gives no way to resolve a
 * hostname without also fetching it. Pair this with deliverToWebhook's
 * `redirect: "manual"`, which stops the other common bypass (a URL that
 * passes this check, then 302s somewhere this check would have refused). */
export function isSafeWebhookUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const hostname = url.hostname.toLowerCase();
  if (hostname === "localhost" || hostname === "0.0.0.0") return false;
  if (PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return false;
  if (isLiteralPrivateIp(hostname)) return false;
  return true;
}

/** POSTs one event to one subscriber's webhook. Never throws: one
 * subscriber's broken endpoint must never stop delivery to the rest, or
 * crash the queue consumer. Returns whether it was accepted (2xx) purely
 * for logging — nothing currently retries a single failed subscriber
 * (the event itself stays in the outbox either way, and list_recent_events
 * still has it). */
async function deliverToWebhook(webhookUrl: string, event: EventRow, envelope: TenantEnvelope): Promise<boolean> {
  if (!isSafeWebhookUrl(webhookUrl)) {
    console.error(`refusing delivery of event ${event.eventId}: unsafe webhook URL`);
    return false;
  }
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      // Never follow a redirect: a URL that passed isSafeWebhookUrl could
      // still 302 to a private address, and `redirect: "manual"` hands
      // that response back to us instead of the runtime silently
      // following it (this step's README).
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: event.eventId,
        type: event.type,
        payload: event.payload,
        createdAt: event.createdAt,
        orgId: envelope.orgId,
      }),
    });
    return res.status >= 200 && res.status < 300;
  } catch (err) {
    console.error(`webhook delivery of event ${event.eventId} failed:`, err);
    return false;
  }
}

/** The queue consumer's actual work for one delivery message: re-reads
 * the event (still scoped by org_id and RLS, even though the envelope
 * already named the company — defense in depth, same reasoning as
 * orders.ts's own org_id checks), fans it out to every subscription in
 * this company's CompanyEvents Durable Object whose eventTypes include
 * this event's type, and marks it delivered once every subscriber has
 * been tried. Delivery is at-least-once (Queues' own guarantee): a
 * redelivered message retries every subscriber again rather than
 * skipping ones that already succeeded, which is why every event carries
 * its own eventId — a subscriber is expected to dedupe on it (this
 * step's practice question 2). */
export async function deliverEvent(
  tenantCtx: Pick<TenantContext, "env" | "orgId" | "tier" | "databaseBindingName">,
  envelope: TenantEnvelope,
  eventId: string,
): Promise<void> {
  const event = await forTenant(tenantCtx, (client) => getEventById(client, envelope.orgId, eventId));
  if (!event) return; // nothing to deliver — defensive only; shouldn't happen for a committed outbox row
  const stub = exports.CompanyEvents.getByName(tenantCompanyObjectName({ orgId: envelope.orgId }));
  const subscriptions = await stub.listSubscriptions();
  for (const subscription of subscriptions) {
    if (!subscription.webhookUrl) continue; // "interested" only — polls list_recent_events instead
    if (!subscription.eventTypes.includes(event.type)) continue;
    // Sending company data to a webhook is a consequential action, so the
    // subscriber's membership is re-checked against D1 right before each
    // send (AGENTS.md, "Authority at run time"): someone removed from the
    // company since they subscribed must stop receiving its events. Their
    // subscription is dropped, so it can't come back on a later event.
    const stillMember = await tenantCtx.env.DB.prepare(
      "SELECT 1 AS ok FROM member WHERE userId = ? AND organizationId = ?",
    )
      .bind(subscription.userId, envelope.orgId)
      .first<{ ok: number }>();
    if (!stillMember) {
      await stub.unsubscribe(subscription.userId);
      console.warn(
        `event ${event.eventId} (org ${envelope.orgId}): subscriber is no longer a member; subscription removed, not delivered`,
      );
      continue;
    }
    await deliverToWebhook(subscription.webhookUrl, event, envelope);
  }
  await forTenant(tenantCtx, (client) => markEventDelivered(client, envelope.orgId, eventId));
}
