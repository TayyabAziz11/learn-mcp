// Drives a real sign-up and OAuth authorization-code flow against this
// Worker's own endpoints, so tests exercise the exact code in auth.ts and
// index.ts — the same /oauth2/authorize → consent → token exchange a real
// MCP client goes through — rather than mocking any of it away.
import { SELF, env } from "cloudflare:test";
import { withTenantConnection } from "./db";

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

function cookieHeaderFrom(response: Response): string {
  // Workers' Headers only exposes one "set-cookie" via get(); getSetCookie()
  // returns each Set-Cookie line separately. We only need the names/values
  // for the next request's Cookie header, not the attributes.
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** The signed-in facts a test needs once a user is fully authorized. */
export interface AuthorizedUser {
  accessToken: string;
  userId: string;
  orgId: string;
}

/**
 * Signs up a brand-new user (creating their personal company, via auth.ts's
 * databaseHooks), registers a one-off OAuth client for it, and completes
 * the full /oauth2/authorize → consent → token exchange to get back a real
 * access token — exactly what Claude or ChatGPT receive after a user signs
 * in and approves the connector.
 */
export async function createAuthorizedUser(email: string): Promise<AuthorizedUser> {
  return createAuthorizedUserInOrg(email);
}

/**
 * Same flow as createAuthorizedUser, but when `memberOf` is given, the new
 * user is added as a member of that existing company (simulating an
 * invitation they've already accepted) and the OAuth token is minted for
 * THAT company rather than their own personal one — by setting
 * session.activeOrganizationId before the authorize/consent/token exchange
 * runs, exactly as auth.ts's customAccessTokenClaims reads it back. This is
 * the only way a test can get a token that speaks for a company the user
 * didn't create, since driving the real consent-page picker needs
 * client-side JS a test can't run.
 */
export async function createAuthorizedUserInOrg(
  email: string,
  memberOf?: { orgId: string; role: "admin" | "member" },
  // Lets a scope-gate test (src/scopes.test.ts) mint a token narrower than
  // this server's full set, to prove needsRead/needsWrite/needsAdmin
  // actually reject a token that never requested the scope a tool needs.
  // Every other test leaves this at the default: the full set, so it keeps
  // testing the database-backed role check it was written for instead of
  // getting stopped earlier by this separate, coarser gate.
  scope = "openid profile email read write admin",
): Promise<AuthorizedUser> {
  const base = env.BETTER_AUTH_URL;
  const password = "Password123!";
  // The Workers test runtime's SELF.fetch doesn't set a Host header the way
  // a real HTTP request would, but the MCP SDK's DNS-rebinding protection
  // requires one on every /mcp call. Set it explicitly on every request here.
  const host = new URL(base).host;

  const signUp = await SELF.fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, Host: host },
    body: JSON.stringify({ email, password, name: email }),
  });
  if (!signUp.ok) {
    throw new Error(`sign-up failed: ${signUp.status} ${await signUp.text()}`);
  }
  const { user } = (await signUp.json()) as { user: { id: string } };
  const cookie = cookieHeaderFrom(signUp);

  if (memberOf) {
    await addMembership(user.id, memberOf.orgId, memberOf.role);
    // Only one session exists at this point (the one sign-up just created),
    // so updating every session row for this user is unambiguous.
    await env.DB.prepare("UPDATE session SET activeOrganizationId = ? WHERE userId = ?")
      .bind(memberOf.orgId, user.id)
      .run();
  }

  const createClient = await SELF.fetch(`${base}/api/auth/oauth2/create-client`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie, Host: host },
    body: JSON.stringify({
      redirect_uris: [`${base}/test-callback`],
      client_name: `test-client-${crypto.randomUUID()}`,
      token_endpoint_auth_method: "none",
      // "native" (not "web") is what lets an http://localhost redirect URI
      // through: Better Auth only treats loopback hosts as exempt from the
      // https-only redirect URI rule for native app clients.
      application_type: "native",
    }),
  });
  if (!createClient.ok) {
    throw new Error(`client registration failed: ${createClient.status} ${await createClient.text()}`);
  }
  const { client_id: clientId } = (await createClient.json()) as { client_id: string };

  const { verifier, challenge } = await pkcePair();
  const authorizeQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: `${base}/test-callback`,
    scope,
    resource: `${base}/mcp`,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "test-state",
  });
  const authorize = await SELF.fetch(`${base}/api/auth/oauth2/authorize?${authorizeQuery}`, {
    headers: { Cookie: cookie, Host: host },
    redirect: "manual",
  });
  const consentUrl = new URL(authorize.headers.get("Location")!, base);
  if (consentUrl.pathname !== "/consent") {
    throw new Error(`expected a redirect to /consent, got ${consentUrl.pathname}`);
  }

  const consent = await SELF.fetch(`${base}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie, Host: host },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
  });
  if (!consent.ok) {
    throw new Error(`consent failed: ${consent.status} ${await consent.text()}`);
  }
  const { url: callbackUrl } = (await consent.json()) as { url: string };
  const code = new URL(callbackUrl).searchParams.get("code");
  if (!code) {
    throw new Error(`no authorization code in callback url: ${callbackUrl}`);
  }

  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: `${base}/test-callback`,
    client_id: clientId,
    code_verifier: verifier,
  });
  const token = await SELF.fetch(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, Host: host },
    body: tokenBody,
  });
  if (!token.ok) {
    throw new Error(`token exchange failed: ${token.status} ${await token.text()}`);
  }
  const { access_token: accessToken } = (await token.json()) as { access_token: string };

  if (memberOf) {
    return { accessToken, userId: user.id, orgId: memberOf.orgId };
  }

  const membership = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
    .bind(user.id)
    .first<{ organizationId: string }>();
  if (!membership) {
    throw new Error(`no membership row created for user ${user.id}`);
  }

  // Step 20: a new company starts on Free, where one sales report is the
  // whole month's allowance. The tests from earlier steps test reports,
  // imports and members, not billing, so their companies start on Team,
  // the most generous plan. The billing tests call setTestPlan themselves.
  await setTestPlan(membership.organizationId, "team");

  return { accessToken, userId: user.id, orgId: membership.organizationId };
}

/** Puts a test company on a plan directly in Neon, as if Stripe's webhook
 * had already confirmed it. Takes effect on the company's next tool call:
 * it has no usage object yet, so the gate reads the plan from Neon then. */
export async function setTestPlan(orgId: string, planId: "free" | "pro" | "team"): Promise<void> {
  await withTenantConnection(env.DATABASE_URL, orgId, (client) =>
    client.query(
      `INSERT INTO company_plans (org_id, plan_id, status) VALUES ($1, $2, 'active')
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active', updated_at = now()`,
      [orgId, planId],
    ),
  );
}

/** Removes a user's membership row, simulating an admin removing them from
 * the company — their existing access token stays otherwise valid. */
export async function removeMembership(userId: string, orgId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .run();
}

/** Adds a second membership row for an already-signed-up user, simulating
 * an invitation they've already accepted — so a test can exercise a
 * two-person (or two-company) company without driving the real invite/
 * accept-invitation browser flow, which needs client-side JS a test can't
 * run. The user's own access token is unaffected: which company it speaks
 * for is decided once, at the time it was minted (see
 * createAuthorizedUser), never by which memberships exist afterwards. */
export async function addMembership(userId: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}
