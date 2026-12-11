// Step 12: bulk_import_orders / get_import_status, and the queue consumer
// that does the actual writing. The tool (src/index.ts) only parses the
// CSV's shape, records the import, and queues the rows — all of that has
// to answer in seconds. Everything that can only be known at write time
// (does this product exist, is the quantity sane, is the caller still
// allowed to import) happens here, in the consumer, running later and in
// the background.
import type { Client } from "pg";
import type { TenantEnvelope } from "./tenant";

export const CSV_HEADER =
  "customer_name,customer_email,customer_city,customer_phone,product_name,quantity,unit_price,order_date";
const CSV_COLUMNS = CSV_HEADER.split(",");

/** Kept well under the model's context budget — this step's practice
 * question 8. A real upload-sized CSV needs the file-uploads extension
 * the README notes, not a bigger limit here. */
export const MAX_CSV_CHARS = 200_000;
export const MAX_IMPORT_ROWS = 2000;

export class CsvValidationError extends Error {}

/** One row, still as raw strings — quantity/unitPrice/orderDate are
 * validated and parsed later, in the consumer, not here. Parsing here is
 * only ever a structural check (right number of columns), matching the
 * split this step's README asks for: the tool checks the header and
 * size, the consumer validates the rows themselves. */
export interface RawImportRow {
  rowNumber: number;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  customerPhone: string;
  productName: string;
  quantity: string;
  unitPrice: string;
  orderDate: string;
}

/** A minimal RFC 4180 field splitter: handles quoted fields, embedded
 * commas and doubled quotes ("") inside a quoted field, which a plain
 * `line.split(",")` would mangle. Good enough for the CSVs a spreadsheet
 * export produces; not a full parser (no embedded newlines inside a
 * quoted field, since this step reads the CSV one line at a time). */
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
}

/** Checks the header and size limits, and splits the body into rows with
 * the right number of columns — nothing more. Thrown as
 * CsvValidationError, a caller mistake the tool reports as a 400, not a
 * server bug. */
export function parseImportCsv(csvText: string): RawImportRow[] {
  if (csvText.length > MAX_CSV_CHARS) {
    throw new CsvValidationError(
      `CSV is too large (${csvText.length} characters, limit ${MAX_CSV_CHARS}). Split it into smaller files for now — a future step will support uploading large files directly instead of pasting them into the call.`,
    );
  }
  const lines = csvText.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    throw new CsvValidationError("CSV is empty.");
  }
  const header = lines[0].trim();
  if (header !== CSV_HEADER) {
    throw new CsvValidationError(`CSV header must be exactly:\n${CSV_HEADER}\n\ngot:\n${header}`);
  }
  const rowLines = lines.slice(1);
  if (rowLines.length === 0) {
    throw new CsvValidationError("CSV has a header but no data rows.");
  }
  if (rowLines.length > MAX_IMPORT_ROWS) {
    throw new CsvValidationError(`CSV has ${rowLines.length} rows, over the limit of ${MAX_IMPORT_ROWS} per import.`);
  }
  return rowLines.map((line, index) => {
    const fields = splitCsvLine(line);
    if (fields.length !== CSV_COLUMNS.length) {
      throw new CsvValidationError(
        `Row ${index + 1} has ${fields.length} column(s), expected ${CSV_COLUMNS.length}: "${line}"`,
      );
    }
    const [customerName, customerEmail, customerCity, customerPhone, productName, quantity, unitPrice, orderDate] =
      fields;
    return {
      rowNumber: index + 1,
      customerName: customerName.trim(),
      customerEmail: customerEmail.trim(),
      customerCity: customerCity.trim(),
      customerPhone: customerPhone.trim(),
      productName: productName.trim(),
      quantity: quantity.trim(),
      unitPrice: unitPrice.trim(),
      orderDate: orderDate.trim(),
    };
  });
}

/** Splits rows into fixed-size batches, each becoming one queue message —
 * one message per batch of rows, not one message per row, so a 2000-row
 * import is a few dozen messages rather than thousands (this step's
 * README, prompt 4). */
export function batchRows<T>(rows: T[], batchSize: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    batches.push(rows.slice(i, i + batchSize));
  }
  return batches;
}

export const IMPORT_BATCH_SIZE = 50;

/** The shape of every message on the learn-mcp-step-17-order-imports
 * queue (and, forwarded unchanged, its dead-letter queue). Carries the
 * step 7 tenant envelope, never a bare orgId/userId the model could have
 * supplied — see AGENTS.md's "Background work" rule. */
export interface ImportBatchMessage {
  envelope: TenantEnvelope;
  importId: string;
  rows: RawImportRow[];
}

interface ValidatedRow {
  rowNumber: number;
  customerName: string;
  customerEmail: string;
  customerCity: string;
  customerPhone: string;
  productName: string;
  quantity: number;
  unitPrice: string | null;
  orderDate: string | null;
}

