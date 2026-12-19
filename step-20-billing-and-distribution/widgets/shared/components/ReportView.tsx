// A sales report run by the Workflow (step 13): its status line, a
// progress bar while it runs, and the finished totals as three charts.
import { formatMonth } from "../format";
import { BarChart } from "./BarChart";
import { Progress } from "./Progress";

export type ReportStatus =
  | "running"
  | "waiting_confirmation"
  | "waiting_approval"
  | "published"
  | "refused"
  | "cancelled"
  | "failed";

export interface ReportSummary {
  byMonth: { label: string; revenue: number }[];
  byProduct: { label: string; revenue: number }[];
  byCustomer: { label: string; revenue: number }[];
}

export interface ReportResult {
  reportId: string;
  year: number;
  status: ReportStatus;
  refusedReason: string | null;
  summary: ReportSummary | null;
}

export const REPORT_STATUS_LABEL: Record<ReportStatus, string> = {
  running: "Running",
  waiting_confirmation: "Waiting for your confirmation",
  waiting_approval: "Waiting for admin approval",
  published: "Published",
  refused: "Refused",
  cancelled: "Cancelled",
  failed: "Failed",
};

export const REPORT_TERMINAL: ReadonlySet<ReportStatus> = new Set(["published", "refused", "cancelled", "failed"]);

export function isReportResult(value: unknown): value is ReportResult {
  return !!value && typeof value === "object" && typeof (value as ReportResult).reportId === "string";
}

const toBars = (rows: { label: string; revenue: number }[], label: (raw: string) => string = (raw) => raw) =>
  rows.map((r) => ({ key: r.label, label: label(r.label), value: r.revenue }));

export function ReportView({ report }: { report: ReportResult }) {
  const running = !REPORT_TERMINAL.has(report.status);
  return (
    <div>
      <div className="row-between">
        <strong>Sales report {report.year}</strong>
        <span className={report.status === "published" ? "" : "muted"}>{REPORT_STATUS_LABEL[report.status]}</span>
      </div>
      {running && <Progress />}
      {report.refusedReason && <p className="error-text">{report.refusedReason}</p>}
      {report.summary && (
        <div className="stack">
          <BarChart title="By month" bars={toBars(report.summary.byMonth, formatMonth)} format="money" maxBars={24} />
          <BarChart title="Top products" bars={toBars(report.summary.byProduct)} format="money" maxBars={5} />
          <BarChart title="Top customers" bars={toBars(report.summary.byCustomer)} format="money" maxBars={5} />
        </div>
      )}
    </div>
  );
}
