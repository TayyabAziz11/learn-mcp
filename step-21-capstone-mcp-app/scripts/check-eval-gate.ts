// Zero-cost release gate: production deploys only after a manual eval pass,
// recorded in evals/manual-passes.json, for code that is identical, as far
// as the model can tell, to what is being released. No Anthropic API key or
// CI access token is needed: a person runs evals/prompts.json by hand
// against staging in claude.ai, Claude Desktop and ChatGPT
// (docs/quratulain-zero-cost-ai-workflow.md) and records the result.
//
// The latest recorded pass must:
//   1. name a commit that is HEAD or an ancestor of it (the commit that was
//      deployed to staging when the pass was run), and
//   2. have no changes since then in anything that shapes what the model
//      sees or what a tool does (TOOL_PATHS below), and
//   3. score at or above the baseline pass rate in every client, for the
//      tool and, where one is expected, the screen.
//
// Usage, from this step's folder: npx tsx scripts/check-eval-gate.ts
// Needs the full git history (CI checks out with fetch-depth: 0).
//
// TOOL_PATHS are relative to this step's folder, where CI runs the gate:
// git reads a pathspec relative to the current directory. Steps 18 to 20
// prefixed them with the step's folder name as well, which from inside
// that folder names a path that doesn't exist, so `git diff` always found
// nothing and the gate always passed (NOTES.md, "Eval gate"). The check
// below refuses to run if any path matches no tracked file.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

interface ClientResult {
  /** Prompts where the expected tool was called with fitting arguments. */
  passed: number;
  total: number;
  /** Of the prompts that expect a screen, how many showed it. */
  screensPassed?: number;
  screensTotal?: number;
}
interface ManualPass {
  date: string;
  commit: string;
  environment: string;
  clients: Record<string, ClientResult>;
  notes?: string;
}
interface Gate {
  baseline: { passRate: number };
  passes: ManualPass[];
}

export const TOOL_PATHS = ["src", "widgets", "db", "evals/prompts.json"];

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function fail(message: string): never {
  console.error(`Release blocked: ${message}`);
  process.exit(1);
}

// A path that matches nothing makes `git diff` silently report no change,
// which is exactly the bug above; refuse to run rather than pass.
for (const path of TOOL_PATHS) {
  if (!git(["ls-files", "--", path])) fail(`"${path}" matches no tracked file here. Run this from the step's folder.`);
}

const gate = JSON.parse(readFileSync("evals/manual-passes.json", "utf8")) as Gate;
const latest = gate.passes.at(-1);
if (!latest) {
  fail("no manual eval pass is recorded in evals/manual-passes.json. Run evals/prompts.json against staging in claude.ai, Claude Desktop and ChatGPT, record it, and push.");
}
if (latest.environment !== "staging") {
  fail(`the latest recorded pass ran against "${latest.environment}", not staging.`);
}

try {
  git(["merge-base", "--is-ancestor", latest.commit, "HEAD"]);
} catch {
  fail(`commit ${latest.commit} from the latest recorded pass is not HEAD or an ancestor of it.`);
}

const changed = git(["diff", "--name-only", latest.commit, "HEAD", "--", ...TOOL_PATHS]);
if (changed) {
  fail(`these files changed after the recorded pass (${latest.commit}), so it no longer covers this release:\n${changed}`);
}

const prompts = JSON.parse(readFileSync("evals/prompts.json", "utf8")) as { prompts: unknown[] };
for (const [client, r] of Object.entries(latest.clients)) {
  if (r.total !== prompts.prompts.length) {
    fail(`${client} recorded ${r.total} prompts, but evals/prompts.json has ${prompts.prompts.length}. Run the whole set.`);
  }
  const rate = r.passed / r.total;
  if (rate < gate.baseline.passRate) {
    fail(`${client} passed ${r.passed}/${r.total} prompts (${(rate * 100).toFixed(0)}%), below the ${(gate.baseline.passRate * 100).toFixed(0)}% baseline.`);
  }
  if (r.screensTotal) {
    const screenRate = (r.screensPassed ?? 0) / r.screensTotal;
    if (screenRate < gate.baseline.passRate) {
      fail(`${client} showed the right screen for ${r.screensPassed ?? 0}/${r.screensTotal} prompts, below the baseline.`);
    }
  }
}
for (const client of ["claude.ai", "Claude Desktop", "ChatGPT"]) {
  if (!latest.clients[client]) fail(`the latest pass has no results for ${client}.`);
}

const summary = Object.entries(latest.clients)
  .map(([client, r]) => `${client} ${r.passed}/${r.total}${r.screensTotal ? `, screens ${r.screensPassed}/${r.screensTotal}` : ""}`)
  .join("; ");
console.log(`Release gate passed: manual pass of ${latest.date} on ${latest.commit} (${summary}) covers HEAD.`);
