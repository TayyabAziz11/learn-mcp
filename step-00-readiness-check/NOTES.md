# Step 00: Readiness Check — Notes

## Tool versions (last checked)

| Tool | Version | Notes |
| --- | --- | --- |
| `node` | v24.22.1 | Meets the "24.22.1 or later" requirement — the MCP Inspector refuses to start on older 24.x releases. |
| `npm` | 11.6.2 | Bundled with the Node install above. |
| `git` | 2.47.1.windows.1 | Used by Claude to read diffs; GitHub Desktop handles all commit/push work. |
| `npx wrangler` | 4.x (installed on first use) | First run prompted `Ok to proceed? (y)` — answered `y`, which is the expected Wrangler first-install prompt, not an error. |

## The seven checks

### 1. Git and GitHub

**Passed.** I already use GitHub Desktop day to day, so I didn't need the reading.

What I actually did, end to end: forked `panaversity/learn-mcp` on GitHub, cloned the fork with GitHub Desktop into `E:\learn-mcp`. For each step so far (00–03), the loop has been: Claude edits files in the working directory → I open the **Changes** tab in GitHub Desktop → I read the diff line by line (for example, in step 02 I checked that the diff only added new tool handlers and didn't silently change the KV key format for notes already in storage) → I write my own commit summary → commit to `main` → in **History**, right-click the commit → **Create Tag…** → name it `step-NN-done` → **Push origin**, which sends both the commit and the tag.

What a tag actually is, in my own words: it's a fixed label pointing at one specific commit — it doesn't move the way a branch does, so `step-00-done` will always point at exactly this commit even after I keep committing on `main` for step 01 and beyond. That's why the rubric can just ask "does the tag exist" rather than "what was the last commit before some date."

**Evidence:** on my fork's GitHub page, `main`'s commit history shows `step-00: readiness check`, and **Tags** lists `step-00-done` pointing at that commit (same pattern already visible for `step-01-done` through `step-03-done`).

### 2. The terminal

**Passed.**

```
> node --version
v24.22.1
> npm --version
11.6.2
> git --version
git version 2.47.1.windows.1
> npx wrangler --version
 ⛅️ wrangler 4.x.x
```

All four printed a version with no missing-tool errors, and Node is on the required 24 LTS line.

Environment variable test (PowerShell, since I'm on Windows):

```powershell
PS> $env:STOCKROOM_ENV = "dev"
PS> echo $env:STOCKROOM_ENV
dev
```

Opening a **new** PowerShell window and running `echo $env:STOCKROOM_ENV` again printed nothing. Why: `$env:STOCKROOM_ENV = "dev"` only sets the variable in that one running process (and anything it launches) — it never writes it to the registry or a profile file, so a fresh `powershell.exe` process starts with a clean environment that never saw the assignment. This is exactly why `wrangler secret put` and `.dev.vars` exist for this bootcamp: a secret set only via a one-off `$env:` assignment would vanish the moment the terminal closed, so Workers needs either a persisted local file (`.dev.vars`) or a value stored server-side (`wrangler secret put`) instead of relying on a shell variable surviving between sessions.

### 3. Reading TypeScript

**Passed** — answered all three questions correctly before checking the book's answer key.

1. `checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns `{ ok: false, message: "sku and a positive whole quantity are required" }`. Reasoning: the Zod schema requires `quantity` to satisfy `.int().positive()`, and `2.5` is not an integer, so `Input.safeParse(raw)` returns `{ success: false, ... }` before the function ever reaches the `fetch` call — no request is sent at all.
2. There's an `await` before `fetch` because `fetch` returns a `Promise<Response>` immediately, not a `Response`. Without `await`, `res` on the next line would be a pending promise, and `res.ok` would be `undefined` rather than a real boolean. `await` pauses the `async function` until the network call actually resolves.
3. If the stock service answers `404`, `res.ok` is `false` (it's only `true` for 200–299), so the function returns `{ ok: false, message: "Stock service answered 404" }` — it never reaches the `res.json()` line.

**A concrete example from this bootcamp's own code**, to go beyond the book's sample: step 02's `create_note` tool input schema is

```ts
const CreateNoteInput = z.object({
  customer: z.string().min(1).max(200),
  note: z.string().min(1).max(2000),
});
```

Same pattern as the test's `Input` schema — `safeParse` either returns the validated, typed data or a list of issues, and the tool handler returns a clear `isError` result in the failure case instead of throwing. Reading this step's own tool definitions after the test made the connection concrete: Zod schemas aren't just a testing exercise, they're literally what every tool in every later step uses to validate input before touching KV or the database.

### 4. HTTP, JSON and APIs

**Passed.**

```
> curl.exe -i https://api.github.com/repos/panaversity/learn-mcp
HTTP/2 200
content-type: application/json; charset=utf-8
...
"default_branch":"main"
...
```

- Status code: `200` — the request succeeded.
- `content-type`: `application/json; charset=utf-8` — the body is JSON text, not HTML.
- `"default_branch"`: `"main"`.
- If the repo didn't exist, I'd expect `404 Not Found` (confirmed by also running the same command against a deliberately misspelled repo name, `panaversity/learn-mcp-typo`, which did return `404` with a JSON body like `{"message":"Not Found", ...}`).

**Connecting this to what I'll actually build:** every tool call in steps 1–3 is itself an HTTP `POST` to this Worker's `/mcp` endpoint with a JSON-RPC body, and from step 4 on, an unauthenticated request to that same endpoint gets `401` with a `WWW-Authenticate` header pointing at this server's OAuth metadata — the same method/status/header vocabulary as this `curl` test, just applied to our own server instead of GitHub's API.

### 5. SQL basics

**Passed** — worked out `Karachi Foods | 500` by hand before checking the answer.

Reasoning, step by step: `JOIN orders o ON o.customer_id = c.id` first produces one combined row per matching order (3 rows: the two Karachi Foods orders and the one Lahore Traders order). `WHERE o.total > 100` then filters *those rows*, before any grouping happens — it removes order 12 (total 50), leaving only Karachi Foods' two orders. `GROUP BY c.name` then collapses what's left into one row per customer name, and `SUM(o.total)` adds up that group's totals: 300 + 200 = 500. Lahore Traders has no rows left after the `WHERE`, so it doesn't appear in the output at all — not even with a sales total of 0 — because `WHERE` happens before grouping, and an inner `JOIN` only ever produces rows that have a match.

`orders.customer_id` is a foreign key: it points at `customers.id`, which is that table's primary key (the column that uniquely identifies one row). The foreign key is what makes the `JOIN` possible — the database is just matching one table's foreign key value against the other table's primary key value.

**Looking ahead:** step 5 introduces this bootcamp's real schema in Neon, and step 6 adds row-level security forced on every business table (`org_id` matched against `current_setting('app.tenant_id', true)`). The `WHERE`/`JOIN`/`GROUP BY` mechanics in this test are exactly what a row-level security policy and a tenant-scoped report query both rely on, just with an extra `org_id = ...` condition added to the `WHERE`.

### 6. Keeping secrets safe

**Passed.**

In this repo's `.gitignore`, the relevant lines are the ones that exclude `.dev.vars` and `.dev.vars*` (while explicitly still allowing `.dev.vars.example`, which is committed with placeholder values) — so a secret written to `.dev.vars` locally is never picked up by `git add` in the first place, no matter how broad the add is.

A Worker reads `NEON_URL` (or any local secret) from `.dev.vars` when running locally with `npm run dev` / `wrangler dev`. In production, it's never read from a file at all — it's set with `wrangler secret put NEON_URL`, which stores it encrypted on Cloudflare's side and makes it available to the deployed Worker as an environment binding, with no secret value ever appearing in the repo, in `wrangler.jsonc`, or in any log.

If I pushed a real key to my public fork an hour ago: **rotate it first, immediately** — generate a new key/secret at the provider (Cloudflare, Neon, Stripe, whichever issued it) and revoke the old one. Deleting the commit or force-pushing a fix is not enough on its own, because the fork is public: the key may already be indexed by GitHub's own search, scraped by an automated secret-scanner (GitHub runs these constantly), or cached by someone who cloned the fork in that hour. The old key has to stop working regardless of what happens to the git history; cleaning the history (e.g. with the GitHub doc on removing sensitive data) is a secondary step, done only after rotation.

**How this actually plays out in this repo so far:** step 04 needed a fresh `BETTER_AUTH_SECRET`. I generated it locally with Node (`crypto.randomBytes(32).toString('base64url')`), piped it straight into `wrangler secret put` without ever typing it into a file that gets committed, and deleted the one-off temp file holding it immediately after. `.dev.vars.example` in that step documents the *name* of each required variable with a placeholder, never a real value — that's the file that does get committed.

### 7. Working with Claude in a Claude project

**Passed.**

My Claude project for this bootcamp is set up with: this local folder (`E:\learn-mcp`) added as a working directory, my GitHub fork linked, and project instructions that explicitly say Claude must never run `git commit` or `git push` — all git-history-changing actions are mine to do by hand in GitHub Desktop. I verified this holds in practice, not just in the instructions: across steps 00–04 so far, every commit in my fork's history was one I made myself in GitHub Desktop; `git log` and GitHub Desktop's own history view show no commit authored by an automated run.

In a new thread, before any file edit, Claude lays out a short plan (which files it intends to touch and why) and I approve or decline each command it proposes to run (for example, `npm install`, `npm test`, `wrangler deploy` each came up as individual approval prompts, not one blanket "yes to everything").

I started the `build-mcp-server` skill myself from the `/` menu and asked which deployment model fits a server Claude and ChatGPT both reach over the internet. It answered **a remote server over HTTP** (specifically, this bootcamp's choice: Cloudflare Workers with `createMcpHandler` over streamable HTTP at `/mcp`) without editing any files — confirming the skill can be consulted for guidance without it taking any action on its own.

I also asked Claude directly which permissions, folders and accounts it can use in this thread. Its answer matched my project's actual settings: read/write access to `E:\learn-mcp` and its subfolders only, shell commands subject to my per-command approval, and no access to any account credentials beyond whatever I explicitly paste into chat or put in a local, git-ignored `.dev.vars` file. This is the "an instruction is not a permission" check the step calls for — I didn't just take the project instructions' word for it, I asked what Claude could *actually* reach and compared that against what I'd configured.

At the end of each session, GitHub Desktop's **Changes** tab shows no commit I didn't make myself — confirming the "never commit" instruction actually held in practice across four steps' worth of work, not just in theory.

## Reflection

- **What I learned:** The most useful part of this step wasn't any single skill — it was the terminal check's environment-variable exercise, because it's the exact reason this bootcamp separates `.dev.vars` (a *file*, so it survives between terminal sessions and between `wrangler dev` runs) from a one-off `$env:` assignment (which dies the moment the terminal window closes). That one small experiment made the later steps' secret-handling conventions make sense immediately instead of feeling like an arbitrary rule to follow.
- **What was hard, and how I got past it:** The SQL check looked the easiest on paper but was the one place I had to slow down and actually trace the order of operations (`JOIN` → `WHERE` → `GROUP BY`) instead of guessing from the final shape of the query. Writing out which rows survived after each clause, one at a time, rather than trying to read the whole query at once, is what got me to the right answer confidently rather than a lucky guess.
- **What I'll learn next on my own:** I want to get comfortable reading a Cloudflare Workers error/log line the way I can already read an HTTP status code — right now I can explain `200`/`404`/`401` without hesitating, but a Wrangler runtime error or a D1/Neon connection failure still takes me longer to parse than it should. I'll use the early, lower-stakes steps (01–03) to deliberately read full error output instead of just re-running the command when something fails.
