// Zero-cost release gate (build prompt 4): production deploys only after a
// manual eval pass, recorded in evals/manual-passes.json, for code that is
// identical, as far as the model can tell, to what is being released. No
// Anthropic API key or CI access token is needed: a person runs
// evals/prompts.json by hand against staging in claude.ai and ChatGPT
// (docs/quratulain-zero-cost-ai-workflow.md) and records the result.
//
// The latest recorded pass must:
//   1. name a commit that is HEAD or an ancestor of it (the commit that was
//      deployed to staging when the pass was run), and
//   2. have no changes since then in anything that shapes what the model
//      sees or what a tool does (TOOL_PATHS below), and
//   3. score at or above the baseline pass rate in every client.
//
// Usage, from this step's folder: npx tsx scripts/check-eval-gate.ts
// Needs the full git history (CI checks out with fetch-depth: 0).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

interface ClientResult {
  passed: number;
  total: number;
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

const STEP_DIR = "step-19-generative-ui-dashboard";
const TOOL_PATHS = ["src", "widgets", "skills", "evals/prompts.json"].map((p) => `${STEP_DIR}/${p}`);

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function fail(message: string): never {
  console.error(`Release blocked: ${message}`);
  process.exit(1);
}

const gate = JSON.parse(readFileSync("evals/manual-passes.json", "utf8")) as Gate;
const latest = gate.passes.at(-1);
if (!latest) {
  fail("no manual eval pass is recorded in evals/manual-passes.json. Run evals/prompts.json against staging in claude.ai and ChatGPT, record it, and push.");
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

for (const [client, { passed, total }] of Object.entries(latest.clients)) {
  if (total <= 0) fail(`${client} has no prompts recorded.`);
  const rate = passed / total;
  if (rate < gate.baseline.passRate) {
    fail(`${client} passed ${passed}/${total} (${(rate * 100).toFixed(0)}%), below the ${(gate.baseline.passRate * 100).toFixed(0)}% baseline.`);
  }
}

const summary = Object.entries(latest.clients)
  .map(([client, r]) => `${client} ${r.passed}/${r.total}`)
  .join(", ");
console.log(`Release gate passed: manual pass of ${latest.date} on ${latest.commit} (${summary}) covers HEAD.`);
