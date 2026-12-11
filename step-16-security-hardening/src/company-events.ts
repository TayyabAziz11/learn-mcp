// Step 15: one Durable Object per company (named "org:<orgId>" by
// tenantCompanyObjectName, src/tenant.ts — never per user, unlike
// UserState in src/user-state.ts), holding every member's event
// subscription.
//
// This step's README asks for a decision between two designs, explained
// here and in NOTES.md: per-user (each member's own UserState object
// holds their subscriptions) or per-company (one shared object holds
// every member's). Chosen here: per-company, because sales.threshold_reached
// is a company-wide event — delivering it with a per-user design would
// mean finding every subscribed member first, and there is no index
// anywhere that lists "every user who has ever subscribed in this
// company" (a Durable Object's name is one-way: there's no API that
// lists every name that has ever been used). A shared per-company object
// makes that lookup a plain loop over its own storage instead. The
// trade-off this step's README calls out — one object now holds every
// member's webhook URL, not just one member's own — is accepted here
// because only the queue consumer (never a tool, never a model-supplied
// argument) ever calls listSubscriptions, so no member's own tool call
// can read another member's webhook URL.
import { DurableObject } from "cloudflare:workers";
import type { EventType } from "./events";

export interface EventSubscription {
  subscriptionId: string;
  userId: string;
  eventTypes: EventType[];
  /** null: "interested" only — this subscriber has no webhook and relies
   * on list_recent_events to poll instead (this step's fallback for
   * clients the Events extension doesn't support yet). */
  webhookUrl: string | null;
  createdAt: number;
}

export class CompanyEvents extends DurableObject<Env> {
  /** One subscription per user: a second call from the same user replaces
   * their first subscription (same subscriptionId) instead of piling up
   * a duplicate that would get its own webhook POST for every event. */
  async subscribe(userId: string, eventTypes: EventType[], webhookUrl: string | null): Promise<EventSubscription> {
    const subscriptions = await this.allSubscriptions();
    const existingIndex = subscriptions.findIndex((s) => s.userId === userId);
    const subscription: EventSubscription = {
      subscriptionId: existingIndex >= 0 ? subscriptions[existingIndex].subscriptionId : crypto.randomUUID(),
      userId,
      eventTypes,
      webhookUrl,
      createdAt: Date.now(),
    };
    if (existingIndex >= 0) {
      subscriptions[existingIndex] = subscription;
    } else {
      subscriptions.push(subscription);
    }
    await this.ctx.storage.put("subscriptions", subscriptions);
    return subscription;
  }

  /** Removes the caller's own subscription only — userId always comes
   * from the verified tenant context (src/index.ts's getCaller()), never
   * from a tool argument, so a member can never remove someone else's. */
  async unsubscribe(userId: string): Promise<boolean> {
    const subscriptions = await this.allSubscriptions();
    const next = subscriptions.filter((s) => s.userId !== userId);
    const removed = next.length !== subscriptions.length;
    await this.ctx.storage.put("subscriptions", next);
    return removed;
  }

  /** Every subscription in the company, webhook URLs included. Called
   * only by the queue consumer (src/events.ts's deliverEvent), never
   * exposed to a tool — a member can see their own subscription through
   * mySubscription below, never anyone else's. */
  async listSubscriptions(): Promise<EventSubscription[]> {
    return this.allSubscriptions();
  }

  /** The caller's own subscription, for subscribe_to_events /
   * unsubscribe_from_events to report back without a member ever seeing
   * another member's webhook URL. */
  async mySubscription(userId: string): Promise<EventSubscription | null> {
    const subscriptions = await this.allSubscriptions();
    return subscriptions.find((s) => s.userId === userId) ?? null;
  }

  private async allSubscriptions(): Promise<EventSubscription[]> {
    return (await this.ctx.storage.get<EventSubscription[]>("subscriptions")) ?? [];
  }
}
