// Stockroom Inventory's widget library. Every widget is a thin wrapper that
// reads one tool's structuredContent and renders it with these components,
// so the four screens share one look.
export { KpiCard, KpiRow, type KpiCardProps } from "./KpiCard";
export { DataTable, type Column, type DataTableProps } from "./DataTable";
export { Field, Form, type FieldProps, type FormProps } from "./Form";
export { WidgetMessage } from "./WidgetMessage";
export { StatusBadge } from "./StatusBadge";
export { ConfirmPanel, pendingFrom, useServerAction, type PendingConfirmation } from "./ConfirmPanel";
