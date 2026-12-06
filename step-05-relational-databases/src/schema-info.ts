// Backs the describe_schema tool. Reads the live schema from Postgres's
// own information_schema catalog (not a hardcoded description), so it
// always matches whatever the migrations have actually created — only
// the fixed, known list of business tables below is ever named, never
// anything derived from user input.
import type { Client } from "pg";

const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

export interface TableColumn {
  name: string;
  dataType: string;
  nullable: boolean;
}

export interface ForeignKey {
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface TableDescription {
  table: string;
  columns: TableColumn[];
  primaryKey: string[];
  foreignKeys: ForeignKey[];
  rowCount: number;
}

export async function describeSchema(client: Client, orgId: string): Promise<TableDescription[]> {
  const [columns, primaryKeys, foreignKeys, rowCounts] = await Promise.all([
    client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1)
       ORDER BY table_name, ordinal_position`,
      [BUSINESS_TABLES],
    ),
    client.query<{ table_name: string; column_name: string }>(
      `SELECT tc.table_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public'
         AND tc.table_name = ANY($1)
       ORDER BY tc.table_name, kcu.ordinal_position`,
      [BUSINESS_TABLES],
    ),
    // Postgres has no catalog view that pairs a foreign key's own columns
    // with the columns they reference positionally — key_column_usage and
    // constraint_column_usage each list their side's columns, but nothing
    // ties kcu's 1st column to ccu's 1st column (as opposed to its 2nd).
    // pg_constraint's conkey/confkey arrays do carry that positional
    // pairing, via unnest(...) WITH ORDINALITY joined on ordinal position,
    // which is what this query uses instead of the two information_schema
    // views — joining those directly produces every (from, to) pairing for
    // a multi-column key, not just the matching ones.
    client.query<{ table_name: string; column_name: string; to_table: string; to_column: string }>(
      `SELECT
         con.conrelid::regclass::text AS table_name,
         from_col.attname AS column_name,
         con.confrelid::regclass::text AS to_table,
         to_col.attname AS to_column
       FROM pg_constraint con
       JOIN unnest(con.conkey) WITH ORDINALITY AS from_key(attnum, ord) ON true
       JOIN unnest(con.confkey) WITH ORDINALITY AS to_key(attnum, ord) ON to_key.ord = from_key.ord
       JOIN pg_attribute from_col ON from_col.attrelid = con.conrelid AND from_col.attnum = from_key.attnum
       JOIN pg_attribute to_col ON to_col.attrelid = con.confrelid AND to_col.attnum = to_key.attnum
       WHERE con.contype = 'f' AND con.connamespace = 'public'::regnamespace
         AND con.conrelid::regclass::text = ANY($1)
       ORDER BY table_name, from_key.ord`,
      [BUSINESS_TABLES],
    ),
    // Table names here are a fixed, hardcoded list, never user input, so
    // this UNION ALL is safe despite not being parameterized per-table.
    client.query<{ table_name: string; rows: string }>(
      `SELECT 'categories' AS table_name, count(*) AS rows FROM categories WHERE org_id = $1
       UNION ALL SELECT 'products', count(*) FROM products WHERE org_id = $1
       UNION ALL SELECT 'customers', count(*) FROM customers WHERE org_id = $1
       UNION ALL SELECT 'orders', count(*) FROM orders WHERE org_id = $1
       UNION ALL SELECT 'order_items', count(*) FROM order_items WHERE org_id = $1`,
      [orgId],
    ),
  ]);

  return BUSINESS_TABLES.map((table) => ({
    table,
    columns: columns.rows
      .filter((row) => row.table_name === table)
      .map((row) => ({
        name: row.column_name,
        dataType: row.data_type,
        nullable: row.is_nullable === "YES",
      })),
    primaryKey: primaryKeys.rows
      .filter((row) => row.table_name === table)
      .map((row) => row.column_name),
    foreignKeys: foreignKeys.rows
      .filter((row) => row.table_name === table)
      .map((row) => ({ fromColumn: row.column_name, toTable: row.to_table, toColumn: row.to_column })),
    rowCount: Number(rowCounts.rows.find((row) => row.table_name === table)?.rows ?? 0),
  }));
}