/** Validates one row's actual values — the part that only the consumer
 * does (the tool only checked the CSV's shape). Returns a failure reason
 * string, or null if the row is well-formed enough to attempt. This never
 * touches the database: product/customer lookups happen afterward, inside
 * the transaction, since they need a live connection. */
function validateRowValues(row: RawImportRow): { row: ValidatedRow } | { reason: string } {
  if (!row.customerName) return { reason: "customer_name is required" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.customerEmail)) {
    return { reason: `invalid customer_email: "${row.customerEmail}"` };
  }
  if (!row.customerCity) return { reason: "customer_city is required" };
  if (!row.customerPhone) return { reason: "customer_phone is required" };
  if (!row.productName) return { reason: "product_name is required" };
  const quantity = Number(row.quantity);
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return { reason: `invalid quantity: "${row.quantity}" (must be a positive whole number)` };
  }
  let unitPrice: string | null = null;
  if (row.unitPrice) {
    const parsed = Number(row.unitPrice);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { reason: `invalid unit_price: "${row.unitPrice}" (must be a positive number)` };
    }
    unitPrice = parsed.toFixed(2);
  }
  let orderDate: string | null = null;
  if (row.orderDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.orderDate) || Number.isNaN(Date.parse(row.orderDate))) {
      return { reason: `invalid order_date: "${row.orderDate}" (must be YYYY-MM-DD)` };
    }
    orderDate = row.orderDate;
  }
  return {
    row: {
      rowNumber: row.rowNumber,
      customerName: row.customerName,
      customerEmail: row.customerEmail,
      customerCity: row.customerCity,
      customerPhone: row.customerPhone,
      productName: row.productName,
      quantity,
      unitPrice,
      orderDate,
    },
  };
}

/** Records one row's outcome. Upserted on (org_id, import_id, row_number)
 * so a redelivered message overwrites the same row with the same outcome
 * instead of being counted twice — this is what makes get_import_status's
 * counts correct even though Queues delivers at least once, not exactly
 * once (this step's practice question 1). */
async function recordRowOutcome(
  client: Client,
  orgId: string,
  importId: string,
  rowNumber: number,
  status: "done" | "failed",
  reason: string | null,
): Promise<void> {
  await client.query(
    `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, import_id, row_number) DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason`,
    [orgId, importId, rowNumber, status, reason],
  );
}

/** Marks the import finished once every row has an outcome recorded.
 * Safe to call after every batch, including redundantly: it only ever
 * reads the row count, and the UPDATE is a no-op once status is already
 * "done" or "refused". */
async function maybeFinishImport(client: Client, orgId: string, importId: string): Promise<void> {
  const { rows } = await client.query<{ total_rows: number; processed: string }>(
    `SELECT i.total_rows, COUNT(r.row_number) AS processed
     FROM imports i LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
     WHERE i.org_id = $1 AND i.import_id = $2
     GROUP BY i.total_rows`,
    [orgId, importId],
  );
  const row = rows[0];
  if (row && Number(row.processed) >= row.total_rows) {
    await client.query(
      `UPDATE imports SET status = 'done', finished_at = now() WHERE org_id = $1 AND import_id = $2 AND status = 'processing'`,
      [orgId, importId],
    );
  }
}

/** Looks up a customer by email, inserting a new one if this is the first
 * time this import (or any earlier order) has seen that email. Existing
 * customers are never overwritten by an import row's name/city/phone —
 * an import is additive, not a correction tool. */
async function upsertCustomer(
  client: Client,
  orgId: string,
  row: ValidatedRow,
): Promise<string> {
  const existing = await client.query<{ customer_id: string }>(
    "SELECT customer_id FROM customers WHERE org_id = $1 AND email = $2",
    [orgId, row.customerEmail],
  );
  if (existing.rowCount && existing.rowCount > 0) {
    return existing.rows[0].customer_id;
  }
  const inserted = await client.query<{ customer_id: string }>(
    `INSERT INTO customers (org_id, name, email, city, phone) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, email) DO UPDATE SET email = EXCLUDED.email
     RETURNING customer_id`,
    [orgId, row.customerName, row.customerEmail, row.customerCity, row.customerPhone],
  );
  return inserted.rows[0].customer_id;
}

/** Processes one message's worth of rows (already known to belong to an
 * import this caller is still allowed to run — see processImportBatch
 * below) inside a single transaction, one row at a time so one row's
 * failure never rolls back another row's success. */
