// The dashboard's widget library. Every widget is a thin wrapper that reads
// one tool's structuredContent and renders it with these components, so the
// widgets share one look and the model can combine them freely.
export { KpiCard, KpiRow, type KpiCardProps } from "./KpiCard";
export { DataTable, type Column, type DataTableProps } from "./DataTable";
export { BarChart, foldBars, type Bar, type BarChartProps } from "./BarChart";
export { Field, Form, type FieldProps, type FormProps } from "./Form";
export { Progress } from "./Progress";
export {
  ReportView,
  isReportResult,
  REPORT_STATUS_LABEL,
  REPORT_TERMINAL,
  type ReportResult,
  type ReportStatus,
  type ReportSummary,
} from "./ReportView";
export { WidgetMessage } from "./WidgetMessage";
