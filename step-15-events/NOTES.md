Live `/mcp` URL: https://learn-mcp-step-15.hamzakhanlh207.workers.dev/mcp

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

- [x] Claude screenshot (`claude.png`) and support note — subscribed to `order.created`/`sales.threshold_reached`, placed orders, and `list_recent_events` showed both `order.created` events via the polling fallback (Claude has no native Events-extension support yet, per the client matrix above)
- [x] ChatGPT screenshot (`chatgpt.png`) and support note — subscribed to both event types, found a company/customer/product, placed an order, and `list_recent_events` returned 3 `order.created` events with the new one's id and timestamp; no `sales.threshold_reached` event yet (threshold not crossed), consistent with the note above (ChatGPT has no native Events-extension support either, so this exercised the `list_recent_events` polling fallback, same as Claude)
- [ ] Project defence link — still to do
- [ ] Practice question answers (`Practice: ...`) — not yet attempted
- [ ] Reflection (what I learned, what was hard, what's next) — not yet written
