// Widget for get_my_plan: the company's plan and this month's usage. It
// sells nothing and takes no payment: "Manage plan" only asks the host to
// open the billing page in the browser, where Stripe takes over (book
// lesson 20.15). The plan itself only ever changes through Stripe's webhook.
import { createRoot } from "react-dom/client";
import { Progress, WidgetMessage } from "../shared/components";
import { formatDate } from "../shared/format";
import { useApp } from "../shared/use-app";

interface Meter {
  meter: string;
  label: string;
  used: number;
  limit: number;
}

interface MyPlanResult {
  plan: { name: string; status: "active" | "past_due" | "canceled"; priceCents: number };
  meters: Meter[];
  resetsOn: string;
  billingUrl: string;
}

function isMyPlanResult(value: unknown): value is MyPlanResult {
  return !!value && typeof value === "object" && "plan" in value && "meters" in value && "billingUrl" in value;
}

const STATUS_TEXT: Record<MyPlanResult["plan"]["status"], string> = {
  active: "active",
  past_due: "payment overdue: update the card on the billing page",
  canceled: "canceled: back on the Free limits",
};

function PlanUsage() {
  const { app, result } = useApp("PlanUsage");
  if (!result) return <WidgetMessage kind="waiting">Waiting for your plan…</WidgetMessage>;
  if (!isMyPlanResult(result.structuredContent)) {
    return <WidgetMessage kind="error">{result.text ?? "Could not read your plan."}</WidgetMessage>;
  }
  const { plan, meters, resetsOn, billingUrl } = result.structuredContent;
  const price = plan.priceCents === 0 ? "free" : `$${(plan.priceCents / 100).toFixed(0)} a month`;
  return (
    <div>
      <p className="widget-title">
        {plan.name} plan ({price})
      </p>
      <p className="muted">Status: {STATUS_TEXT[plan.status]}</p>
      {meters.map((m) => (
        <div key={m.meter} style={{ marginTop: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>{m.label}</span>
            <span className="muted">
              {m.used.toLocaleString()} of {m.limit.toLocaleString()}
            </span>
          </div>
          <Progress fraction={m.limit > 0 ? m.used / m.limit : 1} />
        </div>
      ))}
      <p className="muted" style={{ marginTop: 10 }}>
        Monthly usage resets on {formatDate(resetsOn)}.
      </p>
      <button
        className="btn"
        disabled={!app}
        // The sandbox blocks window.open; openLink asks the host to open
        // the page outside the chat.
        onClick={() => app?.openLink({ url: billingUrl })}
      >
        Manage plan
      </button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsage />);
