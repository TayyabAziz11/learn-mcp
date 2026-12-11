// Step 17 build prompt 4: does the model pick the right tool for a
// realistic prompt? Nothing in src/*.test.ts catches this — those tests
// call a named tool directly, so a confusing description or a near-duplicate
// tool (e.g. start_sales_report vs. generate_sales_report) never shows up
// there. This script is what catches it, against evals/prompts.json.
//
// Two independent phases, per this step's README:
//
//   choice  (always runs, including in CI): reads this server's own
//           tools/list over MCP, asks the Claude API to pick a tool and
//           arguments for every one of the 30 prompts, and checks the
//           choice WITHOUT ever calling the tool. Safe for write-tool
//           prompts too, because nothing it picks is ever executed.
//
//   run     (never run in CI — needs a deployed server, a real user and
//           Anthropic API spend): attaches a real staging server through
//           the Claude API's MCP connector and actually executes the
//           read-only prompts (readOnly: true in prompts.json), to catch
//           what choice-only can't: a tool the model picks correctly but
//           that then errors against the real server.
//
// Usage (from this step's folder, with ANTHROPIC_API_KEY in .dev.vars):
//   npx tsx --env-file=.dev.vars scripts/eval-tools.ts choice \
//     --mcp-url http://localhost:8787/mcp --token <a real access token>
//   npx tsx --env-file=.dev.vars scripts/eval-tools.ts run \
//     --mcp-url https://learn-mcp-step-17.<account>.workers.dev/mcp --token <token>
//
// `npm run evals` runs the choice phase only — see package.json. The run
// phase is a separate, explicit step because it spends API credits and
// reaches a real deployment; run it by hand after a deploy.
//
// If you have no Anthropic API credits: this step's submission checklist
// accepts a complete manual pass instead (every prompt, by hand, in both
// clients) — see docs/quratulain-zero-cost-ai-workflow.md. This script
// still has to exist and be correct; it just doesn't have to have been run.
import prompts from "../evals/prompts.json" with { type: "json" };

const ANTHROPIC_VERSION = "2026-10-21";
// mcp-client-2025-11-20 is the current, non-deprecated MCP connector beta
// as of this writing (platform.claude.com/docs/en/agents-and-tools/mcp-connector,
// checked 2026-12-11) — mcp-client-2025-04-04 is deprecated, don't use it.
const MCP_CONNECTOR_BETA = "mcp-client-2025-11-20";
const MODEL = "claude-opus-5-5";

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

interface EvalPrompt {
  id: number;
  persona: string;
  prompt: string;
  expectedTool: string;
  expectedArgs: Record<string, unknown>;
  expectedWidget: string | null;
  readOnly: boolean;
  notes?: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required — set it in .dev.vars or the shell environment.`);
  return value;
}

function parseArgs(argv: string[]): { phase: "choice" | "run"; mcpUrl: string; token: string } {
  const phase = argv[0];
  if (phase !== "choice" && phase !== "run") {
    throw new Error(`First argument must be "choice" or "run", got: ${phase ?? "(none)"}`);
  }
  const mcpUrlIndex = argv.indexOf("--mcp-url");
  const tokenIndex = argv.indexOf("--token");
  const mcpUrl = mcpUrlIndex >= 0 ? argv[mcpUrlIndex + 1] : undefined;
  const token = tokenIndex >= 0 ? argv[tokenIndex + 1] : undefined;
  if (!mcpUrl || !token) {
    throw new Error("Usage: eval-tools.ts <choice|run> --mcp-url <url> --token <access token>");
  }
  return { phase, mcpUrl, token };
}

// A stateless single JSON-RPC call over streamable HTTP, mirroring
// src/company-tools.test.ts's callTool helper exactly (no initialize
// handshake, per the 2026-07-28 spec this server follows).
async function mcpCall(mcpUrl: string, token: string, method: string, params: unknown): Promise<unknown> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} failed: ${res.status} ${text}`);
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const body = JSON.parse((dataLine ? dataLine.slice("data:".length) : text).trim()) as {
    result?: unknown;
    error?: { message: string };
  };
  if (body.error) throw new Error(`${method} returned an error: ${body.error.message}`);
  return body.result;
}

async function fetchToolDefs(mcpUrl: string, token: string): Promise<McpToolDef[]> {
  const result = (await mcpCall(mcpUrl, token, "tools/list", {})) as { tools: McpToolDef[] };
  return result.tools;
}

