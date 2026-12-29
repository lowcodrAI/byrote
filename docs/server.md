# byrote server

`byrote server` serves every tenant of one agent platform from one process, over the [v1 protocol](https://github.com/lowcodrAI/byrote/tree/main/protocol/v1). One database, one durable engine, one worker that fires every tenant's triggers. A tenant comes into being the first time the platform names it.

```bash
BYROTE_API_KEY=$(openssl rand -hex 24) npx byrote server --port 8321
```

That is all it needs: without `BYROTE_DATABASE_URL` it keeps its data in `.byrote/platform.db` (SQLite).

## Environment

| Variable | |
|---|---|
| `BYROTE_API_KEY` | Required, 16 characters or more. The platform sends it as `Authorization: Bearer`. |
| `BYROTE_APPROVER_KEY` | When set, only this key decides approvals and sends code-first drafts, and the API key cannot. It reads approvals, drafts and jobs, refuses drafts, and reaches no other route. Keep it away from anything an agent can reach. |
| `BYROTE_DATABASE_URL` | `postgres://…` for Postgres, with DBOS as the durable engine. Otherwise a SQLite path. |
| `BYROTE_CALLBACK_URL`, `BYROTE_CALLBACK_SECRETS` | The platform's callback, and its secrets, comma-separated: byrote signs with the first. `PUT /v1/callback` overrides both. |
| `BYROTE_LLM` | `callback`: `llm()`, `agent()`, compile and repair use the platform's model through `llm.complete`. A tenant's config can say otherwise with `"llm"`. |
| `BYROTE_HOST` | The address to listen on, `127.0.0.1` by default, so only this machine reaches it. `0.0.0.0` listens on every interface; the Docker image sets it, and compose publishes the port on this machine only. `--host` does the same. |
| `BYROTE_RUNS_PER_TENANT`, `BYROTE_RUNS_TOTAL` | Concurrent runs, per tenant (4) and in all (32), so one tenant cannot starve the others. |
| `BYROTE_MAX_BODY_BYTES`, `BYROTE_MAX_OUTPUT_BYTES` | Request bodies and recorded tool outputs, 1 MiB each by default. Over it: 413, `TOO_LARGE`. |
| `BYROTE_MAX_RECORDINGS`, `BYROTE_MAX_RECORDINGS_BYTES` | The recordings one compile or repair may read, the workflow's earlier ones among them: 100, and 32 MiB in all. Over it: 413, `TOO_LARGE`. |
| `BYROTE_SEND_LEASE_MS` | How long a code-first draft's send may go without a sign of life before it is taken as dead: 60000 by default. The sender renews it while it sends. |
| `BYROTE_SANDBOX` | `isolated-vm` or `quickjs` to require one. By default byrote uses isolated-vm and falls back to QuickJS when it cannot load. The server checks at start and says which: `byrote server on 127.0.0.1:8321 (postgres, sandbox isolated-vm)`. |
| `BYROTE_ALLOW_PRIVATE_URLS` | `1` lets a tenant's MCP server URL point at a private, loopback, link-local or reserved address. Off by default. Otherwise the address is checked on every connection, where the socket connects, so DNS rebinding cannot reach one. An IPv6 address that carries an IPv4 one (`::ffff:127.0.0.1`, `::ffff:7f00:1`, 6to4, NAT64) is refused like the address it carries. The body of an error answer from a tenant's server is not passed on to the tenant. |

The limits in this table are whole numbers. One that is not, or is 0, stops the server at start with an error that names it, rather than switching the limit off.

What a tenant controls is bounded too, so that it costs that tenant and no other:

- **Sandbox limits.** `limits` in the operator's `byrote.config.json` is the ceiling. A tenant can set lower values through `PUT /config`; a higher one is refused with a 422, and a version runs under the ceiling whatever limits it was compiled with.
- **Config.** `PUT /config` replaces the whole config. The one exception is `triggers`: leave it out and the triggers already set stay, here or through `/workflows/{name}/trigger`; send `{}` to clear them. Every field is checked when it is stored and again when the tenant is opened. A tenant whose stored config is wrong answers 422 until it is repaired with another `PUT /config`; the server starts for the others and names that tenant in the log.
- **Recordings.** A recording is parsed and cleaned on the thread that serves every tenant. So `POST /workflows/{name}/compile` first looks only at how many recordings it would read and how large they are, and answers 413 past `BYROTE_MAX_RECORDINGS` or `BYROTE_MAX_RECORDINGS_BYTES`, with the number and the limit. One named twice is read once. What is read is read one recording at a time, and other tenants' requests are served in between. Every repair adds the failed run to the workflow's recordings, and so does every compile that passes. At the limit, drop some with `DELETE /workflows/{name}/recordings/{id}`, or compile with `only`. `POST /investigations/{id}/repair` answers the same 413. So a workflow that is repaired unattended reaches the limit by itself: its next repair is refused, and the investigation stays open until some recordings are dropped or the limit is raised.
- **Type-check.** A module is type-checked in a process of its own: 512 MB, 20 s and 256 kB of source at most, four at a time. Past a limit, the module does not compile, and the error says which limit.
- **MCP servers.** One answer from a tenant's server is cut off at 32 MB, and its list of tools at 100 pages. A tool whose schema holds more than 50,000 keys and values, 256 kB of text or 64 levels is refused, by name, when it is listed.
- **Schemas.** A value is checked against a JSON Schema only if the schema holds at most 3,000 keys and values, 64 levels, 256 patterns, 64 alternatives in one `oneOf`, `anyOf` or `allOf`, and 256 kB of text. That goes for a module's `inputSchema`, a tool's schemas and the schema a module passes to `llm()`. Past a limit the value is invalid, and the error names the limit. The output schema byrote infers from what a tool returned always fits: it reads 16 levels, and leaves the deepest open when the whole would be too large.
- **Patterns.** A `matches` in a policy gets 100 ms on a call's arguments, and a JSON Schema 250 ms on a value, whatever in it is slow. Past that the call is denied, or the value invalid.

## Isolation

Every statement filters on the tenant, and each tenant's store is bound to its id. An id that belongs to another tenant answers 404, never 403, so a tenant cannot even learn that it exists. `DELETE /v1/tenants/{tenant}` erases every row of that tenant, in every table, and its records in the durable engine; `test/platform.test.ts` checks that nothing is left.

## Supabase

byrote runs on Supabase's Postgres as it is. Every `br_*` table has row-level security turned on and no policy, so `anon` and `authenticated` see nothing through the Data API, and byrote, which owns the tables, works as usual. `bench/supabase-rls.sh` shows it on Supabase's own image (`public.ecr.aws/supabase/postgres:17.11.0.006`) behind PostgREST: the platform suites pass, every `br_*` table reads `[]` as anon and as a signed-in user, and an insert is refused.

- Connect with the **session pooler**, port **5432**, or directly. Not the transaction pooler on 6543: DBOS and byrote's migration lock need a session.
- Turn on SSL: `?sslmode=verify-full&sslrootcert=/path/to/supabase-ca.crt`, with the CA certificate from the project's database settings.
- Keep the tables out of an exposed schema if you prefer: set `search_path` in the URL, `?options=-c%20search_path%3Dbyrote`, after `create schema byrote`.

Not verified here: a hosted Supabase project. The check above uses Supabase's image locally.
