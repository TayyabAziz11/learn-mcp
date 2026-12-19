// Step 10, prompt 5: per-company playbook settings — sales targets, product
// terms and sign-off steps — stored in Neon under the same row-level
// security as every other business table (db/migrations/0011_company_playbooks.sql)
// and rendered into the company-playbook skill (src/skills.ts) as quoted
// data, never as instructions. Cached in Workers KV the same way
// company_settings is (src/settings.ts): cleared on write, not overwritten,
// so a read right after an update always goes to the database.
import type { Client } from "pg";

export interface CompanyPlaybook {
  salesTargets: string;
  productTerms: string;
  signOffSteps: string;
}

const EMPTY_PLAYBOOK: CompanyPlaybook = {
  salesTargets: "",
  productTerms: "",
  signOffSteps: "",
};

export async function getCompanyPlaybookFromDb(client: Client, orgId: string): Promise<CompanyPlaybook> {
  const { rows } = await client.query<{
    sales_targets: string;
    product_terms: string;
    sign_off_steps: string;
  }>("SELECT sales_targets, product_terms, sign_off_steps FROM company_playbooks WHERE org_id = $1", [orgId]);
  const row = rows[0];
  if (!row) return EMPTY_PLAYBOOK;
  return {
    salesTargets: row.sales_targets,
    productTerms: row.product_terms,
    signOffSteps: row.sign_off_steps,
  };
}

export async function updateCompanyPlaybookInDb(
  client: Client,
  orgId: string,
  patch: Partial<CompanyPlaybook>,
): Promise<CompanyPlaybook> {
  const current = await getCompanyPlaybookFromDb(client, orgId);
  // Field-by-field with `??`, not a plain spread — an omitted Zod-optional
  // input arrives here as an explicit `undefined` property, which a spread
  // would use to overwrite a field the caller never meant to touch.
  const next: CompanyPlaybook = {
    salesTargets: patch.salesTargets ?? current.salesTargets,
    productTerms: patch.productTerms ?? current.productTerms,
    signOffSteps: patch.signOffSteps ?? current.signOffSteps,
  };
  await client.query(
    `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets = EXCLUDED.sales_targets,
       product_terms = EXCLUDED.product_terms,
       sign_off_steps = EXCLUDED.sign_off_steps,
       updated_at = now()`,
    [orgId, next.salesTargets, next.productTerms, next.signOffSteps],
  );
  return next;
}
