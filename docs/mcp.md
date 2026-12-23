# Workflows as MCP tools

An approved workflow can be one tool in your agent's list. The agent makes one call in place of redoing the steps.

```bash
npx byrote expose payouts-to-sheet
claude mcp add byrote -- npx -y byrote mcp
```

| Agent | Setup |
| --- | --- |
| Claude Code | `claude mcp add byrote -- npx -y byrote mcp` |
| Codex CLI | `codex mcp add byrote -- npx -y byrote mcp` |
| OpenCode | add a server under `mcp.servers` in `opencode.json`, with the command `npx -y byrote mcp` |
| Pi | add a server to `.pi/mcp.json`, with the command `npx -y byrote mcp` |

Only Claude Code has been measured end to end with `byrote mcp`. The others speak the same protocol. `byrote mcp` and `byrote proxy` answer clients of revision 2026-07-28 and of the revisions before it.

## What it saves

<!-- table:mcp -->

|  | Time | Tokens | Cost | Correct |
| --- | --- | --- | --- | --- |
| Claude Code does the task | 14.0 s | 10,662 | $0.058 | 5 of 5 |
| Claude Code calls the workflow | 6.2 s | 6,036 | $0.019 | 5 of 5 |

<sub>Whole sessions, medians, claude-opus-5-5, 2026-12-16. Reproduce: `npm run bench:mcp -- --runs 5 --task payouts-to-sheet`</sub>

<!-- /table -->

A model still reads the request and makes the call, so this is never free. For no model at all, use a [trigger](./workflows#triggers).

## What the agent gets

- One tool per exposed workflow, with the workflow's input schema. Above `mcp.maxTools` there is a search tool and a run tool.
- `byrote_run_status`, for a run that takes longer than `mcp.waitSeconds` or waits for a person.
- `byrote_record_start`, `byrote_record_call`, `byrote_record_stop`, `byrote_compile`, `byrote_verify`, to make a new workflow from the chat.

None of them approves, exposes or changes the policy. A new version waits until you run `byrote approve` in your own terminal. Read [where that stops](./threat-model#where-it-stops) if your agent has a shell.

## Retries

Each tool takes an optional `idempotency_key`. The same key returns the original run and writes nothing twice. The same key with another input is refused.

**Without a key, every call is a new run.** An agent that calls twice writes twice.
