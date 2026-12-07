// The two browser-facing pages Better Auth's OAuth provider requires an
// application to supply itself (see auth.ts's mcp() config): there is no
// built-in hosted sign-in or consent UI. Both are deliberately plain HTML
// with a little inline JavaScript — this is teaching code, and the OAuth
// mechanics matter far more here than the styling.
//
// Both pages work the same way: Better Auth redirects the browser here
// with the pending authorization request signed into the query string.
// Each page calls one of Better Auth's own endpoints with the browser's
// session cookie, then follows the redirect it's given back into the
// OAuth flow. Neither page ever touches tokens directly.
import { googleSignInEnabled } from "./auth";

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string,
  );
}

// Both pages below are plain GET routes anyone can hit directly with any
// query string they like — not only via a Better Auth redirect — and both
// embed that query string inside an inline <script> block via
// JSON.stringify. Plain JSON.stringify does not escape "/", so a query
// string containing the literal text "</script>" closes the script tag
// early and lets arbitrary markup/script run (an XSS). Escaping "<" to
// "<" keeps the JSON valid while making that breakout impossible.
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 4rem auto; padding: 0 1rem; color: #1a1a1a; }
    h1 { font-size: 1.25rem; }
    label { display: block; margin-top: 1rem; font-size: 0.9rem; }
    input { width: 100%; padding: 0.5rem; margin-top: 0.25rem; box-sizing: border-box; font-size: 1rem; }
    button { margin-top: 1.5rem; padding: 0.6rem 1.2rem; font-size: 1rem; cursor: pointer; }
    .row { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
    .error { color: #b00020; margin-top: 1rem; font-size: 0.9rem; }
    .scopes { background: #f4f4f4; padding: 0.75rem; border-radius: 6px; margin-top: 1rem; font-size: 0.9rem; }
    .divider { display: flex; align-items: center; gap: 0.75rem; margin: 1.5rem 0; color: #888; font-size: 0.85rem; }
    .divider::before, .divider::after { content: ""; flex: 1; border-top: 1px solid #ddd; }
    .google-button { width: 100%; margin-top: 0; }
  </style>
</head>
<body>
${body}
</body>
</html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

// GET /sign-in?<the oauth-provider's signed authorization query>
// Better Auth redirects here whenever the browser has no session (or the
// client requested the "login" prompt). The query string it attaches is
// the original /oauth2/authorize request, re-signed with an expiry — we
// never read or modify it, only carry it forward unchanged once sign-in
// succeeds, by sending the browser straight back to /oauth2/authorize
// with that same query string. Better Auth then re-verifies it, finds the
// new session, and either shows consent or issues the authorization code.
//
// Google sign-in (only shown when googleSignInEnabled, i.e. auth.ts found
// both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET) works differently: we POST
// to Better Auth's own /api/auth/sign-in/social, which hands back a Google
// consent URL rather than completing sign-in itself. The browser navigates
// there, Google redirects back to Better Auth's own
// /api/auth/callback/google (never seen by this file), and only then does
// Better Auth redirect the browser to the callbackURL we passed it —
// /api/auth/oauth2/authorize with the exact same resumeQuery used by the
// email/password path below, so both paths resume the same pending
// authorization request.
export function signInPage(url: URL): Response {
  const resumeQuery = url.search;
  return page(
    "Sign in",
    `
  <h1>Sign in to Stockroom</h1>
  <p id="intro">An application is requesting access to your account.</p>
  ${
    googleSignInEnabled
      ? `<button id="google" class="google-button" type="button">Continue with Google</button>
  <div class="divider">or</div>`
      : ""
  }
  <form id="form">
    <label>Email<input type="email" name="email" required autocomplete="email"></label>
    <label>Password<input type="password" name="password" required autocomplete="current-password"></label>
    <div class="row">
      <button type="submit" data-mode="sign-in">Sign in</button>
      <button type="submit" data-mode="sign-up">Create account</button>
    </div>
  </form>
  <p id="error" class="error" hidden></p>
  <script>
    const form = document.getElementById("form");
    const errorEl = document.getElementById("error");
    const resumeQuery = ${jsonForScript(resumeQuery)};
    const resumeCallbackURL = "/api/auth/oauth2/authorize" + resumeQuery;

    function showError(message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }

    async function submit(mode) {
      errorEl.hidden = true;
      const data = new FormData(form);
      const path = mode === "sign-up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const body = { email: data.get("email"), password: data.get("password") };
      if (mode === "sign-up") body.name = data.get("email");
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const problem = await res.json().catch(() => ({}));
        showError(problem.message || "Sign in failed. Check your email and password.");
        return;
      }
      // The session cookie is now set. Resuming at /oauth2/authorize with
      // the exact same (still-signed) query lets Better Auth continue the
      // authorization request it paused to send us here.
      window.location.href = resumeCallbackURL;
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const mode = event.submitter?.dataset.mode ?? "sign-in";
      submit(mode).catch((err) => showError(String(err)));
    });

    const googleButton = document.getElementById("google");
    if (googleButton) {
      googleButton.addEventListener("click", () => {
        errorEl.hidden = true;
        fetch("/api/auth/sign-in/social", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ provider: "google", callbackURL: resumeCallbackURL }),
        })
          .then((res) => res.json().catch(() => ({})).then((result) => ({ res, result })))
          .then(({ res, result }) => {
            if (!res.ok || !result.url) {
              showError(result.message || "Could not start Google sign-in.");
              return;
            }
            // Better Auth's own /api/auth/callback/google handles the rest
            // of the flow and redirects back to resumeCallbackURL itself.
            window.location.href = result.url;
          })
          .catch((err) => showError(String(err)));
      });
    }
  </script>
`,
  );
}

// GET /consent?client_id=...&scope=...&claims=...&<signed carry-forward params>
// Better Auth redirects here once the user has a session but hasn't yet
// approved this client's requested scopes. The whole query string is the
// same signed, carry-forward blob described above for /sign-in — not a
// single param named "oauth_query" — so it's read from the request's raw
// query string (never reconstructed, since the signature covers the exact
// encoding Better Auth sent) and posted back as the `oauth_query` body
// field of POST /api/auth/oauth2/consent, with the browser's session
// cookie, to record the decision and complete the authorization request.
export function consentPage(url: URL): Response {
  const clientId = url.searchParams.get("client_id") ?? "";
  const scope = url.searchParams.get("scope") ?? "";
  const oauthQuery = url.search.slice(1);
  const scopes = scope.split(" ").filter(Boolean);
  return page(
    "Authorize access",
    `
  <h1>Authorize this application</h1>
  <p>Client <strong>${escapeHtml(clientId)}</strong> is requesting:</p>
  <div class="scopes">${scopes.length ? scopes.map((s) => escapeHtml(s)).join(", ") : "(no scopes requested)"}</div>
  <div class="row">
    <button id="allow">Allow</button>
    <button id="deny">Deny</button>
  </div>
  <p id="error" class="error" hidden></p>
  <script>
    const errorEl = document.getElementById("error");
    const oauthQuery = ${jsonForScript(oauthQuery)};

    async function decide(accept) {
      errorEl.hidden = true;
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ accept, oauth_query: oauthQuery }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || !result.url) {
        errorEl.textContent = result.message || "Could not record your decision.";
        errorEl.hidden = false;
        return;
      }
      window.location.href = result.url;
    }

    document.getElementById("allow").addEventListener("click", () => decide(true));
    document.getElementById("deny").addEventListener("click", () => decide(false));
  </script>
`,
  );
}
