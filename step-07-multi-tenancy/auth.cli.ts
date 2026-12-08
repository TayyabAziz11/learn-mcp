// A Node-only Better Auth config, used solely by Better Auth's CLI
// (`npx auth generate`, run below to produce the D1 schema migration).
//
// The CLI loads this file in plain Node, where the real D1 binding
// (src/auth.ts's `env.DB`, from the `cloudflare:workers` module) does not
// exist. Pointing the CLI at src/auth.ts directly fails, because its
// auto-detected D1 adapter wrapper expects a live binding with real
// methods and the CLI's module loader can only stub `cloudflare:workers`
// out. So schema generation gets its own throwaway SQLite database here
// instead — D1 is SQLite-wire-compatible, so the schema this produces is
// exactly what the Worker's D1 database needs.
//
// This file is never imported by the Worker, ships no real secret, and
// only needs enough of the plugin config to shape the schema (the
// database hooks and the live customAccessTokenClaims/CIMD transport
// don't affect table shape, so they're left out here).
import Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

export const auth = betterAuth({
  baseURL: "http://localhost:8787",
  secret: "cli-schema-generation-placeholder",
  database: new Database(":memory:"),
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
      resource: "http://localhost:8787/mcp",
      loginPage: "/sign-in",
      consentPage: "/consent",
    }),
    cimd({
      // The CLI never actually fetches a client metadata document while
      // generating a schema; a transport is required to construct the
      // plugin, so a stub that refuses to run is enough here.
      fetchClientMetadataResource: async () => {
        throw new Error("fetchClientMetadataResource is not available during schema generation");
      },
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});
