// Better Auth, configured as this server's OAuth authorization server.
// Created once at module scope (the `cloudflare:workers` import gives
// direct access to this Worker's bindings, so there's no need to thread
// `env` through a per-request AsyncLocalStorage just for auth, the way the
// notes tools do for KV).
//
// Plugins:
//   - jwt(): required by mcp() so access tokens are signed JWTs (needed for
//     requireMcpAuth to verify them locally against the JWKS, with no
//     database round trip per request). Its own /token route and
//     set-auth-jwt header are disabled: we only want it for MCP tokens.
//   - organization(): every user belongs to a company (a "tenant"), with a
//     role of "member" or "admin". creatorRole is set to "admin" so this
//     step never produces Better Auth's default "owner" role, matching the
//     two roles this step's README asks for. Users can't create further
//     organizations themselves (allowUserToCreateOrganization: false) — the
//     only org a user gets is the personal one created for them below.
//   - mcp(): the OAuth 2.1 provider itself (do not also add oauthProvider()).
//     Binds issued tokens to this server's /mcp resource, and embeds the
//     signed-in user's organization id as a custom "orgId" claim so /mcp
//     never has to trust a client-supplied company. The user's ROLE is
//     deliberately left out of the token: a tool handler always re-reads it
//     fresh from the membership table (see getCallerContext in index.ts), so
//     a demotion or removal takes effect on the user's very next call
//     instead of waiting for the token to expire.
//   - cimd(): Client ID Metadata Documents, the spec's preferred client
//     registration method. Needs a Workers-safe fetch transport (CIMD's own
//     Node transport doesn't run here) — see cimd-transport.ts.
//
// socialProviders.google (below — a core config option, not a plugin): lets
// a user sign in with their Google account instead of email/password. Only
// registered when both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set, so
// a learner who hasn't created a Google OAuth client yet still gets a
// working email/password flow with no startup failure. A Google sign-in
// creates the user's personal company exactly like email sign-up does (the
// same databaseHooks below run for every new user regardless of provider) —
// the sign-in method never affects tenancy.
import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResourceWorkers } from "./cimd-transport";

function personalOrgSlug(userId: string): string {
  return `personal-${userId}`.toLowerCase();
}

// `env` here comes from the `cloudflare:workers` module, which only has
// real bindings when this code runs inside the Worker. Better Auth's own
// CLI (`npx auth generate`, used below to produce the D1 migration) loads
// this same file through a bundler that stubs that module out instead of
// leaving the binding unset, so `env.BETTER_AUTH_URL` there is not always
// `undefined` — it can come back as the literal string "undefined". A
// plain `??` fallback doesn't catch that, so check the value is actually
// a usable URL instead of just checking it's present.
function resolveBaseURL(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  try {
    new URL(value);
    return value;
  } catch {
    return fallback;
  }
}

const baseURL = resolveBaseURL(env.BETTER_AUTH_URL, "http://localhost:8787");
// Better Auth's CLI (npx auth generate) needs some string here to build the
// schema, but never signs anything with it. A random-per-process fallback
// was tried here first, but the deployed Workers runtime rejects any
// module-scope call that generates randomness (error 10021,
// https://developers.cloudflare.com/workers/observability/errors/#validation-errors-10021)
// — betterAuth({...}) below is built once at module scope, so `secret` has
// to be ready before any request handler runs, which rules out deferring
// the randomness into one. So the fallback is this fixed, named placeholder
// instead: a missing secret must still never fail open (a predictable
// *signing* secret would let anyone forge tokens), so index.ts's fetch
// handler checks for this exact value on every request and refuses to
// serve any of them when it's still in place, rather than silently signing
// with it.
export const MISSING_BETTER_AUTH_SECRET = "unset-better-auth-secret-placeholder";
const secret = env.BETTER_AUTH_SECRET || MISSING_BETTER_AUTH_SECRET;

