# byrote server

```bash
BYROTE_API_KEY=$(openssl rand -hex 24) npx byrote server --port 8321
```

| Variable | |
| --- | --- |
| `BYROTE_API_KEY` | Required, 16 characters or more. Sent as `Authorization: Bearer` |
| `BYROTE_APPROVER_KEY` | Only this key decides approvals; the API key cannot |
| `BYROTE_DATABASE_URL` | `postgres://…` for Postgres with DBOS as the durable engine; otherwise a SQLite path |
| `BYROTE_CALLBACK_URL`, `BYROTE_CALLBACK_SECRETS` | The platform's callback and its secrets, comma-separated; byrote signs with the first. `PUT /v1/callback` overrides both |
| `BYROTE_LLM` | `callback`: `llm()`, `agent()`, compile and repair use the platform's model through `llm.complete` |
| `BYROTE_RUNS_PER_TENANT`, `BYROTE_RUNS_TOTAL` | Concurrent runs, per tenant (4) and in all (32) |
| `BYROTE_JOBS_PER_TENANT`, `BYROTE_JOBS_TOTAL` | Concurrent jobs (compile, verify, repair, code-first), per tenant (2) and in all (16). Eight busy tenants keep the others waiting: set the total to tenants times the first number. Confirmed sends have slots of their own, outside the total |
| `BYROTE_JOBS_WAITING` | Jobs one tenant may have waiting (20), and as many sends; over it, 429 `TOO_MANY_JOBS` |
| `BYROTE_MAX_BODY_BYTES`, `BYROTE_MAX_OUTPUT_BYTES` | 1 MiB each by default; over it, 413 `TOO_LARGE` |
| `BYROTE_MAX_RECORDINGS`, `BYROTE_MAX_RECORDINGS_BYTES` | Recordings one compile or repair may read, the workflow's earlier ones among them (100, 32 MiB in all); over it, 413 `TOO_LARGE` |
| `BYROTE_SANDBOX` | `isolated-vm` or `quickjs` to require one |
| `BYROTE_ALLOW_PRIVATE_URLS` | `1` lets a tenant's MCP URL point at a private address |

Run one server process for each database: a second one marks the first one's unfinished jobs as failed.

On Supabase's Postgres every `br_*` table has row-level security on and no policy, so the Data API sees nothing.

Full reference: https://github.com/lowcodrAI/byrote/blob/main/docs/server.md
