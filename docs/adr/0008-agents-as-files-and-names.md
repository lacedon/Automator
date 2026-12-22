# Agents as files, identified by name

Supersedes [ADR 0003](./0003-local-agent-prompt-configuration.md).

Agents used to exist only as rows in SQLite, referenced by integer `agent_id`. Agent apps such as Claude Code, Codex, pi, Copilot and opencode already read agents from markdown files, so the same set can now be used inside and outside Automator.

## Decision

- An Agent is either a markdown file in `agents.dir` (default `~/.agents/agents`; `~` is expanded and relative paths resolve against `configDir`) or a row in SQLite. `agents.source` selects `db` (default, today's behaviour), `files` or `both`; `agents.saveTo` (`file` or `db`) picks the target for new Agents in `both`. The section is global only and cannot be overridden per Project.
- Identity is the **name**, unique case-insensitively across all sources and stored by Automations, Runs, Chats and assignments instead of `agent_id`. A valid name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, is at most 100 characters long and is not `README` in any case, so it is always a safe file stem and its file is never mistaken for the folder's readme (the folder reader ignores `README.md`). A file's name is its frontmatter `name`, else its file name without `.md`; a file without frontmatter is an Agent whose instructions are the whole file.
- In `both`, a file shadows a DB Agent of the same name; the shadowed one is marked in the UI. Two files with the same name are both reported and neither can be selected. Invalid files are skipped and reported without affecting the others.
- Renaming a DB or file Agent updates its references and records `old -> new` in the `agent_renames` alias table. A name that does not resolve follows the alias chain, so old follow-ups, Chat timers and finished Runs keep working; a live Agent holding the old name wins. Renames made by editing a file by hand are not tracked.
- A Run, Chat or Automation naming an Agent that no active source holds fails with `AGENT_NOT_FOUND` before any provider starts. There is no fallback to assignments. An assignment naming a missing Agent behaves like a cleared one.
- Optional frontmatter keys `allowedTools` / `blockedTools` (`tools` is an alias for `allowedTools`) set the tool policy; unknown keys such as `model`, `capability` and `runtime` are preserved, not interpreted. Saves keep unknown keys, are atomic, and fail with `CONFLICT` if the file changed on disk.
- The contents of `agents.dir` are trusted policy at the same level as DB Agents, as ADR 0003 held for SQLite. Writing to it needs global admin rights ([ADR 0005](./0005-authenticated-shared-installation.md)). Fixed code-owned safety rules and `runs.denyTools` still take precedence over any Agent's instructions or tool policy.
- Agents are also exposed as sub-agents in a Run, natively for each provider and with a per-process mechanism (a CLI flag, or an env var pointing at a temporary folder under `dataDir/runs/<id>`) that does not change auth and never touches the user's provider folders or the Repository. A sub-agent's effective policy is the intersection of its own policy, the Run Agent's policy and `runs.denyTools`. Where a provider cannot enforce part of it, a warning naming the provider and the rule goes to the Run log and Settings, and the sub-agent is still exposed. Codex has no per-process mechanism and cannot enforce any tool list, so v1 ships it with a documented no-sub-agents limitation (the Run still starts). Copilot also has no verified per-process mechanism (an `--add-dir` approach was only a hypothesis in the investigation and is not used), so it ships with the same documented no-sub-agents limitation. For Claude Code, one-shot Runs use the verified `--agents` flag; interactive Chats pass the sub-agents through ACP `_meta`, which is an unverified spike (Settings marks it "Unverified"). opencode is supported on v2 only. See `docs/investigations/111-provider-subagents.md`.

## Consequences

- A migration at version update normalizes existing DB Agent names (`Default / MR Watch` becomes `default-mrWatch`, collisions get `-2`, `-3`), replaces `agent_id` with names, and records every rename in `agent_renames` so old references resolve.
- Old `/settings/agents/<id>` URLs break; Agent URLs use the encoded name. Telegram buttons use a short index instead of the name, and in-flight wizard state is reset.
- The MCP `create_automation` tool takes `agent` (a string); `agentId` is rejected.
- Changing `agents.source` can leave Automations, assignments and open Chats unresolved; the config editor asks for confirmation with counts first.
- Edits to an Agent affect new Interactive Chats only, because instructions go out on the first turn.
- Agent files are not synchronized by Automator; backing up `agents.dir` is the owner's responsibility, as with the database. The rest of ADR 0003 stands: Repository and Workflow type assignments and operation templates stay in SQLite, and the legacy prompt files stay retired.
