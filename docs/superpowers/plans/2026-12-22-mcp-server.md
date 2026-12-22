# MCP server for Automations (issue #181)

## Goal

An MCP client holding an Automator access token can discover what it needs, create and manage Automations, and read their state and Run history. Automator applies that user's permissions to every request, narrowed to the Projects named in the endpoint URL.

The `project` parameter narrows what one client configuration sees. It is not a security boundary against whoever holds the token, who can change the URL.

## Decisions

| Topic               | Decision                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Transport           | Streamable HTTP in the web app at `/api/mcp`, stateless (one server per request)                                     |
| Hosting             | Part of the existing web server: a route handler on the same host and port. No new listening port and no new process |
| Switch              | `mcp.enabled` in `automator.config.json`, default `true`                                                             |
| Auth                | `Authorization: Bearer <access token>` only. Session cookies and Basic are refused on this endpoint                  |
| Browser requests    | A request with an `Origin` header is always refused                                                                  |
| Protocol            | Both the 2026-07-28 revision and 2025 clients (the SDK's stateless legacy mode)                                      |
| Project restriction | `?project=Billing&project=Web` (parameter repeated)                                                                  |
| SDK                 | Official TypeScript SDK v2: `@modelcontextprotocol/server`; `@modelcontextprotocol/client` as a dev dependency       |
| Reading             | Resources only. No read tools, except `preview_target`                                                               |
| Actions             | Create, update, pause, resume, close, reopen, run now. No delete                                                     |
| Custom code         | MCP cannot write code of any kind: no pre-check scripts, manual or generated                                         |
| Testing by hand     | MCP Inspector, with an access token. No debug flag and no debug page                                                 |
| Audit               | Every write tool call goes to the existing security log (`audit()`)                                                  |

Out of scope: delete, cancelling Runs, Ad-hoc runs and Chats, creating or changing pre-checks, resource subscriptions, UI changes, a stdio transport. The existing Interactive Chat MCP server (`src/core/chats/mcpServer.ts`, `automator mcp`) is not touched.

## Request handling

Checks run in this order. The first failure answers.

1. **Authentication.** Missing, wrong, expired or revoked token, disabled user, Basic or cookie only: 401 with `WWW-Authenticate: Bearer`. A busy database here: 503 with `{ error: { code: "UNAVAILABLE", isRetryable: true } }`.
2. **Origin.** Any `Origin` header: 403.
3. **Switch.** `mcp.enabled: false`: 404 for `GET`, `POST` and `DELETE`.
4. **Query.** An unknown, unreadable or empty `project` value, or any other query parameter: 403. The body is the same in every case. It is checked on every request.

With MCP enabled, `GET` and `DELETE` answer 405 (stateless).

`proxy.ts` runs before the route and also accepts Basic and cookies, so the route checks the Bearer token itself. The proxy must send the `Bearer` challenge for `/api/mcp`. Permissions come from `core.access` with the token's user, not from `app/lib/guard.ts`.

## Access rules (apply to every goal)

1. The visible set is what the token's user can read, intersected with the requested Projects.
2. With no `project` parameter, the visible set is everything the user can read, including Repositories with no Project.
3. With `project` parameters, Repositories with no Project are hidden. Project names match ignoring case; repeats are harmless.
4. A `project` value that does not exist or is not readable rejects the request (Request handling, 4).
5. Anything outside the visible set answers "not found", the same as something that does not exist. Visibility is checked before any service is called, and Repository names are resolved to their stored spelling first.
6. A visible item without `write` permission answers "permission denied" to write actions.
7. Secrets, token values, environment variable names and server paths are never returned in fields Automator builds. In `problems`, `error.message`, `precheckProblem` and `needsYouReason`, server paths are replaced with `<path>`. Instructions, summaries, transcripts and scripts are returned as written.

## Configuration

```json
"mcp": { "enabled": true }
```

- A missing `mcp` block or `enabled` key means enabled, so existing installations get MCP on upgrade.
- Edits to the file apply without a restart, like other settings (`ConfigResolver.base`).
- Installation-wide only: not a Project override, and not added to the Settings UI. Saving settings in the UI keeps the block.
- A non-boolean value is a config validation error.
- The internal Interactive Chat MCP server (`automator mcp`) is not affected.

## Surface

### Resources (all reads)

| Resource                                            | Returns                                                                                                                                 |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `automator://projects{?cursor}`                     | Visible Projects                                                                                                                        |
| `automator://repositories{?cursor}`                 | Name, Project, connections, validity problems                                                                                           |
| `automator://repositories/{name}`                   | Creation options: provider, models, default model, default intervals, default initial review, Jira enabled, skill names, default Agents |
| `automator://agents{?cursor}`                       | Id and name (not instructions)                                                                                                          |
| `automator://connections{?cursor}`                  | Type (GitLab, GitHub, Jira), name, host, for visible Repositories                                                                       |
| `automator://automations{?state,repository,cursor}` | Id, name, title, kind, Repository, state, interval, next check                                                                          |
| `automator://automations/{id}`                      | All settings, instructions, pre-check script (read only), last Run                                                                      |
| `automator://needs-you{?cursor}`                    | Automations needing a human, with reason and since when                                                                                 |
| `automator://automations/{id}/runs{?cursor}`        | Id, status, outcome, summary, times                                                                                                     |
| `automator://runs/{id}`                             | Outcome, summary, error, branch, provider, model, times                                                                                 |
| `automator://runs/{id}/transcript{?cursor}`         | One page of transcript and the next cursor                                                                                              |

**URIs.** Every query parameter is optional and may come in any order; the bare URI works. The SDK's `{?...}` templates require all of them in declared order, so matching and query parsing are our own. `{name}` and `repository` are percent-encoded in every `uri` and decoded on read. An unknown query parameter returns invalid-params.

**Discovery.** `resources/list` returns the resources that need no id; `resources/templates/list` returns the rest and the parameterised forms. The server `instructions` describe the URI forms. Every list item that has a detail resource carries its `uri`.

### Tools

| Tool                                                        | Does                                                                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preview_target`                                            | Returns kind, title and state of a target. Needs `write`, as in the UI. Marked read-only                                                                      |
| `create_automation`                                         | Creates an Automation                                                                                                                                         |
| `update_automation`                                         | Changes an Automation                                                                                                                                         |
| `pause_automation`, `close_automation`, `reopen_automation` | State changes                                                                                                                                                 |
| `resume_automation`                                         | Resumes, with optional `note` and `runNow`                                                                                                                    |
| `run_automation_now`                                        | Queues a Run, with optional `extraInstructions` and `reviewUnresolved`. If one is already queued, returns it and merges the instructions (existing behaviour) |

## Contracts

`?` means the field may be absent in input, `| null` that it may be null. Types: `Time` is an ISO 8601 UTC string; `Duration` is a number and a unit (`45s`, `30m`, `2h`, `1d`), at most 365 days; `Kind` is `mr | jira | free` (`mr` also covers GitHub PRs); `State` is `active | paused | needs_you | closed`; `Outcome` is `nothing | acted | needs-you | done`; `InitialReview` is `baseline-only | unresolved`.

### Resource payloads

All are `application/json`. Lists are `{ items: [...], nextCursor: string | null }`.

**Paging.** Every list, including an Automation's Runs, returns 10 items per page. `nextCursor` is null on the last page; otherwise pass it back as `cursor`, with the same filters. Pages are cut after visibility and filters, so hidden items never shorten a page. Order: `projects`, `repositories` by name, `agents` by id, `connections` by type then name, `automations` and `needs-you` by id, Runs newest first. Runs added between two pages do not cause repeats. An invalid `cursor` returns invalid-params. Arrays inside an item (such as `models`) are not paged.

| Resource                      | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects` items              | `id`, `name`, `repositories: string[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `repositories` items          | `uri`, `name`, `project: string \| null`, `connections: { gitlab, github, jira }` (each a name or null), `problems: string[]`                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `repositories/{name}`         | the item fields, plus `provider`, `models: string[]` (default included), `defaultModel`, `intervals: { mr: Duration, default: Duration }`, `initialReview`, `jiraEnabled`, `skills: string[]`, `defaultAgents: { mr, jira, free }` (Agent id or null: what a new Automation uses without `agentId`)                                                                                                                                                                                                                                                                              |
| `agents` items                | `id`, `name`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `connections` items           | `type: gitlab \| github \| jira`, `name`, `host`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `automations` items           | `uri`, `id`, `name \| null`, `title`, `kind`, `repository`, `state`, `interval: Duration`, `nextCheckAt: Time \| null`                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `automations/{id}`            | the item fields, plus `targetUrl`, `instructions \| null`, `model`, `modelIsDefault`, `intervalIsDefault`, `initialReview`, `initialReviewIsDefault`, `agentId \| null`, `precheckInstructions \| null`, `precheckScript \| null`, `precheckProblem \| null`, `needsYouReason \| null`, `needsYouSince: Time \| null`, `closedReason: merged \| mr-closed \| jira-done \| user \| null`, `actions: string[]` (allowed now: `pause`, `resume`, `resumeRunNow`, `close`, `reopen`, `runNow`; never `delete`), `lastRun \| null` (a runs item), `runsUri`, `createdAt`, `updatedAt` |
| `needs-you` items             | `uri`, `id`, `title`, `repository`, `reason`, `since: Time`, `runUri \| null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `automations/{id}/runs` items | `uri`, `id`, `status: queued \| running \| finished`, `outcome \| null`, `resultStatus: success \| error \| null`, `interrupted: timeout \| cancelled \| worker-restart \| null`, `summary \| null`, `queuedAt`, `startedAt \| null`, `endedAt \| null`                                                                                                                                                                                                                                                                                                                          |
| `runs/{id}`                   | the runs item fields, plus `automationUri`, `trigger`, `provider`, `model`, `branch \| null`, `error: { code, message } \| null`, `transcriptUri`                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `runs/{id}/transcript`        | `text`, `nextCursor: string \| null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

**Filters.** `state` and `repository` filter `automations`; either or both may be given. A hidden or unknown `repository` gives an empty list. An invalid `state` returns invalid-params.

**Transcript.** A page is at most 20,000 characters (Unicode code points, so no character is split). There is no size parameter. `nextCursor` is null at the current end; for a running Run, reading the same cursor again returns the newer text.

### Tool inputs and outputs

| Tool                                                        | Input                                                                                                                                           | Output                                                                      |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `preview_target`                                            | `target`, `repository`                                                                                                                          | `kind`, `preview: { title, state, sourceBranch? } \| null`, `previewError?` |
| `create_automation`                                         | `target`, `repository`, `instructions?` (required for `free`), `name?` (max 120), `interval?: Duration`, `model?`, `agentId?`, `initialReview?` | `automation` (detail fields)                                                |
| `update_automation`                                         | `id`, and any of `name`, `instructions`, `interval`, `model`, `initialReview`, each `\| null`                                                   | `automation`                                                                |
| `pause_automation`, `close_automation`, `reopen_automation` | `id`                                                                                                                                            | `automation`                                                                |
| `resume_automation`                                         | `id`, `note?`, `runNow?: boolean`                                                                                                               | `automation`                                                                |
| `run_automation_now`                                        | `id`, `extraInstructions?`, `reviewUnresolved?: boolean`                                                                                        | `runId`, `runUri`                                                           |

Unknown input fields, including `precheckScript` and `precheckInstructions`, are rejected with `INVALID_INPUT`, not ignored. An existing pre-check is left as it is by every tool.

In `update_automation`, an absent field is unchanged and `null` clears it or restores the default. `instructions: null` is refused for `free`. `agentId` cannot be changed after creation (the service does not support it).

State rules (existing behaviour): `pause` from `active` or `needs_you`; `resume` from `paused` or `needs_you`; `resume` with `runNow` from `needs_you` only; `close` from any state but `closed`; `reopen` from `closed`; `run_automation_now` from `active` or `paused`.

`create_automation` stores the Automation and its owner in one transaction. Today they are two writes, and a database trigger gives an ownerless Automation to `admin`.

### Errors

A tool failure is a result with `isError: true` and `{ error: { code, message, isRetryable, field? } }`. A resource failure is a protocol error with `{ uri, code, isRetryable }` in its `data`: `-32602` for `NOT_FOUND` and `INVALID_INPUT` (the SDK's codes), `-32603` for `UNAVAILABLE` and `INTERNAL_ERROR`.

Every tool and resource handler is wrapped. By default the SDK returns schema failures and thrown errors as plain text containing the raw message; neither may reach the client that way.

`isRetryable: true` means the same call, unchanged, may succeed shortly and nothing was changed by the failed one. `false` means the agent must change the input, or something else must change first.

| Code                                                      | `isRetryable` | What the agent can do                                                        |
| --------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------- |
| `UNAVAILABLE` (database busy)                             | true          | Retry after a short wait                                                     |
| `INTERNAL_ERROR` (unexpected failure)                     | false         | Read the current state before trying again: a write may have partly happened |
| `NOT_FOUND`                                               | false         | Check the id or name                                                         |
| `FORBIDDEN`                                               | false         | Needs a user to grant `write`                                                |
| `INVALID_INPUT`, `INVALID_TARGET`, `MISSING_INSTRUCTIONS` | false         | Fix the input                                                                |
| `DUPLICATE_WATCH`                                         | false         | Use the existing Automation                                                  |
| `INVALID_STATE`                                           | false         | Read the Automation's `actions`                                              |
| `JIRA_DISABLED`                                           | false         | Needs a configuration change                                                 |

`UNKNOWN_REPOSITORY` lists every Repository name, so it is never passed through: it becomes `NOT_FOUND`. This applies to `preview_target` too.

## How we work (TDD)

For each goal, in order:

1. Write the goal's tests from its acceptance criteria.
2. Run them and confirm they fail for the expected reason. A criterion marked _(regression)_ already holds and should pass.
3. Implement only enough to pass them.
4. Run `npm run check`.
5. Review and refactor before moving to the next goal.

Goals are kept small so that writing a goal's tests first does not mean writing tests for imagined behavior far ahead.

**Seam.** `app/api/mcp/mcp.test.ts` (split by goal if it grows): the SDK client calls the route handler through an in-process `fetch`, with a real core on a temporary database, a fake clock and fake GitLab, GitHub and Jira clients. Real users, tokens and roles are used; the permission guard is **not** mocked. Expected values are written as literals. `proxy.ts` is outside this seam, so goal 1 tests it directly. Goal 8 adds one test against a running server.

The names, fields and errors in Surface and Contracts are what the tests pin down.

## Step 0: baseline (no tests)

- Run `npm run check` on the untouched code and record the result. The README asks for Node 24; this machine has 26.13.1.
- Check which target clients read resources. pi, OpenCode and Claude Code do. Copilot CLI and Codex CLI are unconfirmed, so try Copilot CLI against a throwaway server with one resource.
- Check that those clients keep the `?project=` query string in the endpoint URL (OpenCode's docs do not say).
- Add the two SDK packages. Confirm the server package can serve a Next route handler (web `Request`/`Response`), works with zod 4, and allows custom URI matching and error `data`. If not, stop and revisit the SDK decision.

### Results (2026-12-22)

- Baseline: `npm run check` passed on Node 26.13.1 (100 test files, 1360 tests), after formatting this plan.
- Added `@modelcontextprotocol/server` and, for development, `@modelcontextprotocol/client` (both `^2.6.0`).
- Confirmed with a throwaway script, in both protocol versions: `createMcpHandler` serves a web `Request`; zod 4 works; a low-level `resources/read` handler can match URIs itself; error `data` reaches the client; the SDK client keeps the `?project=` query.
- SDK input validation answers in plain text. Tools therefore need their own `tools/call` handling (or a schema that accepts anything and is checked inside), while `tools/list` still describes every field.
- Not checked: how real clients handle resources and the query string. Copilot CLI is not installed here. Moved to goal 8, against the real server.

## Goals

### 1. A client can connect with a token

- A valid token connects and can list resources and tools, in both protocol revisions.
- Each authentication failure in Request handling gives 401 with a `Bearer` challenge, from the route and from `proxy.ts`.
- A busy database during authentication gives 503.
- A request with an `Origin` header gets 403.
- With no `mcp` block, and with `enabled: true`, a client connects. With `enabled: false`, an authenticated request gets 404 for `GET`, `POST` and `DELETE`.
- With MCP enabled, `GET` and `DELETE` get 405.
- Changing the value in the config file takes effect without a restart.
- A non-boolean `enabled` is a config error.
- _(regression)_ Saving settings through the config editor keeps `mcp.enabled: false`.

### 2. A client sees only what it is allowed to

Tested through `automator://projects` and `automator://repositories`.

- Access rules 1 to 5, each with a user limited to one Project and a user with global access.
- Two `project` parameters show both Projects and nothing else; case is ignored.
- Unknown, unreadable and empty `project` values, and a `?projects=` typo, get the same 403.
- Paging: 25 visible Repositories give pages of 10, 10 and 5 with no item repeated or missed; exactly 10 give one page with a null `nextCursor`; hidden items do not shorten a page.
- Bare URI, invalid cursor, unknown parameter, and a Repository name containing a space, comma and `/`.
- Resource errors have the codes and `data` in Errors. No internal message appears.

### 3. A client can discover everything needed to create an Automation

- `automator://repositories/{name}` reflects Project overrides: two Repositories in different Projects report different providers and models.
- `automator://connections` returns only connections used by visible Repositories.
- `automator://agents` returns every Agent without its instructions.
- `connections` and `agents` page at 10.
- `resources/list`, `resources/templates/list` and server `instructions` describe every resource.
- `preview_target` returns kind, title and state for an MR and a PR; an unavailable preview still returns the kind. An invalid target, a hidden Repository and a user without `write` give errors.
- Rule 7 holds across all these responses, including a Repository whose folder is missing.

### 4. A client can create an Automation

- An MR, a PR, a Jira and a free-form target each create an Automation owned by the token's user.
- If storing the owner fails, no Automation is left behind.
- Name, interval (`30m`), model, Agent and initial review are stored.
- `precheckScript` and `precheckInstructions` are rejected and create nothing.
- Duplicate, invalid target, unknown model or Agent, disabled Jira, free-form without instructions, a missing field and a wrong type return a tool error with a code, a readable message and `isRetryable: false`, and create nothing.
- Access rules 5 and 6, with and without `project`; a hidden Repository answers `NOT_FOUND` without listing other names.

### 5. A client can see the state of Automations

- List and filter by state and Repository, alone, together and in either order; read one with its settings. Each list item's `uri` reads that item.
- `automations` and `needs-you` page at 10, and filters still apply on later pages.
- `automator://needs-you` shows reason and time, and only Automations in that state.
- Lists contain only visible Automations; a hidden id answers "not found".
- `precheckProblem` and `needsYouReason` containing a server path show `<path>`.

### 6. A client can manage an Automation

- `update_automation` changes name, instructions, interval, model and initial review. Omitted fields stay as they are; `null` restores the default or clears. A pre-check script cannot be changed or cleared.
- Pause, resume (with note and `runNow`), close, reopen and run now lead to the expected state or queued Run. Run now twice returns the same queued Run.
- A disallowed transition returns an invalid-state error and changes nothing.
- A busy database gives `UNAVAILABLE` and `isRetryable: true`; an unexpected failure gives `INTERNAL_ERROR` and `false` without internal details. Both are injected at the service call.
- Access rules 5 and 6 for every write tool, with and without `project`.

### 7. A client can read Run history

- Runs of one Automation, queued ones included, newest first, 10 per page; then one Run's details.
- A transcript longer than 20,000 characters pages; joining the pages gives the original text, including characters outside the basic multilingual plane.
- A Run with no transcript yet returns empty text and a null `nextCursor`; a growing transcript can be followed.
- Ad-hoc runs and hidden Runs, including their transcripts, answer "not found".
- A Run error containing a server path shows `<path>`.

### 8. It works on a real server and is documented

- Playwright test (`test/e2e/mcp.spec.ts`): against the built app, a client with a token reads a resource and creates an Automation through the same port as the web UI; without a token it gets 401.
- The only read-only tool is `preview_target`.
- Every write tool call, successful or not, writes one audit line with user, action, result code, Automation id when there is one, and Repository and target for create. It never contains instructions, `note` or `extraInstructions`.
- `automator.config.example.json` includes the `mcp` block.
- README: the `mcp.enabled` setting, endpoint, token setup, client configuration, `project` parameter, resource and tool list, and how to try it with MCP Inspector.
- By hand: connect MCP Inspector, read a resource and run a tool.
- By hand: from pi, OpenCode and Claude Code, read a resource and confirm the `?project=` restriction applies.
- `GLOSSARY.md` entry and a short ADR for the endpoint and its access rules.

### Results (2026-12-22)

- Goals 1 to 8 are implemented, one commit each.
- By hand, against the built app: MCP Inspector (CLI mode) read resources, listed templates and created an Automation. pi 1.10.0, OpenCode 2.3.2 and Claude Code each read `automator://repositories` with `?project=Demo` and did not see the Repository outside that Project. Copilot CLI is not installed, so it is unchecked.
- `test/e2e/smoke.spec.ts` "create form shows unknown repository error" fails in a checkout whose path contains spaces. This is not caused by this work.

## Risk to accept

MCP writes no code, but `instructions`, `note` and `extraInstructions` are prompts for a coding agent that has shell access on the server. A prompt injection in content an AI client reads could lead it to submit harmful instructions. A Run acts with the Automation owner's permissions and credentials, not the caller's. Users with `write` can already do all of this in the UI; the difference is that a model can now do it.
