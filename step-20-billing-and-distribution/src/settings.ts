// Per-company settings (step 7, prompt 5): currency, fiscal year start and
// sales threshold, stored in Neon under the same row-level security as
// every other business table (db/migrations/0008_company_settings.sql) and
// cached in Workers KV under tenantKey(ctx, "settings") so a read doesn't
// need a database round trip every time. The cache is cleared on write, not
// just overwritten, so a read right after an update always goes to the
// database rather than returning a stale copy from a slightly-off-sync put.
import type { Client } from "pg";

export interface CompanySettings {
  currency: string;
  fiscalYearStart: string; // "MM-DD"
  salesThreshold: number;
}

const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: "01-01",
  salesThreshold: 0,
};

export async function getCompanySettingsFromDb(client: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await client.query<{
    currency: string;
    fiscal_year_start: string;
    sales_threshold: string;
  }>("SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = $1", [orgId]);
  const row = rows[0];
  if (!row) return DEFAULT_SETTINGS;
  return {
    currency: row.currency,
    fiscalYearStart: row.fiscal_year_start,
    salesThreshold: Number(row.sales_threshold),
  };
}

export async function updateCompanySettingsInDb(
  client: Client,
  orgId: string,
  patch: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const current = await getCompanySettingsFromDb(client, orgId);
  // A plain {...current, ...patch} spread would overwrite a field with
  // `undefined` whenever the caller omitted it (an omitted Zod-optional
  // input arrives here as an explicit `undefined` property, not a missing
  // one), so merge field by field with `??` instead.
  const next: CompanySettings = {
    currency: patch.currency ?? current.currency,
    fiscalYearStart: patch.fiscalYearStart ?? current.fiscalYearStart,
    salesThreshold: patch.salesThreshold ?? current.salesThreshold,
  };
  await client.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start = EXCLUDED.fiscal_year_start,
       sales_threshold = EXCLUDED.sales_threshold,
       updated_at = now()`,
    [orgId, next.currency, next.fiscalYearStart, next.salesThreshold],
  );
  return next;
}
