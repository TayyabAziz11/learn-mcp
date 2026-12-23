// Per-user state the stateless /mcp handler can't hold: one Durable Object
// per user and company, reached only by its tenant-scoped name
// (tenantObjectName(caller) -> "org:<orgId>:user:<userId>", src/tenant.ts),
// built from the verified token, never from a tool argument. Each object
// handles its requests one at a time, so its reads and writes are strongly
// consistent (book lesson 17.4).
//
// It holds two things Workers KV is too eventually consistent for:
// - an exact per-user rate limit;
// - the person's purchase-order draft (NOTES.md, "Purchase-order draft"):
//   which supplier and how many of which SKUs, nothing more. Names and
//   costs are read from Neon when the draft is shown, so a draft never
//   holds a stale price, and the draft holds no business record: it
//   becomes one only when submitted, as a purchase order in Neon.
import { DurableObject } from "cloudflare:workers";

export interface PoDraft {
  /** Stays the same until the draft is submitted or cleared; the order
   * made from it records this, so submitting the same draft twice (a
   * retry, a double click) makes one order. */
  draftId: string;
  supplierName: string;
  lines: Array<{ sku: string; quantity: number }>;
  updatedAt: string;
}

/** At most this many products on one draft, so a draft (and the order
 * made from it) stays small enough to read and approve. */
export const MAX_DRAFT_LINES = 50;

export type DraftChange =
  | { ok: true; draft: PoDraft }
  | { ok: false; reason: string };

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until a slot frees up. Only meaningful when allowed is false. */
  retryAfterSeconds: number;
}

/** At most 20 write calls per user per minute. */
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;

export class UserState extends DurableObject<Env> {
  /** Call once at the start of every write tool. A sliding one-minute
   * window of call times; because the object handles one request at a
   * time, two calls at the same moment can't both pass on a stale count. */
  async checkRateLimit(): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = now - RATE_WINDOW_MS;
    const timestamps = (await this.ctx.storage.get<number[]>("callTimestamps")) ?? [];
    const recent = timestamps.filter((t) => t > windowStart);

    if (recent.length >= RATE_LIMIT) {
      await this.ctx.storage.put("callTimestamps", recent);
      const oldest = Math.min(...recent);
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000));
      return { allowed: false, limit: RATE_LIMIT, remaining: 0, retryAfterSeconds };
    }

    recent.push(now);
    await this.ctx.storage.put("callTimestamps", recent);
    return { allowed: true, limit: RATE_LIMIT, remaining: RATE_LIMIT - recent.length, retryAfterSeconds: 0 };
  }

  async getDraft(): Promise<PoDraft | null> {
    return (await this.ctx.storage.get<PoDraft>("poDraft")) ?? null;
  }

  /**
   * Sets each line's quantity (adding the SKU if it's new). A draft is for
   * one supplier, because an order goes to one supplier: lines for another
   * supplier are refused until this draft is submitted or cleared. The
   * caller has already checked every SKU exists in the company.
   */
  async setDraftLines(supplierName: string, lines: Array<{ sku: string; quantity: number }>): Promise<DraftChange> {
    const current = await this.getDraft();
    if (current && current.supplierName.toLowerCase() !== supplierName.toLowerCase()) {
      return {
        ok: false,
        reason: `Your draft is for ${current.supplierName}. Submit it or clear it before starting one for ${supplierName}.`,
      };
    }
    const draft: PoDraft = current ?? { draftId: crypto.randomUUID(), supplierName, lines: [], updatedAt: "" };
    for (const line of lines) {
      const existing = draft.lines.find((l) => l.sku.toLowerCase() === line.sku.toLowerCase());
      if (existing) existing.quantity = line.quantity;
      else draft.lines.push({ ...line });
    }
    if (draft.lines.length > MAX_DRAFT_LINES) {
      return { ok: false, reason: `A draft can hold at most ${MAX_DRAFT_LINES} products. Submit this one first.` };
    }
    draft.updatedAt = new Date().toISOString();
    await this.ctx.storage.put("poDraft", draft);
    return { ok: true, draft };
  }

  async removeDraftLine(sku: string): Promise<DraftChange> {
    const draft = await this.getDraft();
    if (!draft) return { ok: false, reason: "You have no purchase-order draft." };
    const lines = draft.lines.filter((l) => l.sku.toLowerCase() !== sku.toLowerCase());
    if (lines.length === draft.lines.length) return { ok: false, reason: `${sku} isn't on your draft.` };
    const next = { ...draft, lines, updatedAt: new Date().toISOString() };
    await this.ctx.storage.put("poDraft", next);
    return { ok: true, draft: next };
  }

  /** Clears the draft, but only the one the caller meant: after a submit
   * that made an order from draft X, a newer draft Y is left alone. */
  async clearDraft(draftId?: string): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft || (draftId && draft.draftId !== draftId)) return false;
    await this.ctx.storage.delete("poDraft");
    return true;
  }
}
