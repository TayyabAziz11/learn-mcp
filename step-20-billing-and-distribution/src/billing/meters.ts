// What each tool call costs against the company's monthly plan, charged by
// the gate in src/billing/usage.ts before the tool runs.
//
// Every tools/call costs one "call", except the two tools a company needs
// when it has hit a limit: seeing its plan, and upgrading it. The three
// tools that call Workers AI for an embedding also cost one "AI call".
//
// Reports and imported rows are not charged here: a report or a large
// import may first ask the user to confirm, and the confirming call is the
// one that should count. Those tools charge their own meter with
// chargeWork, at the moment the work is actually started.
import type { UsageCost } from "../company-usage";

const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);

const AI_TOOLS = new Set(["find_products", "search_sales_policy", "add_policy_document"]);

export function costOfToolCall(toolName: string): UsageCost {
  if (FREE_TOOLS.has(toolName)) return {};
  return AI_TOOLS.has(toolName) ? { calls: 1, aiCalls: 1 } : { calls: 1 };
}

export const METER_LABELS = {
  calls: "tool calls",
  aiCalls: "AI searches",
  reports: "sales reports",
  importRows: "imported rows",
} as const;
