// Step 11: per-user state that the stateless /mcp handler can't hold. A
// Durable Object is one named instance of this class per key — every
// request for the same name reaches the same running object, with its own
// private storage, so reads and writes against it are strongly consistent
// (book lesson 17.4). Two kinds of state live here:
//   - a draft order, built up over several add_to_draft calls before
//     submit_draft turns it into a real Neon order (src/orders.ts);
//   - two exact per-user rate limits (write tools, and separately the
//     read-only tools that call Workers AI for an embedding — search_sales_policy,
//     find_products — step 16 prompt 6's "rate limits where they are
//     missing"), which Workers KV is too eventually-consistent to enforce
//     (two parallel reads could both see the same stale count and both let
//     the call through).
//
// The object is always reached by its tenant-scoped name
// (tenantObjectName(caller) -> "org:<orgId>:user:<userId>", src/tenant.ts),
// built only from the verified token in getCaller() — never from a tool
// argument, so a model could never type another user's ID and reach their
// draft or rate-limit headroom (AGENTS.md's multi-tenancy rules, and this
// step's practice question 2).
import { DurableObject } from "cloudflare:workers";

export interface DraftLineItem {
  productId: string;
  quantity: number;
}

export interface Draft {
  draftId: string;
  customerId: string | null;
  lineItems: DraftLineItem[];
  updatedAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until a slot frees up. Only meaningful when allowed is false. */
  retryAfterSeconds: number;
}

// Stockroom's ask: "an exact per-user rate limit" of 20 write calls/minute.
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
// search_sales_policy and find_products are read-only but each call is a
// Workers AI embedding request — real cost and real latency per call, so
// they get their own, separate budget rather than sharing the write
// limit's headroom (or having none at all, SECURITY.md risk #9). Looser
// than the write limit: there's no data-integrity reason to cap these as
// tightly, only a cost one.
const EMBEDDING_RATE_LIMIT = 60;
// "clears a draft left untouched for a day" (prompt 6 / practice question 3).
const DRAFT_STALE_MS = 24 * 60 * 60 * 1000;

export class UserState extends DurableObject<Env> {
  /** Adds or increases a line item in this user's draft, creating the
   * draft (and its own draftId, used later for submit_draft's idempotency
   * key) if none exists yet. Setting customerId again on a later call
   * simply replaces it — the draft always reflects the most recent
   * customer the user named. */
  async addToDraft(customerId: string | null, item: DraftLineItem): Promise<Draft> {
    const draft = await this.getOrCreateDraft();
    if (customerId) draft.customerId = customerId;
    const existingLine = draft.lineItems.find((line) => line.productId === item.productId);
    if (existingLine) {
      existingLine.quantity += item.quantity;
    } else {
      draft.lineItems.push(item);
    }
    draft.updatedAt = Date.now();
    await this.saveDraft(draft);
    return draft;
  }

  /** Returns the current draft, or null if nothing has been added yet (or
   * it was already submitted/cleared). Read-only: does not touch the
   * alarm, so just looking at a draft never resets its 24-hour clock. */
  async viewDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
  }

  /** Call once at the start of every write tool. Each Durable Object
   * handles the requests it receives one at a time (book lesson 17.4 /
   * this step's practice question 8), so two calls that land "at the same
   * moment" from this same user's perspective still read and write this
   * sliding window one after another — never both squeezing through on a
   * stale count the way two parallel reads of a Workers KV counter could
   * (this step's practice question 1). */
  async checkRateLimit(): Promise<RateLimitResult> {
    return this.checkWindowedLimit("callTimestamps", RATE_LIMIT, RATE_WINDOW_MS);
  }

  /** Same sliding-window algorithm as checkRateLimit, its own storage key
   * and budget so the two never share headroom. */
  async checkEmbeddingRateLimit(): Promise<RateLimitResult> {
    return this.checkWindowedLimit("embeddingCallTimestamps", EMBEDDING_RATE_LIMIT, RATE_WINDOW_MS);
  }

  private async checkWindowedLimit(storageKey: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = now - windowMs;
    const timestamps = (await this.ctx.storage.get<number[]>(storageKey)) ?? [];
    const recent = timestamps.filter((t) => t > windowStart);

    if (recent.length >= limit) {
      await this.ctx.storage.put(storageKey, recent);
      const oldest = Math.min(...recent);
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, limit, remaining: 0, retryAfterSeconds };
    }

    recent.push(now);
    await this.ctx.storage.put(storageKey, recent);
    return { allowed: true, limit, remaining: limit - recent.length, retryAfterSeconds: 0 };
  }

  private async getOrCreateDraft(): Promise<Draft> {
    const existing = await this.ctx.storage.get<Draft>("draft");
    if (existing) return existing;
    const fresh: Draft = {
      draftId: crypto.randomUUID(),
      customerId: null,
      lineItems: [],
      updatedAt: Date.now(),
    };
    await this.saveDraft(fresh);
    return fresh;
  }

  private async saveDraft(draft: Draft): Promise<void> {
    await this.ctx.storage.put("draft", draft);
    // Reset on every touch, so "left untouched for a day" means a day
    // since the *last* add_to_draft call, not a day since the draft was
    // first started.
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_STALE_MS);
  }

  /** The object's own clean-up timer (this step's practice question 3): no
   * external cron lists Durable Objects and deletes old ones (there is no
   * such listing API) — each object is responsible for expiring its own
   * stale state. If nothing touches this object again after the alarm
   * fires, it simply sits idle; Durable Objects aren't billed for sitting
   * unused, only for the requests and storage they actually use. */
  async alarm(): Promise<void> {
    await this.ctx.storage.delete("draft");
  }
}
