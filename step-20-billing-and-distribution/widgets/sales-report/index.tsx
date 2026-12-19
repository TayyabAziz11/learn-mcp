// Widget for get_report_status: one sales report run, as it stands now.
// It doesn't poll (that's task-status, shown when a report is started);
// asking for the status again in the chat shows a fresh one.
import { createRoot } from "react-dom/client";
import { ReportView, WidgetMessage, isReportResult } from "../shared/components";
import { useApp } from "../shared/use-app";

function SalesReport() {
  const { result } = useApp("SalesReport");
  if (!result) return <WidgetMessage kind="waiting">Waiting for the report…</WidgetMessage>;
  if (!isReportResult(result.structuredContent)) {
    return <WidgetMessage kind="error">{result.text ?? "Could not read the report."}</WidgetMessage>;
  }
  return <ReportView report={result.structuredContent} />;
}

createRoot(document.getElementById("root")!).render(<SalesReport />);