// The canonical MCP resource identifier, bound into every issued access
// token. Exported so index.ts can pass the exact same value to
// requireMcpAuth — otherwise it defaults to the server's base URL, not
// this /mcp suffix, and the 401 challenge points at the wrong protected
// resource metadata document.
export const mcpResource = `${baseURL}/mcp`;

// Both must be set for Google sign-in to be offered; a partially-set pair
// (e.g. an id with no secret) is treated the same as neither being set,
// rather than being passed on to Better Auth to fail on at request time.
const googleClientId = env.GOOGLE_CLIENT_ID;
const googleClientSecret = env.GOOGLE_CLIENT_SECRET;
export const googleSignInEnabled = Boolean(googleClientId && googleClientSecret);

export const auth = betterAuth({
  baseURL,
  secret,
  database: env.DB,
  // The simplest sign-in method a learner can test end to end locally,
  // with no third-party provider to register. Google sign-in (below) is
  // optional; enterprise SSO is this step's optional Prompt 9.
  emailAndPassword: {
    enabled: true,
  },
  ...(googleSignInEnabled
    ? {
        socialProviders: {
          google: {
            clientId: googleClientId as string,
            clientSecret: googleClientSecret as string,
          },
        },
      }
    : {}),
  databaseHooks: {
    user: {
      create: {
        // A first sign-in creates the user's personal company. The
        // server-side form of createOrganization (no session headers)
        // lets us pass userId directly, since there's no session yet
        // mid-signup.
        after: async (user) => {
          await auth.api.createOrganization({
            body: {
              name: `${user.name || user.email}'s company`,
              slug: personalOrgSlug(user.id),
              userId: user.id,
            },
          });
        },
      },
    },
  },
  plugins: [
    jwt({
      disableSettingJwtHeader: true,
      disabledPaths: ["/token"],
    }),
    organization({
      creatorRole: "admin",
      allowUserToCreateOrganization: false,
    }),
    mcp({
      resource: mcpResource,
      loginPage: "/sign-in",
      consentPage: "/consent",
      customAccessTokenClaims: async ({ user }) => {
        if (!user) return {};
        // A user who belongs to more than one company picks which one this
        // connection speaks for on the consent page (src/pages.ts), which
        // calls Better Auth's own /organization/set-active with the
        // browser's session — that write lands in session.activeOrganizationId,
        // not on the user record, so the most recently updated session is
        // read directly here rather than passed into this callback (Better
        // Auth doesn't hand the session to customAccessTokenClaims, only
        // the user). A user who has never picked one (a single-company user,
        // or one who authorized before this step existed) falls back to
        // their oldest membership, same as before.
        const activeSession = await env.DB.prepare(
          `SELECT activeOrganizationId FROM session
           WHERE userId = ? AND activeOrganizationId IS NOT NULL
           ORDER BY updatedAt DESC LIMIT 1`,
        )
          .bind(user.id)
          .first<{ activeOrganizationId: string }>();
        let orgId = activeSession?.activeOrganizationId;
        if (orgId) {
          // The picked company might not be a live membership any more
          // (removed between picking and the token being minted) — don't
          // trust a stale session value.
          const stillMember = await env.DB.prepare(
            "SELECT 1 FROM member WHERE userId = ? AND organizationId = ?",
          )
            .bind(user.id, orgId)
            .first();
          if (!stillMember) orgId = undefined;
        }
        if (!orgId) {
          const membership = await env.DB.prepare(
            "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
          )
            .bind(user.id)
            .first<{ organizationId: string }>();
          orgId = membership?.organizationId;
        }
        if (!orgId) {
          // Shouldn't happen (every user gets a personal org on create),
          // but fail closed rather than mint a token with no company
          // context.
          throw new Error(`User ${user.id} has no organization membership`);
        }
        return { orgId };
      },
    }),
    cimd({
      fetchClientMetadataResource: fetchClientMetadataResourceWorkers,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});
