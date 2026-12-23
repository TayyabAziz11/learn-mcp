// Per-company settings: currency, the purchase-order approval threshold and
// how often a waiting order sends a reminder. Stored in Neon under the same
// row-level security as every business table (company_settings). Read
// straight from Neon, not cached in KV: the threshold decides whether an
// order needs a manager, so it must never be a minute stale (NOTES.md,
// "Extras left out").
import type { Client } from "pg";

export interface CompanySettings {
  /** ISO 4217 code, e.g. "USD". */
  currency: string;
  /** Purchase orders with a total above this need a manager's approval. */
  approvalThreshold: number;
  /** Hours between reminders while an order waits for approval or delivery. */
  reminderIntervalHours: number;
}

export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  approvalThreshold: 500,
  reminderIntervalHours: 24,
};

export async function getCompanySettingsFromDb(client: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await client.query<{
    currency: string;
    approval_threshold: string;
    reminder_interval_hours: number;
  }>(
    "SELECT currency, approval_threshold, reminder_interval_hours FROM company_settings WHERE org_id = $1",
    [orgId],
  );
  const row = rows[0];
  if (!row) return DEFAULT_SETTINGS;
  return {
    currency: row.currency,
    // numeric comes back from pg as a string, to keep its precision.
    approvalThreshold: Number(row.approval_threshold),
    reminderIntervalHours: row.reminder_interval_hours,
  };
}

export async function updateCompanySettingsInDb(
  client: Client,
  orgId: string,
  patch: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const current = await getCompanySettingsFromDb(client, orgId);
  // Field by field with ??, not a spread: an omitted optional input arrives
  // as an explicit undefined, which a spread would copy over the current value.
  const next: CompanySettings = {
    currency: patch.currency ?? current.currency,
    approvalThreshold: patch.approvalThreshold ?? current.approvalThreshold,
    reminderIntervalHours: patch.reminderIntervalHours ?? current.reminderIntervalHours,
  };
  await client.query(
    `INSERT INTO company_settings (org_id, currency, approval_threshold, reminder_interval_hours, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       approval_threshold = EXCLUDED.approval_threshold,
       reminder_interval_hours = EXCLUDED.reminder_interval_hours,
       updated_at = now()`,
    [orgId, next.currency, next.approvalThreshold, next.reminderIntervalHours],
  );
  return next;
}
