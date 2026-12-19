// Widget for background work the user wants to watch:
// - generate_sales_report (a Workflow run, step 13): polls
//   get_report_status until the run ends, then shows the report.
// - get_import_status (a queued bulk import, step 12): rows done and
//   failed, polled until the import finishes.
// It polls ordinary tools because app.callServerTool can't reach the Tasks
// protocol's own tasks/get.
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { DataTable, Progress, ReportView, REPORT_TERMINAL, WidgetMessage, isReportResult, type ReportResult } from "../shared/components";
import { formatCount } from "../shared/format";
import { useApp } from "../shared/use-app";

interface ImportResult {
  importId: string;
  status: "processing" | "done" | "refused";
  refusedReason: string | null;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  finished: boolean;
  failures: { rowNumber: number; reason: string }[];
}

function isImportResult(value: unknown): value is ImportResult {
  return !!value && typeof value === "object" && typeof (value as ImportResult).importId === "string";
}

type Tracked = { kind: "report"; data: ReportResult } | { kind: "import"; data: ImportResult };

const POLL_MS = 3000;

function ImportView({ data }: { data: ImportResult }) {
  const handled = data.rowsDone + data.rowsFailed;
  return (
    <div>
      <div className="row-between">
        <strong>Order import</strong>
        <span className="muted">
          {data.status === "refused" ? "Refused" : data.finished ? "Finished" : "Processing"}
        </span>
      </div>
      {!data.finished && <Progress fraction={data.totalRows ? handled / data.totalRows : undefined} />}
      <p className="tabular" style={{ margin: "0 0 10px" }}>
        {formatCount(data.rowsDone)} imported · {formatCount(data.rowsFailed)} failed · {formatCount(data.totalRows)} rows
      </p>
      {data.refusedReason && <WidgetMessage kind="error">{data.refusedReason}</WidgetMessage>}
      {data.failures.length > 0 && (
        <DataTable
          title="Failed rows"
          columns={[
            { key: "rowNumber", label: "Row", format: "count" },
            { key: "reason", label: "Reason" },
          ]}
          rows={data.failures.slice(0, 20)}
          rowKey={(f) => String(f.rowNumber)}
        />
      )}
    </div>
  );
}

function TaskStatus() {
  const { app, result } = useApp("TaskStatus");
  const [tracked, setTracked] = useState<Tracked | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Take the model's result, then keep polling the matching status tool
  // until the work reaches a final state.
  useEffect(() => {
    if (!result) return;
    const value = result.structuredContent;
    if (isReportResult(value)) setTracked({ kind: "report", data: value });
    else if (isImportResult(value)) setTracked({ kind: "import", data: value });
    else setError(result.text ?? "Could not read the task's status.");
  }, [result]);

  const finished =
    !tracked || (tracked.kind === "report" ? REPORT_TERMINAL.has(tracked.data.status) : tracked.data.finished);
  const trackedId = tracked ? (tracked.kind === "report" ? tracked.data.reportId : tracked.data.importId) : null;

  useEffect(() => {
    if (!app || !tracked || finished) return;
    const timer = setTimeout(async () => {
      try {
        const response =
          tracked.kind === "report"
            ? await app.callServerTool({ name: "get_report_status", arguments: { reportId: tracked.data.reportId } })
            : await app.callServerTool({ name: "get_import_status", arguments: { importId: tracked.data.importId } });
        const value = response.structuredContent;
        if (tracked.kind === "report" && isReportResult(value)) setTracked({ kind: "report", data: value });
        else if (tracked.kind === "import" && isImportResult(value)) setTracked({ kind: "import", data: value });
        else setError("Could not read the task's status.");
      } catch {
        setError("Could not reach the server to check progress.");
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, tracked, trackedId, finished]);

  if (error) return <WidgetMessage kind="error">{error}</WidgetMessage>;
  if (!tracked) return <WidgetMessage kind="waiting">Starting…</WidgetMessage>;
  return tracked.kind === "report" ? <ReportView report={tracked.data} /> : <ImportView data={tracked.data} />;
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
