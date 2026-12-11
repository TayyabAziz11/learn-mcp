// Widget for generate_sales_report. Shows a task's progress and, once it
// completes, the finished report — the same data get_report_status/tasks/get
// expose, just polled from inside the widget instead of the model re-calling
// a tool. Polls get_report_status (not the Tasks protocol's own tasks/get:
// app.callServerTool only reaches ordinary MCP tools) every few seconds
// until the status is terminal.
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { App } from "../shared/ext-apps-shim";
import { formatMoney } from "../shared/format";

type ReportStatus = "running" | "waiting_confirmation" | "waiting_approval" | "published" | "refused" | "cancelled" | "failed";

interface ReportSummary {
  byMonth: { label: string; revenue: number }[];
  byProduct: { label: string; revenue: number }[];
  byCustomer: { label: string; revenue: number }[];
}

interface ReportResult {
  reportId: string;
  year: number;
  status: ReportStatus;
  refusedReason: string | null;
  summary: ReportSummary | null;
}

function isReportResult(value: unknown): value is ReportResult {
  return !!value && typeof value === "object" && typeof (value as ReportResult).reportId === "string";
}

const STATUS_LABEL: Record<ReportStatus, string> = {
  running: "Running",
  waiting_confirmation: "Waiting for your confirmation",
  waiting_approval: "Waiting for admin approval",
  published: "Published",
  refused: "Refused",
  cancelled: "Cancelled",
  failed: "Failed",
};

const TERMINAL: ReadonlySet<ReportStatus> = new Set(["published", "refused", "cancelled", "failed"]);
const POLL_MS = 3000;

function TopList({ title, rows }: { title: string; rows: { label: string; revenue: number }[] }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <p className="muted" style={{ margin: "0 0 4px" }}>
        {title}
      </p>
      {rows.slice(0, 5).map((row) => (
        <div key={row.label} style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
          <span>{row.label}</span>
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatMoney(String(row.revenue))}</span>
        </div>
      ))}
    </div>
  );
}

function TaskStatus() {
  const [report, setReport] = useState<ReportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const instance = new App({ name: "TaskStatus", version: "0.1.0" }, {}, { autoResize: true });
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async (reportId: string) => {
      try {
        const response = await instance.callServerTool({ name: "get_report_status", arguments: { reportId } });
        if (response.isError) {
          setError("Could not read the report's status.");
          return;
        }
        const result = response.structuredContent;
        if (!isReportResult(result)) return;
        setReport(result);
        setError(null);
        if (!TERMINAL.has(result.status)) {
          timer = setTimeout(() => poll(reportId), POLL_MS);
        }
      } catch {
        setError("Could not reach the server to check progress.");
      }
    };

    instance.ontoolresult = ({ structuredContent }) => {
      if (!isReportResult(structuredContent)) {
        setError("Could not read the report result.");
        return;
      }
      setReport(structuredContent);
      setError(null);
      if (!TERMINAL.has(structuredContent.status)) {
        timer = setTimeout(() => poll(structuredContent.reportId), POLL_MS);
      }
    };

    const applyTheme = () => {
      const theme = instance.getHostContext()?.theme;
      document.documentElement.classList.toggle("dark", theme === "dark");
    };
    instance.onhostcontextchanged = applyTheme;
    instance.connect().then(applyTheme);

    return () => {
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (error) return <p className="error-text">{error}</p>;
  if (!report) return <p className="muted">Starting the report…</p>;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 10 }}>
        <strong>Report {report.year}</strong>
        <span className={report.status === "published" ? "" : "muted"}>{STATUS_LABEL[report.status]}</span>
      </div>
      {!TERMINAL.has(report.status) && (
        <div style={{ background: "var(--row-hover)", borderRadius: 4, height: 6, marginBottom: 12, overflow: "hidden" }}>
          <div style={{ width: "40%", background: "var(--accent)", borderRadius: 4, height: 6 }} />
        </div>
      )}
      {report.refusedReason && <p className="error-text">{report.refusedReason}</p>}
      {report.summary && (
        <>
          <TopList title="Top products" rows={report.summary.byProduct} />
          <TopList title="Top customers" rows={report.summary.byCustomer} />
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
