// Any table of rows: the orders table, a business question's answer, a
// draft's lines. Columns say how to format each value, so callers never
// format cells themselves.
import type { ReactNode } from "react";
import { formatValue, type ValueFormat } from "../format";

export interface Column<Row> {
  key: string;
  label: string;
  format?: ValueFormat;
  /** Overrides the default cell, for values that aren't a plain field. */
  render?: (row: Row) => ReactNode;
}

export interface DataTableProps<Row> {
  title?: string;
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row, index: number) => string;
  emptyText?: string;
  /** Shown as a "Load more" button while more rows exist. */
  onLoadMore?: () => void;
  loadingMore?: boolean;
}

const NUMERIC: ReadonlySet<ValueFormat> = new Set(["money", "count"]);

export function DataTable<Row extends object>({
  title,
  columns,
  rows,
  rowKey,
  emptyText = "No rows.",
  onLoadMore,
  loadingMore = false,
}: DataTableProps<Row>) {
  return (
    <div>
      {title && <p className="widget-title">{title}</p>}
      {rows.length === 0 ? (
        <p className="muted">{emptyText}</p>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} className={c.format && NUMERIC.has(c.format) ? "num" : undefined}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={rowKey(row, i)}>
                {columns.map((c) => (
                  <td key={c.key} className={c.format && NUMERIC.has(c.format) ? "num" : undefined}>
                    {c.render
                      ? c.render(row)
                      : formatValue((row as Record<string, unknown>)[c.key], c.format ?? "text")}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {onLoadMore && (
        <div style={{ marginTop: 10, textAlign: "center" }}>
          <button className="btn" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </div>
  );
}
