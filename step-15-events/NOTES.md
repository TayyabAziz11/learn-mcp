Live `/mcp` URL: https://learn-mcp-step-15.hamzakhanlh207.workers.dev/mcp

## Cross-client testing summary

- **Claude (claude.ai):** added as a custom connector ("Stockroom Step 15"),
  signed in with a fresh test account, subscribed to `order.created` and
  `sales.threshold_reached`, placed two orders, then called
  `list_recent_events` and saw both `order.created` events come back.
  Screenshot: `claude.png`.
- **ChatGPT:** added as a custom MCP connector the same way, ran the same
  subscribe → find product/customer → place order → list events flow in one
  turn, and `list_recent_events` returned 3 `order.created` events with the
  new order's id and timestamp. No `sales.threshold_reached` event fired —
  expected, since this test account's orders didn't cross its monthly
  threshold. Screenshot: `chatgpt.png`.
- Neither client has native support for the Events extension itself yet (see
  the client-support note below), so both runs exercised `list_recent_events`
  as the polling fallback, not a pushed webhook/notification.

## Design decision: subscriptions and threshold state live per company, not per user

This step's README asks for a choice between two places to store event
subscriptions (and, implicitly, where `sales.threshold_reached`'s
once-per-month dedupe state lives): a per-user `UserState` Durable Object
(step 11), or one Durable Object per company.

**Chosen: per company** (`CompanyEvents`, `src/company-events.ts`), named
`org:<orgId>` the same way `tenantCompanyObjectName` (`src/tenant.ts`) names
every other company-scoped resource.

**Why.** `sales.threshold_reached` is a company-wide event — nobody's order
alone crosses it, the company's running total does. Delivering it with a
per-user design means finding *every* member who has ever subscribed before
fanning it out, and there is no index anywhere for that: a Durable Object's
name is one-way (you can look up `org:<orgId>:user:<userId>` once you know
the user, but there's no API that lists every name ever used, and scanning
every member of the company just to probe each one's object would mean one
extra read per member for every single event). A shared per-company object
turns that lookup into a plain loop over its own storage instead — one
object, one read, every subscriber.

**The trade-off accepted.** One `CompanyEvents` object now holds every
member's webhook URL, not just its own. A member's own tool calls
(`subscribe_to_events`, `unsubscribe_from_events`) only ever reach
`mySubscription`/`subscribe`/`unsubscribe`, each scoped to `caller.userId`
from the verified tenant context — never a tool argument — so no member's
call can read or touch another member's subscription. The one method that
*can* see every subscription, `listSubscriptions()`, is called only by the
queue consumer (`deliverEvent` in `src/events.ts`), never registered as a
tool and never reachable from a model-supplied argument. The threshold
dedupe itself doesn't live in this Durable Object at all — it's a row in the
`events` table (`maybeRecordThresholdEvent`), checked inside the same
Postgres transaction as the order that might cross it, so two orders racing
to cross the threshold at the same moment still can't both record one.

## Events extension client support (checked 2026-12-10, from the client support matrix)

Per https://modelcontextprotocol.io/extensions/client-matrix: Claude has no
Events support yet; ChatGPT supports webhook delivery only. This is why
`list_recent_events` exists as a plain polling fallback alongside
`subscribe_to_events`/`unsubscribe_from_events` — every client can at least
call a tool, even before any of them can be pushed to or can register a
webhook through the extension itself. (A subscriber can still receive actual
webhook POSTs today by passing `webhookUrl` to `subscribe_to_events`; that's
this server's own webhook delivery, built for this step, independent of
whether the *client* speaks the Events extension.)

## Submission checklist status

- [x] Claude screenshot (`claude.png`) and support note — see "Cross-client testing summary" above
- [x] ChatGPT screenshot (`chatgpt.png`) and support note — see "Cross-client testing summary" above
- [x] Tagged `step-15-done` and pushed
- [ ] Project defence recorded (up to five minutes) and its link added below — still to do
- [ ] Practice question answers — still to do, on your own, without AI
- [x] Reflection
- [ ] Submitted through the form (fork URL, last step completed, live server URL)

## Reflection

**What I learned:** the transactional outbox pattern — writing the event row
inside the same Postgres transaction as the business write (the order), and
only enqueueing it for delivery after that transaction commits. That's what
keeps an `order.created` event from ever existing without the order it
describes actually existing, even if the queue enqueue itself fails.

**What was hard, and how I got past it:** a serialization bug where
`created_at` came back as a JS `Date` object instead of a string, because
`pg` returns `timestamptz` columns as `Date` by default — but the tool's
output schema expected a string, so it only showed up at runtime, not at
typecheck time. I got past it by tracing the actual error instead of trusting
the stack trace, formatting the column with `to_char(...)` in SQL the same
way the rest of the codebase already did for `order_date`.

**What I'll learn next on my own:** going deeper on the Events/webhook spec
itself — how other MCP clients are expected to implement push delivery as
support for the extension rolls out, beyond the polling fallback this step
relies on today.
