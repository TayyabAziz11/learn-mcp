// The real @modelcontextprotocol/ext-apps browser bundle is inlined into
// each widget's HTML at build time (see scripts/build-widgets.ts), not
// imported here — the iframe's CSP blocks fetching it from a CDN, and
// bundling the package again via esbuild would duplicate it. This file
// exists only to give widget code a typed `App` symbol backed by the
// inlined bundle's `globalThis.ExtApps`, via an erased `import type`.
import type { App as AppClass } from "@modelcontextprotocol/ext-apps";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  var ExtApps: { App: typeof AppClass };
}

export const App = globalThis.ExtApps.App;