// Loose by design: a prompt like "last month" never names exact dates, so
// this only checks that every key the eval set actually cares about is
// present with a value of the same shape — never that the model's answer
// is byte-identical to expectedArgs. An empty expectedArgs matches any
// arguments at all (the prompt only cares which tool was picked).
function argsMatch(expected: Record<string, unknown>, actual: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([key, value]) => {
    if (!(key in actual)) return false;
    if (Array.isArray(value)) return Array.isArray(actual[key]) && (actual[key] as unknown[]).length > 0;
    if (typeof value === "string" || typeof value === "number") return actual[key] === value;
    return true;
  });
}

async function runChoicePhase(mcpUrl: string, token: string) {
  const apiKey = requireEnv("ANTHROPIC_API_KEY");
  const toolDefs = await fetchToolDefs(mcpUrl, token);
  const tools = toolDefs.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema,
  }));

  const results: Array<{ id: number; expected: string; got: string | null; toolMatch: boolean; argsMatch: boolean }> = [];
  for (const p of prompts.prompts as EvalPrompt[]) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        tools,
        tool_choice: { type: "any" }, // force a tool pick — we're scoring choice, not whether it chooses to call one
        messages: [{ role: "user", content: p.prompt }],
      }),
    });
    if (!res.ok) throw new Error(`Messages API failed for prompt ${p.id}: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { content: Array<{ type: string; name?: string; input?: Record<string, unknown> }> };
    const toolUse = body.content.find((b) => b.type === "tool_use");
    const toolMatch = toolUse?.name === p.expectedTool;
    const matched = toolMatch && argsMatch(p.expectedArgs, toolUse?.input ?? {});
    results.push({ id: p.id, expected: p.expectedTool, got: toolUse?.name ?? null, toolMatch, argsMatch: matched });
  }
  return results;
}

// Only the prompts marked readOnly: true ever reach this phase — write
// tools stay choice-only forever, so a bug in the eval script itself can
// never place a real order or remove a real member.
async function runExecutedPhase(mcpUrl: string, token: string) {
  const apiKey = requireEnv("ANTHROPIC_API_KEY");
  const readOnlyPrompts = (prompts.prompts as EvalPrompt[]).filter((p) => p.readOnly);
  const allowedTools = [...new Set(readOnlyPrompts.map((p) => p.expectedTool))];

  const results: Array<{ id: number; expected: string; executed: string[]; allSucceeded: boolean }> = [];
  for (const p of readOnlyPrompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "anthropic-beta": MCP_CONNECTOR_BETA,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom-sales", authorization_token: token }],
        tools: [
          {
            type: "mcp_toolset",
            mcp_server_name: "stockroom-sales",
            default_config: { enabled: false },
            configs: Object.fromEntries(allowedTools.map((name) => [name, { enabled: true }])),
          },
        ],
        messages: [{ role: "user", content: p.prompt }],
      }),
    });
    if (!res.ok) throw new Error(`MCP connector call failed for prompt ${p.id}: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as {
      content: Array<{ type: string; name?: string; is_error?: boolean }>;
    };
    const toolUses = body.content.filter((b) => b.type === "mcp_tool_use");
    const toolResults = body.content.filter((b) => b.type === "mcp_tool_result");
    results.push({
      id: p.id,
      expected: p.expectedTool,
      executed: toolUses.map((t) => t.name ?? "?"),
      allSucceeded: toolResults.length > 0 && toolResults.every((r) => !r.is_error),
    });
  }
  return results;
}

async function main() {
  const { phase, mcpUrl, token } = parseArgs(process.argv.slice(2));
  if (phase === "choice") {
    const results = await runChoicePhase(mcpUrl, token);
    console.log("Prompt | Expected tool | Chosen tool | Tool match | Args match");
    console.log("-------|---------------|-------------|------------|-----------");
    let failures = 0;
    for (const r of results) {
      if (!r.toolMatch || !r.argsMatch) failures++;
      console.log(`${r.id} | ${r.expected} | ${r.got ?? "(none)"} | ${r.toolMatch ? "yes" : "NO"} | ${r.argsMatch ? "yes" : "NO"}`);
    }
    console.log(`\n${results.length - failures}/${results.length} prompts chose the right tool and arguments.`);
    if (failures > 0) process.exitCode = 1;
  } else {
    const results = await runExecutedPhase(mcpUrl, token);
    console.log("Prompt | Expected tool | Tool(s) executed | Succeeded");
    console.log("-------|---------------|-------------------|----------");
    let failures = 0;
    for (const r of results) {
      const ok = r.executed.includes(r.expected) && r.allSucceeded;
      if (!ok) failures++;
      console.log(`${r.id} | ${r.expected} | ${r.executed.join(", ") || "(none)"} | ${ok ? "yes" : "NO"}`);
    }
    console.log(`\n${results.length - failures}/${results.length} read-only prompts executed the expected tool successfully.`);
    if (failures > 0) process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
