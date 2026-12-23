# Step 14 notes: Tasks

Live `/mcp` URL: https://learn-mcp-step-14.hamzakhanlh207.workers.dev/mcp
Route: FDE Hackathon

## What I built

- MCP Tasks for `generate_sales_report` (`src/tasks.ts`), backed by step
  13's sales-report Workflow (`learn-mcp-step-14-sales-report`), so a long
  report runs as a task the client can check on instead of one long tool
  call.
- Tests: `src/tasks.test.ts`, alongside the suites carried over from step 13
  (tenant isolation, the Workflow, imports, user state).
- Deployed as its own Worker, `learn-mcp-step-14`, and tested in Claude and
  ChatGPT (commit `7cfcb9d`, 2026-12-10).

## Screenshots

- `claude.png`, `chatgpt.png`: the step working in each client.
- `claude-published.png`: a finished report in Claude.
- `claude-tenant-404.png`: another company's report treated as not found.
- `claude-cancel-limitation.png`: cancelling a task in Claude.
- `chatgpt-bug-get_report_status.png` and `chatgpt-bugfix-verified.png`: a
  `get_report_status` bug found in ChatGPT, and the fix checked.

## Reflection

- **What I learned:** Long-running work needs persistent state, progress tracking, cancellation handling, tenant isolation and a fallback for clients that lack a feature.
- **What was hard, and how I got past it:** A report-status bug that showed up only when testing in ChatGPT. I corrected the implementation and verified the fix in ChatGPT again.
- **What I will learn next on my own:** Advanced background-job orchestration, retry strategies and failure recovery.
