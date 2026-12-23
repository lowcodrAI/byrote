# Configuration

`byrote.config.json` in the project folder. Every field is optional.

| Field | Default | |
| --- | --- | --- |
| `mcpServers` | from `.mcp.json` | same format. `${VAR}` and `${VAR:-default}` are filled in from the environment |
| `database` | `.byrote/byrote.db` | a SQLite path or a `postgres://` URL |
| `tenant` | `default` | written on every row |
| `policy` | reads allow, writes ask | see [Policy](./policy) |
| `effects` | `{}` | correct whether a tool is a `read` or a `write` |
| `idempotent` | `[]` | writes that are safe to retry with the same key |
| `llm.provider` | see below | `claude`, `codex`, `opencode`, `pi` or `anthropic` |
| `llm.model` | the provider's | |
| `llm.compile`, `llm.step`, `llm.agent` | the above | a different provider or model for compiling, `llm()` steps and recording |
| `limits.wallMs` | `300000` | per attempt |
| `limits.memoryMb` | `128` | |
| `limits.maxToolCalls` | `200` | per attempt |
| `sandbox.driver` | `auto` | `isolated-vm`, `quickjs` or `auto` |
| `retentionDays` | `30` | |
| `onFailure` | `"fail"` | `"agent"` lets an agent finish a run whose script failed. One value, or by workflow: `{ "*": "fail", "payouts-to-sheet": "agent" }`. See [Repair](./repair#agent-fallback) |
| `mcp.maxTools` | `10` | above this, agents get a search tool and a run tool |
| `mcp.waitSeconds` | `45` | how long an MCP call waits before it answers "running" |

Without `llm.provider`, byrote uses the Anthropic API if `ANTHROPIC_API_KEY` is set, and otherwise the first agent it finds installed.

## MCP servers

byrote connects over stdio (`command`) or streamable HTTP (`url`), in the protocol the server speaks: revision 2026-07-28, which has no handshake, or the revisions before it, which open with `initialize`. It asks the server which, so there is nothing to set. A server over stdio that ignores the question costs three seconds at each start; one that exits on it is started a second time. Over HTTP, a server that speaks the new revision can ask in a tool's schema (`x-mcp-header`) for an argument to be repeated in a request header, where a proxy in between may log it.

byrote tells a server that it cannot answer questions (elicitation, sampling, roots). A tool that needs one to be answered cannot be used in a workflow: a read fails, and a write [waits for a person](./architecture#durability).

## Environment

| Variable | |
| --- | --- |
| `BYROTE_DATABASE_URL` | overrides `database` |
| `BYROTE_TENANT` | overrides `tenant` |
| `ANTHROPIC_API_KEY` | for the `anthropic` provider |
