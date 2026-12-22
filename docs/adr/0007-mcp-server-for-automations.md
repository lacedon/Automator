# MCP server for Automations

Outside AI agents need to create and manage Automations.

## Decision

- The web app serves Streamable HTTP at `/api/mcp`, stateless, with the official TypeScript SDK. There is no new port or process. `mcp.enabled` switches it off.
- Only Bearer access tokens authenticate. Any `Origin` header is refused, which rules out DNS rebinding.
- Permissions are the token user's. `?project=` narrows one client configuration; it is not a boundary against whoever holds the token. Hidden things answer "not found".
- Reading is through resources and changing through tools; `preview_target` is the one read-only tool.
- MCP cannot delete, and cannot write code: pre-check scripts stay a dashboard feature.
- URIs are matched by our own code (the SDK's query templates require every variable), and tool input is validated by our own handler (the SDK answers in plain text), so every failure has a `code` and `isRetryable`.
- Server paths are removed from fields Automator builds. Text written by users and agents is returned as is.

## Consequences

- `instructions`, `note` and `extraInstructions` let a model steer a coding agent with shell access. A token given to an AI client carries that risk.
- The server is stateless, so there are no resource subscriptions.
