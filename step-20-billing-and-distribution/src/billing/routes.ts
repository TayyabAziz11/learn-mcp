// The browser side of billing, outside the chat (book lesson 20.15: no
// screen in the chat holds a checkout):
//   GET  /billing          your companies, their plans, and buttons for admins
//   POST /billing/checkout  start a Stripe Checkout session for one company
//   POST /billing/portal    open Stripe's customer portal for one company
//
// All three use the browser's Better Auth session cookie, never the
// connector's OAuth token. The company in a POST is one the user picked on
// this page, and startCheckout/startPortal re-check in D1 that the user is
// an admin of it right now before anything happens.
import { auth } from "../auth";
import { getCompanyPlan } from "../billing-queries";
import { escapeHtml, page } from "../pages";
import { forBilling } from "../tenant-router";
import { billingPageUrl, startCheckout, startPortal, type PaidPlanId } from "./checkout";

interface Membership {
  organizationId: string;
  name: string;
  role: string;
}

async function signedInUserId(request: Request): Promise<string | null> {
  const session = await auth.api.getSession({ headers: request.headers });
  return session?.user.id ?? null;
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location } });
}

function billingRedirect(env: Env, message: string): Response {
  const url = new URL(billingPageUrl(env));
  url.searchParams.set("message", message);
  return redirect(url.toString());
}

/** A POST must come from this Worker's own pages. The session cookie is
 * already SameSite=Lax, so another site's form can't send it; this check
 * makes that explicit instead of relying on a cookie default. */
function sameOrigin(request: Request, env: Env): boolean {
  return request.headers.get("Origin") === new URL(env.BETTER_AUTH_URL).origin;
}

function signInForm(): string {
  return `
  <h1>Stockroom billing</h1>
  <p>Sign in with the account you use for Stockroom to see your company's plan.</p>
  <form id="form">
    <label>Email<input type="email" name="email" required autocomplete="email"></label>
    <label>Password<input type="password" name="password" required autocomplete="current-password"></label>
    <button type="submit">Sign in</button>
  </form>
  <p id="error" class="error" hidden></p>
  <script>
    document.getElementById("form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(event.target);
      const res = await fetch("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email: data.get("email"), password: data.get("password") }),
      });
      if (res.ok) { location.reload(); return; }
      const errorEl = document.getElementById("error");
      errorEl.textContent = "Sign in failed. Check your email and password.";
      errorEl.hidden = false;
    });
  </script>`;
}

function planButtons(orgId: string, paying: boolean, hasCustomer: boolean): string {
  const id = escapeHtml(orgId);
  // A company that already pays gets no Upgrade buttons: a second checkout
  // would start a second subscription. It changes plan in the portal.
  const upgrade = (planId: PaidPlanId, label: string) =>
    paying
      ? ""
      : `<form method="post" action="/billing/checkout" style="display:inline">
           <input type="hidden" name="org" value="${id}"><input type="hidden" name="plan" value="${planId}">
           <button type="submit">${label}</button></form>`;
  const manage = hasCustomer
    ? `<form method="post" action="/billing/portal" style="display:inline">
         <input type="hidden" name="org" value="${id}"><button type="submit">${paying ? "Change or cancel plan" : "Manage billing"}</button></form>`
    : "";
  return `<div class="row">${upgrade("pro", "Upgrade to Pro ($29/month)")}${upgrade("team", "Upgrade to Team ($99/month)")}${manage}</div>`;
}

export async function billingPage(request: Request, env: Env, url: URL): Promise<Response> {
  const userId = await signedInUserId(request);
  if (!userId) return page("Billing", signInForm());

  const { results } = await env.DB.prepare(
    `SELECT m.organizationId AS organizationId, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ? ORDER BY m.createdAt`,
  )
    .bind(userId)
    .all<Membership>();

  const notice = url.searchParams.get("checkout") === "success"
    ? "Thanks. Your plan changes as soon as Stripe confirms the payment, usually within a few seconds. Refresh this page to see it."
    : url.searchParams.get("checkout") === "canceled"
      ? "Checkout was canceled. Nothing was charged."
      : url.searchParams.get("message");

  const sections: string[] = [];
  for (const membership of results) {
    const plan = await forBilling({ env, orgId: membership.organizationId }, (client) =>
      getCompanyPlan(client, membership.organizationId),
    );
    const isAdmin = membership.role === "admin";
    sections.push(`
  <div class="scopes">
    <strong>${escapeHtml(membership.name)}</strong><br>
    Plan: ${escapeHtml(plan.name)}${plan.status === "active" ? "" : ` (${escapeHtml(plan.status.replace("_", " "))})`}<br>
    This month: up to ${plan.limits.monthlyCalls.toLocaleString("en-US")} tool calls,
    ${plan.limits.monthlyAiCalls.toLocaleString("en-US")} AI searches,
    ${plan.limits.monthlyReports.toLocaleString("en-US")} sales reports,
    ${plan.limits.monthlyImportRows.toLocaleString("en-US")} imported rows; ${plan.limits.maxMembers} members.
    ${isAdmin ? planButtons(membership.organizationId, plan.planId !== "free" && plan.status !== "canceled", plan.stripeCustomerId !== null) : "<p>Ask an admin of this company to change its plan.</p>"}
  </div>`);
  }

  return page(
    "Billing",
    `
  <h1>Stockroom billing</h1>
  ${notice ? `<p>${escapeHtml(notice)}</p>` : ""}
  <p>Payment happens on Stripe's own page. Stockroom never sees your card details.</p>
  ${sections.join("\n") || "<p>You don't belong to any company yet.</p>"}`,
  );
}

async function readForm(request: Request): Promise<{ org: string; plan: string }> {
  const form = await request.formData();
  return { org: String(form.get("org") ?? ""), plan: String(form.get("plan") ?? "") };
}

export async function billingCheckout(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST" || !sameOrigin(request, env)) {
    return new Response("Not allowed.", { status: 403 });
  }
  const userId = await signedInUserId(request);
  if (!userId) return redirect(billingPageUrl(env));
  const { org, plan } = await readForm(request);
  if (plan !== "pro" && plan !== "team") return billingRedirect(env, "Pick the Pro or Team plan.");
  try {
    const result = await startCheckout(env, { orgId: org, userId, planId: plan });
    if (result.ok) return redirect(result.url);
    // Already paying (the page may be stale, or Neon hasn't heard from
    // Stripe yet): send the admin to the portal instead of a new checkout.
    if (result.alreadyPaying) {
      const portal = await startPortal(env, { orgId: org, userId });
      if (portal.ok) return redirect(portal.url);
    }
    return billingRedirect(env, result.reason);
  } catch (err) {
    console.error("Checkout could not start:", err);
    return billingRedirect(env, "Checkout couldn't start. Nothing was charged. Try again in a minute.");
  }
}

export async function billingPortal(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST" || !sameOrigin(request, env)) {
    return new Response("Not allowed.", { status: 403 });
  }
  const userId = await signedInUserId(request);
  if (!userId) return redirect(billingPageUrl(env));
  const { org } = await readForm(request);
  try {
    const result = await startPortal(env, { orgId: org, userId });
    return result.ok ? redirect(result.url) : billingRedirect(env, result.reason);
  } catch {
    // Most often: the customer portal hasn't been set up in Stripe's
    // dashboard yet (Settings > Billing > Customer portal).
    return billingRedirect(env, "Stripe's customer portal isn't available yet. Try again later.");
  }
}
