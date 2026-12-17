---
name: byrote-platform
description: Run byrote as a multi-tenant HTTP server behind an agent platform, so the platform's users can turn their agents' recurring tasks into scheduled workflows - byrote server, the v1 control API, the signed callback (tools.list, tool.call, llm.complete, event), tenants and actors, the TypeScript (byrote/platform) and Python SDKs, approver key, Postgres or Supabase, Docker. Use when integrating byrote into a SaaS or agent product, writing the callback handler, deploying byrote server, or answering questions about the platform protocol. Not for one person's own workflows on their machine (byrote) or fixing a broken workflow (byrote-repair).
---

# byrote-platform: recurring tasks for every user of an agent platform

`byrote server` serves every tenant of a platform from one process. The platform keeps its tools, its users' connections and its model; byrote calls back to one signed URL for each tool call and model call, and posts events to it.

## Steps

1. **Start the server.** `docker compose up` from the repo (byrote server and Postgres 17), or `BYROTE_API_KEY=$(openssl rand -hex 32) npx byrote server` with SQLite. Set `BYROTE_APPROVER_KEY` so the key an agent can reach cannot approve. Every variable: [references/server.md](references/server.md).
2. **Answer the callback.** One handler on the platform: `callbackHandler` from `byrote/platform` (TypeScript) or the Python SDK in `sdk/python`. It checks the signature and runs the tool for `ctx.tenant` as `ctx.actor`. See [references/callback.md](references/callback.md).
3. **Make a task recurring.** Record the platform's agent doing the task once through the SDK, compile it (a job), have a person decide the approval, set the policy for unattended writes, then set a trigger. See [references/api.md](references/api.md).
4. **Handle what comes back.** Events at least once, deduplicated on `Byrote-Delivery`: `run.completed`, `run.failed`, `approval.requested` (with a `kind`), `investigation.opened`. `TOOL_AUTH` names the actor who must reconnect; then resume the run.

## Gotchas

- The approver key decides approvals. Never give it to an agent or put it where a tool call can read it.
- Tenant ids are opaque (`^[A-Za-z0-9_-]{1,64}$`) and appear on first use. Another tenant's id is a 404, never a 403.
- `tool.call` replies `{ output }` when done, `{ error }` only when the call had no effect (`auth` and `rate_limited` mean more). A write that partly happened must never come back as an error. A timeout or 5xx is an unknown outcome: a write not marked idempotent then waits for a person, never retried on its own. Details: [references/callback.md](references/callback.md).
- A tenant's MCP servers set through the API must be HTTP, and private addresses are refused unless `BYROTE_ALLOW_PRIVATE_URLS=1`.
- `DELETE /v1/tenants/{tenant}` erases every row of the tenant, and its durable-engine records. There is no undo.