async function processRows(
  client: Client,
  orgId: string,
  importId: string,
  rows: RawImportRow[],
): Promise<void> {
  for (const raw of rows) {
    const validated = validateRowValues(raw);
    if ("reason" in validated) {
      await recordRowOutcome(client, orgId, importId, raw.rowNumber, "failed", validated.reason);
      continue;
    }
    const row = validated.row;
    // The order id is derived from the import id and row number, never
    // random — so redelivering the same message twice always computes
    // the same id, and the INSERT below's ON CONFLICT DO NOTHING makes
    // the second delivery a no-op instead of a duplicate order (this
    // step's practice question 1).
    const orderId = `imp:${importId}:${row.rowNumber}`;
    const product = await client.query<{ product_id: string; price: string }>(
      "SELECT product_id, price FROM products WHERE org_id = $1 AND name = $2",
      [orgId, row.productName],
    );
    if (product.rowCount === 0) {
      await recordRowOutcome(
        client,
        orgId,
        importId,
        row.rowNumber,
        "failed",
        `no such product in your catalog: "${row.productName}"`,
      );
      continue;
    }
    const customerId = await upsertCustomer(client, orgId, row);
    const unitPrice = row.unitPrice ?? product.rows[0].price;
    const orderDate = row.orderDate ?? new Date().toISOString().slice(0, 10);
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId, orderId, customerId, orderDate],
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, 1, $3, $4, $5)
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [orgId, orderId, product.rows[0].product_id, row.quantity, unitPrice],
    );
    await recordRowOutcome(client, orgId, importId, row.rowNumber, "done", null);
  }
  await maybeFinishImport(client, orgId, importId);
}

/** Marks every row in a refused import's batch as failed with the refusal
 * reason, and the import itself as "refused" — called once per batch that
 * discovers the refusal (see the consumer in src/index.ts), harmless to
 * call more than once since both writes are no-ops past the first. */
export async function refuseImportRows(
  client: Client,
  orgId: string,
  importId: string,
  rowNumbers: number[],
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now()
     WHERE org_id = $1 AND import_id = $2 AND status = 'processing'`,
    [orgId, importId, reason],
  );
  for (const rowNumber of rowNumbers) {
    await recordRowOutcome(client, orgId, importId, rowNumber, "failed", reason);
  }
}

export { processRows as processImportRows };

/** Marks every row in a dead-lettered batch failed, because its message
 * ran out of retries — called by the DLQ consumer in src/index.ts. Without
 * this, an import whose batch keeps failing (this step's practice
 * question 3) would sit at "processing" forever: a dead-letter queue with
 * no consumer of its own just holds messages for four days and then drops
 * them, silently, which this step's README calls out by name. */
export async function markBatchDeadLettered(
  client: Client,
  orgId: string,
  importId: string,
  rowNumbers: number[],
): Promise<void> {
  for (const rowNumber of rowNumbers) {
    await recordRowOutcome(
      client,
      orgId,
      importId,
      rowNumber,
      "failed",
      "this batch ran out of retries and was moved to the dead-letter queue",
    );
  }
  await maybeFinishImport(client, orgId, importId);
}

export interface ImportStatus {
  importId: string;
  status: "processing" | "done" | "refused";
  refusedReason: string | null;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  failures: Array<{ rowNumber: number; reason: string }>;
}

const MAX_FAILURES_SHOWN = 20;

/** Reads back one import's progress for get_import_status — only for
 * imports the signed-in user started, scoped to their own company by RLS
 * either way. Keeps the response small: a capped sample of failures, with
 * a count of how many more there are. */
export async function getImportStatus(
  client: Client,
  orgId: string,
  userId: string,
  importId: string,
): Promise<ImportStatus | null> {
  const importRow = await client.query<{
    status: "processing" | "done" | "refused";
    refused_reason: string | null;
    total_rows: number;
  }>(
    "SELECT status, refused_reason, total_rows FROM imports WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3",
    [orgId, importId, userId],
  );
  const imp = importRow.rows[0];
  if (!imp) return null;
  const counts = await client.query<{ status: "done" | "failed"; count: string }>(
    "SELECT status, COUNT(*) AS count FROM import_rows WHERE org_id = $1 AND import_id = $2 GROUP BY status",
    [orgId, importId],
  );
  const rowsDone = Number(counts.rows.find((r) => r.status === "done")?.count ?? 0);
  const rowsFailed = Number(counts.rows.find((r) => r.status === "failed")?.count ?? 0);
  const failureRows = await client.query<{ row_number: number; reason: string }>(
    `SELECT row_number, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     ORDER BY row_number ASC LIMIT $3`,
    [orgId, importId, MAX_FAILURES_SHOWN],
  );
  return {
    importId,
    status: imp.status,
    refusedReason: imp.refused_reason,
    totalRows: imp.total_rows,
    rowsDone,
    rowsFailed,
    failures: failureRows.rows.map((r) => ({ rowNumber: r.row_number, reason: r.reason })),
  };
}
