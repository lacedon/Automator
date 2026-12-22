# 111 / T3: native sub-agent mechanisms per provider

Research only. Feeds AC39-AC44 of issue #111 (section F). Date: 2026-12-22.

Evidence labels: **[V-local]** verified by running the installed CLI on this machine, **[V-doc]** read in the vendor's current docs, **[U]** unverified (no CLI installed, or docs silent). Anything marked [U] needs a spike before implementation.

Installed on this machine: Claude Code 2.1.345, pi 1.10.0, opencode v2.3.2. **Not installed: Codex, Copilot** (their rows rest on docs only).

## 0. Constraints from the code base

- Every provider process is started through `spawnChild` (`src/core/runs/childProcess.ts`). `childEnv` deletes every env var whose name looks like a credential (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_CREDENTIALS`, plus `secrets.envNames`; Copilot token names are kept only for Copilot). A per-process mechanism must therefore not depend on a credential-looking env name, and must not move the directory that holds the provider's login (that would change auth). Plain `*_HOME` / `*_CONFIG_DIR` / `*_CONFIG_CONTENT` names survive the filter.
- One-shot launchers: `claudeCodeLauncher.ts`, `codexLauncher.ts`, `copilotLauncher.ts`, `opencodeLauncher.ts`, `piLauncher.ts` each build `args` and call `spawnChild`. Interactive Chats: `acpDriver.ts` (`acpCommand()` returns `{bin,args}` for copilot/opencode/claude-code/codex; claude-code and codex run through ACP adapters `@agentclientprotocol/claude-agent-acp` and `@agentclientprotocol/codex-acp`, started with **no args**) and `piRpcDriver.ts` (`pi --mode rpc --no-extensions -e <automator extension> ...`, env carries `AUTOMATOR_CHAT_TOOL`).
- Tool policy today: `runs.denyTools` makes Claude Code, Codex and opencode launchers fail with `PROVIDER_CAPABILITY_UNSUPPORTED`; pi maps it to `--exclude-tools`; Copilot maps it to `--deny-tool`. Agent `allowedTools`/`blockedTools` ("custom tools") are rejected for every provider except Copilot (`runExecutor.ts` ~l.407, `toolPolicy.ts unsupportedPolicy`). Interactive mode answers permission requests by `permissionDecision` in the ACP driver, so tool use by an ACP provider is decided in Automator.
- Consequence for AC41: whenever a Run reaches the point of exposing sub-agents, `runs.denyTools` is either empty (Claude/Codex/opencode) or already enforced globally on the process (pi, Copilot). The main open question per provider is whether the _sub-agent_ inherits that, and whether the sub-agent's own allow/deny list can be expressed.

## 1. The ~/.agents/agents file format and field translation

Real files (7 of them) look like:

```
---
name: tl-planner
description: Interviews the user ...
model: github-copilot/claude-opus-5.5     # provider-specific
capability: all
---
<markdown body = instructions>
```

Rules common to all providers (recommended):

| Source field                              | Translation                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                    | Agent identity. Always valid per `^[A-Za-z0-9][A-Za-z0-9._-]*$`, safe as a file stem and accepted by every provider below.                                                                                                                                                                                                                                                                                                                                                             |
| `description`                             | Required by Claude Code (agent skipped without it) and Copilot; recommended elsewhere. Empty -> `Automator agent <name>` (AC30).                                                                                                                                                                                                                                                                                                                                                       |
| body                                      | System prompt / developer instructions of the sub-agent.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `model`                                   | **Do not translate.** The value is provider-specific (the sample uses a Copilot-style id that Claude/Codex reject). Omit it so the sub-agent inherits the Run's model. Claude also accepts `inherit`.                                                                                                                                                                                                                                                                                  |
| `capability`, `runtime`                   | Dropped (preserved on disk only).                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `allowedTools` / `blockedTools` / `tools` | Per-provider, see sections 2-6. Tool names are stored verbatim and are in whichever vocabulary the author used; no provider shares a vocabulary (Claude: `Read`, `Bash(git *)`; Copilot: aliases `read/edit/search/execute/agent/web/todo` plus `shell(...)` patterns in CLI flags; opencode: actions `bash/read/edit/browser/...`; pi: `read,bash,edit,write,grep,find,ls`). Translation therefore passes names through verbatim and the unmatched/unknown ones become AC41 warnings. |
| Run's own agent                           | Excluded from the sub-agent list (AC40).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Effective policy                          | `own ∩ RunAgent` plus `runs.denyTools` (AC41). Compute allow-list intersection and deny-list union once in Automator, then hand each provider the result.                                                                                                                                                                                                                                                                                                                              |

## 2. Claude Code (installed 2.1.345)

**Native way:** the `Agent` tool (alias `Task`) delegates to a named subagent. [V-doc]

**Per-process mechanism: `--agents <json-or-file>`.** [V-local: present in `claude --help`] [V-doc: "for the current session only. Nothing is saved to disk"]. With `-p` it accepts a **path to a JSON file** (v2.1.281+, ok on 2.1.345), so no argv-size or process-list exposure: write `dataDir/runs/<id>/subagents/agents.json` and pass its path. No env var, no change to `~/.claude`, to the Repository, or to auth. Concurrent-safe (it is a per-invocation flag).

Format (JSON object keyed by name): `{"<name>": {"description", "prompt", "tools": [...], "disallowedTools": [...], "model", "permissionMode", "maxTurns", "skills", "mcpServers", ...}}`. `prompt` replaces the markdown body. [V-doc] Markdown files in `.claude/agents/` and `~/.claude/agents/` use the same fields as frontmatter (`name` and `description` required; `tools` comma string or list; `disallowedTools`; `model`).

**Tool policy:** `tools` = allowlist, `disallowedTools` = denylist, applied first; both per sub-agent, so `allowedTools -> tools` and `blockedTools -> disallowedTools` map 1:1. A specifier in `disallowedTools` (e.g. `Bash(git push *)`) removes the **whole** tool (over-blocks, fail-closed); pattern-level denial needs `permissions.deny` in settings. [V-doc] Process-wide `--disallowedTools` / `--allowedTools` / `--settings '{"permissions":{"deny":[...]}}'` exist [V-local: flags in help] and apply to subagent calls too [U for subagent inheritance; standard permission model]. Note the launcher currently refuses `runs.denyTools`; the flag `--disallowedTools` could lift that, but that is outside T3 and would be a separate change.
Permission mode: under `--permission-mode bypassPermissions` (what the launcher uses) the sub-agent's `permissionMode` is ignored and it inherits bypass; only tool lists restrict it. [V-doc]

**Precedence:** managed settings > `--agents` > project `.claude/agents` > `~/.claude/agents` > plugins. [V-doc] So the injected agent **beats** the user's same-named agent without touching it. Good for "files win". **Caveat:** this precedence is verified only from the vendor documentation, not by a local test.

**Depth:** subagents can nest up to 3 levels; `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` env disables nesting [V-doc], and/or add `Agent` to each sub-agent's `disallowedTools`. The env var has no credential-like name, so it survives `childEnv`.

**Run's own agent not offered to itself:** just omit it from the JSON.

**Interactive Chat:** `acpCommand` starts the claude-agent-acp adapter with no args, so `--agents` cannot be added. The adapter forwards `_meta.claudeCode.options` from `session/new` to the Claude SDK (`agents` is an SDK option); `disallowedTools` there is merged [U: from a third-party README/search snippet, not verified against the installed adapter]. Plan: send `_meta.claudeCode.options.agents` in `session/new` (spike needed), no CLI/env change. The adapter's own `claudeCode.configDir` must NOT be used (moves auth).

**Enforcement gaps (feed AC41):** none for allow/deny by tool name. Warn only for (a) specifier patterns in `blockedTools` (`Bash(...)`): enforced as whole-tool denial (stricter than asked), (b) `permissionMode` ignored under bypass (not an Automator rule, no warning needed), (c) `runs.denyTools` patterns: depends on `--disallowedTools` inheritance (U).

**Recommended approach:** `--agents <file>` for one-shot; `_meta.claudeCode.options.agents` for Chat; set `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`.

## 3. Codex (NOT installed; docs only)

**Native way:** custom subagents are standalone **TOML** files in `~/.codex/agents/` or project `.codex/agents/`. Required fields `name` (source of truth, not file name), `description`, `developer_instructions`; optional `model`, `model_reasoning_effort`, `model_reasoning_summary`, `model_verbosity`, `features.*` (`shell_tool`, `apps`, `plugins`, `memories`, `request_permissions_tool` = false), `skills.*`. Global `[agents]` in `config.toml`: `enabled`, `max_concurrent_threads_per_session` (alias `max_threads`), `default_subagent_model`, ... A custom agent named like a built-in (`explorer`) replaces it. [V-doc: learn.chatgpt.com subagents page]

**Per-process mechanism: none documented.**

- `.codex/agents/` is inside the Repository -> forbidden (and only loaded for trusted projects).
- `~/.codex/agents/` is the user's folder -> forbidden.
- `CODEX_HOME` is documented as the directory for `config.toml`, history, logs, caches and `auth.json` (file credential store; otherwise OS keyring) [V-doc config-advanced]. Pointing it at a temp dir relocates sessions (breaks `codex exec resume <thread>`, which the launcher relies on) and, for file-based auth, drops the login. Re-linking `auth.json`/`config.toml`/`sessions` by symlink would work in principle but edits the user's auth wiring: rejected by (b).
- `-c key=value` (per-run config override, TOML values) is documented [V-doc], but no doc says agent roles can be declared through it. From memory of the Codex source there is an `[agents.<name>]` table with `description` and `config_file`; **[U, not found in current docs]**. If real, `-c 'agents.<name>.config_file="<runDir>/subagents/<name>.toml"' -c 'agents.<name>.description="..."'` would be the ideal per-process path (flag only, no auth impact). Needs a spike once `codex` is installed.

**Tool policy:** cannot be enforced. Subagents inherit the parent's sandbox/approval; `sandbox_mode`, `approval_policy`, `mcp_servers` in an agent file are ignored; only `features.*` can remove capabilities (shell, apps...). No per-tool allow/deny list and no `denyTools` concept. [V-doc] Also the launcher already refuses `runs.denyTools` for Codex.

**Precedence:** custom beats built-in; vs the user's own file of the same name: [U].
**Depth:** `max_depth` setting exists in community material but not on the official page [U].

**Chat (codex-acp):** no flags are passed; `-c` could be added to `acpCommand` if the one-shot spike succeeds [U].

**Enforcement gaps:** all of allow list, deny list, `denyTools` (warn on each non-empty part). Mapping `blockedTools: [Bash]` -> `features.shell_tool=false` is possible but coarse and Codex-specific; recommend warning rather than guessing.

**Recommended approach:** v1 = documented **"no sub-agents" limitation** for Codex (Run still starts, a Settings note + log line). Add a spike task: with `codex` installed, test `-c agents.*` and, failing that, accept the limitation. Do not use CODEX_HOME relocation.

## 4. pi (installed 1.10.0)

**Native way:** **none built in.** Sub-agents exist only as extensions (the upstream `examples/extensions/subagent` and npm packages such as `pi-subagents`, which this machine has installed as a _user_ package in `~/.pi/agent/settings.json`; the example reads `~/.pi/agent/agents/*.md` with frontmatter `name`, `description`, `tools`, `model`, and spawns a separate `pi` process per sub-agent). [V-doc for the example; V-local that `pi-subagents` is installed]

**Per-process mechanism: Automator supplies its own extension.** pi already supports `-e/--extension <path>` [V-local help], `--no-extensions`, `--append-system-prompt <text-or-file>`, `--tools <allowlist>`, `--exclude-tools <denylist>`, `--agent-dir`/`PI_CODING_AGENT_DIR` (do NOT use: it is the auth/settings dir). The chat driver already ships an Automator extension (`automatorExtensionPath()`, env `AUTOMATOR_CHAT_TOOL`). Plan: extend that pattern with a `subagent`-style tool registered by an Automator-owned extension that reads a JSON manifest from `dataDir/runs/<id>/subagents/` (path in env, e.g. `AUTOMATOR_SUBAGENTS`, not credential-like) and runs `pi --mode json -p --no-extensions --no-session --model <inherit> --append-system-prompt <file> --tools <allowed> --exclude-tools <denied> "<task>"` as a child. No auth change (child inherits env incl. whatever auth pi finds, same as parent), no user folders, concurrent-safe (per-run manifest).

**Tool policy:** fully enforceable because Automator controls the child's argv: `allowedTools -> --tools`, `blockedTools + runs.denyTools -> --exclude-tools` (the latter "applies to all tools, MCP included" [V-local help]). The Run agent's own policy is intersected by Automator before writing the manifest. Caveat: pi tool-name vocabulary (`read,bash,edit,write,grep,find,ls`) differs from other providers' names; unknown names simply match nothing (allowlist then yields no tools -> warn on names pi does not know).

**Precedence:** no conflict with the user's agents because Automator's tool resolves names only from its own manifest. But in the **one-shot launcher user extensions are loaded** (no `--no-extensions`), so a user-installed `pi-subagents` may also offer their own sub-agents from `~/.pi/agent/agents`; both tools would coexist. Decide: leave as is (one-shot) and name our tool distinctly (`automator_subagent`). Chat already disables user extensions.

**Depth:** the child runs with `--no-extensions`, so it has no sub-agent tool: depth 1 by construction.

**Chat (piRpcDriver):** same extension, env var added to the existing env object next to `AUTOMATOR_CHAT_TOOL`.

**Enforcement gaps:** none for tool lists (own argv). Warn only for unknown names. Needs new extension code (largest implementation item of the five, but fully under our control).

**Recommended approach:** Automator-owned extension + per-run manifest, children spawned with `--tools/--exclude-tools`.

## 5. Copilot (NOT installed; docs only)

**Native way:** custom agents = `*.agent.md` (or `.md`) with YAML frontmatter; Copilot delegates automatically to a sub-agent (own context window) when the description fits, or the user selects with `/agent` / `--agent <name>`. [V-doc]
Frontmatter: `description` (required), `name` (display only; does **not** affect identity), `tools` (list or comma string; omitted or `["*"]` = all; `[]` = none; unknown names ignored), `model`, `strict-tools-list` (delegated sub-agent gets only the listed tools), `model-policy`, `include-custom-instructions`, `disable-model-invocation`, `user-invocable`, `mcp-servers`, `target`. Prompt up to 30,000 chars. Identity = **file name** minus `.agent.md`/`.md`. Tool aliases: `execute, read, edit, search, agent, web, todo`; MCP as `server/tool`. [V-doc]

**Locations:** project `.github/agents/` (Repository tree -> forbidden), user `~/.copilot/agents/` (user folder -> forbidden). **There is no documented flag or env var that adds an agents directory.** [V-doc, explicitly absent]

**Candidate per-process mechanisms:**

1. `COPILOT_HOME` [V-doc: "replaces the entire ~/.copilot path"]. The directory holds `config.json` (documented as internal state: authentication, installed plugins, trusted folders), `settings.json`, `mcp-config.json`, `permissions-config.json`, sessions (`session-state/`, needed for `--session-id` resume) and `agents/`. A temp COPILOT_HOME loses the interactive login (unless auth is purely via `COPILOT_GITHUB_TOKEN`/`GH_TOKEN`, which the launcher preserves through `preserveCopilotAuth`), settings, MCP config and sessions. Copying or symlinking those files in = touching auth wiring. **Rejected unless a spike shows the token-only case is the supported setup.** [U for actual login storage: keychain vs config.json]
2. `--add-dir <path>`: the launcher already passes `--add-dir <runDir>`. The CLI reference documents the `/add-dir` **slash command** as loading `.github/` and `.claude/` agents/config from the added directory as "trusted configurations"; the **startup flag** is documented only as a file-access allowlist. If the flag behaves like the slash command, putting `<runDir>/subagents/.github/agents/<name>.agent.md` would give a per-process, outside-Repository, no-auth-change mechanism. **[U, spike needed.]** The same folder trust prompt may apply (`--no-ask-user` run).

**Precedence:** for the same **ID** the _personal_ `~/.copilot/agents` agent wins over the project one [V-doc]. An agent we inject through an added dir would likely rank like a project agent, i.e. **lose** to a user agent with the same file name [U]. Cannot be changed; mitigation = detect a same-named file in `~/.copilot/agents` (read-only check) and warn, or fall back to no injection for that name.

**Tool policy:** `tools` is an allowlist only (no per-agent denylist). `blockedTools` must be translated by subtracting from an alias set (needs a vocabulary map; lossy). `strict-tools-list: true` makes the sub-agent get only the listed tools. Process-level `--allow-tool/--deny-tool` (already built by `copilotToolArgs`/the launcher; `runs.denyTools` -> `--deny-tool`) is documented for the session; whether it also binds delegated sub-agents is [U]. Copilot is the only provider where the existing main-agent policy is already enforced.

**Depth:** nested sub-agents are shown as a tree in the tasks dialog (they exist); no documented limit/flag [U]. Subagents cannot use `ask_user`.

**Chat:** `copilot --acp` (same flags apply to `acpCommand`).

**Enforcement gaps:** `blockedTools` patterns with arguments (`shell(git push)`), names outside the alias vocabulary (silently ignored by Copilot = fail-open!, so we must warn per unknown name), `denyTools` inheritance (U).

**Recommended approach:** spike `--add-dir`-based agent discovery; if it works use it with `strict-tools-list: true`; otherwise document the **"no sub-agents" limitation** for Copilot. Never use COPILOT_HOME relocation by default.

## 6. opencode (installed v2.3.2, the V2 schema)

**Native way:** agents (markdown or JSON); `mode: subagent` agents are invoked by the primary agent through the `subagent` tool, in child sessions with their own permissions; access is gated by `subagent` permission rules on the parent. [V-doc opencode.ai/docs/agents, matches the installed v2 CLI]
File: markdown, body = system prompt. Frontmatter: `description`, `mode` (`primary`/`subagent`/`all`), `model` (`provider/model#variant`), `permissions` (ordered list of `{action, resource, effect}`; replaces old `permission`), `steps`, `hidden`, `disabled`, optional `name` (default ID = relative path). JSON form: `agents.<id>` with `system` instead of body.

**Per-process mechanisms (VERIFIED locally on v2.3.2):**

- `OPENCODE_CONFIG_CONTENT='{"agents":{"x":{"description":"..","mode":"subagent","system":".."}}}'`: `opencode --standalone debug agents` listed `x` with the right fields. [V-local]
- `OPENCODE_CONFIG_DIR=<dir>` with `<dir>/agents/<name>.md`: listed. [V-local]
- **Critical:** both work **only with `--standalone`** (private server). Without it, `opencode debug agents` talks to the shared **background service** and the env was ignored (0 matches). [V-local] Neither launcher passes `--standalone` today (`opencode --auto run ...`, `opencode acp`). So the implementation must add `--standalone` to `run`, and for `opencode acp` it must be checked whether ACP uses the service [U; `acp` has no `--standalone` flag listed in its own help, global flag exists].
- Auth: opencode credentials live in the data dir (`~/.local/share/opencode`, `opencode.db`), not the config dir; neither env var moves it. `OPENCODE_DB` exists and must stay untouched. Sessions stay in the shared DB [U: that `--standalone` resumes the same sessions; test `--session`]. Concurrency: one private server per process.
- `OPENCODE_CONFIG_CONTENT` needs no file at all (no cleanup), but is visible in `ps -E`/argv-env of a same-user process; instructions are not secret. Use `OPENCODE_CONFIG_DIR` + files if the prompt may be large (env size limits).

**Precedence [V-local]:** CONFIG_CONTENT > CONFIG_DIR file; and CONFIG_DIR file (value `probe`) overrode a same-named file in a user dir (my test redirected HOME; moderate confidence, and only for scalar fields such as the description; permission and other merged keys were not tested). The vendor docs say definitions merge in config order, later scalars replace earlier ones, and permission rules **append**, last matching rule wins. So the user's same-named agent is overridden for scalars (description/system) but its `permissions`/other keys would **merge** in: emit full explicit fields for ours; the merged permission list is the one gap (a user rule can still add `allow`). [Merge semantics V-doc; merge of user-vs-injected perms U]

**Tool policy [V-local]:** `permissions: [{action: bash, resource: "*", effect: deny}]` in an agent file is accepted and appended after the defaults (`*` allow, `.env` read `ask`, ...; last match wins). So `blockedTools -> effect: deny` rules, `allowedTools -> deny "*" then allow each` (order matters, deny first). Action vocabulary is opencode's (`bash`, `read`, `edit`, `browser`, `subagent`, ...); verbatim Claude names such as `Bash(git *)` will not match -> warn. Note `--auto` (launcher) "auto-approves permissions not explicitly denied", so explicit denies are honoured.
**Depth / own agent:** give every injected sub-agent `permissions: [{action: subagent, resource: "*", effect: deny}]` (depth 1) and on the primary allow only the injected names via `subagent` rules. [V-doc for the rule shape]

**Version gating:** v1 opencode (`.opencode/agent`, `agent` key, `tools`/`permission` maps) uses a different schema; the installed 2.3.2 is v2. Detect via `opencode --version`; a v1 config would be silently ignored/erroring. Label: only v2 verified.

**Enforcement gaps:** `runs.denyTools` for the sub-agent can be expressed as `deny` permission rules (the main process still cannot enforce it, which is why the launcher rejects the setting); name-vocabulary mismatches; user-rule merge.

**Recommended approach:** `OPENCODE_CONFIG_DIR=<runDir>/subagents` (agents/*.md) or `OPENCODE_CONFIG_CONTENT`, plus `--standalone`, subagent permission rules for depth and for hiding the Run's own agent; v2 only.

## 7. Summary table

| Provider          | Mechanism (per process)                                                                                                   | Verified?                                  | Translation                                                                                                                                                          | Precedence vs user's same name                                      | Enforcement gaps (AC41 warnings)                                                                                                     | Recommendation                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Claude Code       | `--agents <file.json>` with `-p`; Chat: `_meta.claudeCode.options.agents` in ACP `session/new`                            | Flag: V-local+doc. ACP `_meta`: U          | name->key, body->`prompt`, description, `allowedTools->tools`, `blockedTools->disallowedTools`, drop `model`, set depth env `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` | Ours wins (`--agents` > project > user)                             | Argument patterns in `blockedTools` over-block whole tool; `denyTools` inheritance U                                                 | Implement (one-shot now; Chat after `_meta` spike)                                       |
| Codex             | None documented. Maybe `-c agents.<n>.config_file=...`                                                                    | U (not installed; not in docs)             | TOML `name`, `description`, `developer_instructions`; no tools                                                                                                       | Custom beats built-in; user file U                                  | Cannot enforce allow, deny or `denyTools` at all (sandbox inherited, `features.*` only)                                              | "No sub-agents" limitation v1; spike `-c` when Codex is installed; do not use CODEX_HOME |
| pi                | Automator extension via `-e` + per-run manifest; children spawned with `--tools/--exclude-tools`                          | pi flags V-local; extension design is ours | manifest of name/description/body/tools; drop `model`                                                                                                                | No conflict (own tool name); user extensions still load in one-shot | None for lists (we own argv); warn on unknown tool names                                                                             | Implement (most code, full control)                                                      |
| Copilot           | Unknown: `--add-dir <runDir>` possibly loads `<dir>/.github/agents/*.agent.md`; COPILOT_HOME rejected (moves login/state) | U (not installed; docs silent on the flag) | `<name>.agent.md`, `description`, `tools` alias list, `strict-tools-list: true`, drop `model`                                                                        | User `~/.copilot/agents` wins over project-level (ours loses)       | No denylist in frontmatter (subtract from allowlist), unknown tool names silently ignored, arg patterns, `--deny-tool` inheritance U | Spike `--add-dir`; if it fails, "no sub-agents" limitation                               |
| opencode (v2.3.2) | `OPENCODE_CONFIG_DIR` (agents/*.md) or `OPENCODE_CONFIG_CONTENT`, **requires `--standalone`**                             | V-local (run), `acp` U                     | `mode: subagent`, `description`, body->`system`, `permissions` rules, drop `model`                                                                                   | Ours replaces scalars; permission rules merge/append with user's    | Vocabulary mismatch, merged user rules, `acp` may use shared service                                                                 | Implement with `--standalone`; v2 only; verify `acp`                                     |

## 8. Suggested shared design

A `subagents` module (e.g. `src/core/runs/subagents/`) that: resolves the list (valid, non-shadowed, non-duplicate, minus Run's own agent), computes the effective policy per sub-agent (AC41), calls a per-provider adapter returning `{args, env, files, warnings}`, and owns the temp dir `dataDir/runs/<id>/subagents` (Chats: per session process, removed on stop, idle stop, crash recovery and worker restart, AC43). Launchers append `args`/`env` before `spawnChild`; `acpCommand`/`piRpcDriver` do the same plus the ACP `_meta` for claude-code. Warnings go through the existing Run log; Settings list the static per-provider gap table above. Add one capability flag per provider (`supported | unsupported(reason)`) so AC39's "documented no sub-agents limitation, Run still starts" is a data-driven path.

## 9. Open spikes (blockers for the [U] cells)

1. Codex: does `-c agents.<n>...` accept role definitions? Needs `codex` installed.
2. Copilot: does the `--add-dir` startup flag load `.github/agents`? Where does the login live (keychain vs `config.json`)? Does `--deny-tool` bind sub-agents?
3. claude-agent-acp: accepts `_meta.claudeCode.options.agents`?
4. opencode: does `opencode acp` honour the env without `--standalone`? Are sessions shared between `--standalone` and service (`--session` resume)?
5. Claude: does `--disallowedTools` bind subagent calls (would also lift the current `runs.denyTools` rejection)?

## Sources

- Claude Code subagents docs: https://code.claude.com/docs/en/sub-agents
- opencode agents/config docs: https://opencode.ai/docs/agents/ , https://opencode.ai/docs/config/
- Copilot: https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/create-custom-agents-for-cli , https://docs.github.com/en/copilot/reference/custom-agents-configuration , https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
- Codex: https://learn.chatgpt.com/docs/agent-configuration/subagents , https://learn.chatgpt.com/docs/config-file/config-advanced
- pi subagent example: https://unpkg.com/@earendil-works/pi-coding-agent@0.83.0/examples/extensions/subagent/README.md
- Local probes: `claude --help`, `pi --help`, `opencode run --help`, `opencode [--standalone] debug agents` with `OPENCODE_CONFIG_DIR` / `OPENCODE_CONFIG_CONTENT`.
