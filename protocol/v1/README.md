# byrote protocol, version 1

How an agent platform adds recurring tasks with byrote. One byrote server serves every tenant of one platform. The platform drives it over HTTP, and byrote calls the platform back to list and run tools.

The contract is [`openapi.yaml`](openapi.yaml) and the JSON Schemas in [`schemas/`](schemas/): the server, the SDKs and [`../conformance/`](../conformance/) follow them, and the conformance suite checks every reply against them. SDKs: TypeScript (byrote itself) and Python (`sdk/python`). Any other language implements the callback from `openapi.yaml`, and the conformance suite checks it. Within v1, changes are additive only: new endpoints, new optional fields, new event types.

## Control API: platform to byrote

- **Auth.** `Authorization: Bearer <BYROTE_API_KEY>`. If `BYROTE_APPROVER_KEY` is set, deciding an approval and sending a code-first draft require that key, and the main key can do neither. The approver key reaches only `GET /approvals`, `GET /approvals/{id}`, `POST /approvals/{id}/decide`, `GET /code-first/{id}`, `POST /code-first/{id}/send`, `POST /code-first/{id}/refuse` and `GET /jobs/{id}`; any other route answers it 403. It sends a draft as it is: a `trigger` in the body of a send is a 403 from this key, and the main key sets one through `PUT /workflows/{name}/trigger`. A platform keeps the approver key away from anything an agent can reach. `byrote server` says at start when it is not set.
- **Tenants.** Paths are `/v1/tenants/{tenant}/…`. A tenant id is opaque, matches `^[A-Za-z0-9_-]{1,64}$`, and comes into being on first use.
- **Errors.** `application/problem+json` (RFC 9457), with a stable `code` from byrote's error codes. A job past the number a tenant may have waiting is a 429, code `TOO_MANY_JOBS`: nothing was started. An id that belongs to another tenant is a 404, never a 403.
- **Lists.** `?cursor=&limit=` returns `{ items, next_cursor }`. `limit` is a whole number, kept between 1 and 500, and 50 when left out; anything else is a 400.
- **Sizes.** Request bodies and recorded tool outputs have limits, set in `limits`. One compile or repair reads so many recordings at most, the workflow's earlier ones among them, and so many bytes of them. Over a limit, the answer is a 413 with code `TOO_LARGE`.

Endpoints, relative to `/v1/tenants/{tenant}`:

| | |
|---|---|
| `GET` `PUT` `/config` | Policy, limits, tool sources, effect and idempotency overrides, retention. Stored in the database. Secrets are never returned. `PUT` replaces the whole config, except that `triggers` left out keeps the triggers already set; `{}` clears them. |
| `DELETE` `` (the tenant itself) | Erases every row of the tenant, and its durable-engine records. |
| `POST /recordings`, `POST /recordings/{id}/calls`, `POST /recordings/{id}/stop` | Record the platform's own agent doing a task. Stopping returns a trace. |
| `GET /traces/{id}` | |
| `POST /code-first`, `GET /code-first/{id}`, `POST /code-first/{id}/send`, `POST /code-first/{id}/refuse` | Code-first: a job in which the tenant's model writes the module and runs it, reads live and writes held. Its result is a draft. Sending it, which needs the approver key when there is one, sends the held writes once and compiles from that run. |
| `POST /workflows/{name}/compile` | A job: a model writes a version from `trace_id` or `trace_ids`, and the workflow's earlier recordings unless `only`. The version must reproduce each; the result says how many paths they cover. |
| `GET /workflows/{name}/recordings`, `DELETE /workflows/{name}/recordings/{id}` | The recordings the workflow compiles from. One joins once its version passes verification; a repair adds the failed run. |
| `POST /workflows/{name}/versions/{v}/verify` | A job: verification without a model. |
| `GET /jobs/{id}` | `status` is `running` until the job has ended. `waiting: true` says that it has not begun yet. |
| `GET /workflows`, `GET /workflows/{name}/versions`, `GET /workflows/{name}/versions/{v}` | Source, hash, envelope, diff to the parent. |
| `GET /approvals?status=`, `GET /approvals/{id}`, `POST /approvals/{id}/decide` | An approval comes with what the person needs to judge it: the verification report and the diff to the parent version. |
| `POST /workflows/{name}/runs`, `GET /runs/{id}`, `GET /runs`, `POST /runs/{id}/resume` | Start with `{ input, dedupe_key?, actor? }`. |
| `GET` `PUT` `DELETE` `/workflows/{name}/trigger` | Manual, cron, poll, or webhook. Set here, it overrides the version's own trigger without a new version. A trigger that cannot be armed is a 422, here and wherever one is sent: a poll's `everySeconds` is a whole number from 1 to 2,147,483, and a cron schedule has to be readable. |
| `GET /investigations`, `POST /investigations/{id}/repair` | Repair is a job. Its proposal goes through approvals. |
| `GET /runs/{id}/timeline`, `GET /workflows/{name}/receipt` | |

Not under a tenant: `GET /v1/health`; `PUT /v1/callback` with `{ url, secrets }`, the one URL byrote calls back; and `POST /v1/hooks/{tenant}/{workflow}`, a webhook trigger. A hook has no bearer key: it is signed with one of the callback secrets, like a callback, except that what is signed names the hook: `Byrote-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<scope>.<body>">`, where `<scope>` is the compact JSON array `["<tenant>","<workflow>","<delivery or empty>"]`. A signature for one tenant's or one workflow's hook is refused on another. `Byrote-Delivery`, which is signed, dedupes a delivery and its retries; without it, the signature does. `signHook()` in `byrote` and `sign_hook()` in the Python SDK compute it.

## Callbacks: byrote to the platform

One URL, one envelope: `{ "type": "…", "id": "…", "tenant": "…", … }`. Headers:

- `Byrote-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`. A timestamp more than five minutes off is refused. Several secrets may be valid at once, so a secret can be rotated without downtime: byrote signs with the first, the SDKs accept any.
- `Byrote-Delivery: <id>`, the same on every retry of one delivery, so the platform can drop duplicates.
- `Byrote-Protocol: 1`.

A platform implements one handler, `handle(body, headers) → (status, body)`, in whatever framework it uses.

### `tools.list`

`{ tenant, actor? }` → `{ tools: [{ name: "ns.tool", description, input_schema, output_schema?, effect: "read" | "write", idempotent? }] }`

A missing effect means write. `actor` is there because different users can have different tools connected. byrote pins the catalog when it compiles, and compares it on every run to catch drift.

### `tool.call`

`{ tenant, actor?, run_id, step, tool, args, effect, idempotency_key }`. The key is the same for one tenant, run and step, every time. For a tool marked idempotent, a later step that makes the same write again, after a try that ended without an answer, carries the key of that try. So answer a key you have seen with the result it had.

The platform runs the call with that tenant's or that user's own credentials: OAuth stays the platform's job. The reply is one of three:

- `200 { "output": … }`: done.
- `200 { "error": { "message", "code"?, "retry_after_s"? } }`: **the call had no effect.** The script sees a tool failure. Two codes mean more:
  - `auth`: the run fails with `TOOL_AUTH`, and `run.failed` carries the actor, so the platform can ask that user to reconnect and then `POST /runs/{id}/resume`.
  - `rate_limited`: byrote waits `retry_after_s` and calls again, even for a write, because the platform has said nothing happened.
- Anything else (a timeout, a 5xx, a broken connection): the outcome is unknown. A write that is not idempotent becomes in doubt and waits for a person. byrote never retries it on its own.

A write that partly happened must never come back as an error. It is either an output or an unknown outcome.

`tool.call` is synchronous in v1, bounded by the tool timeout in `limits`. Finishing a long call later can be added without breaking v1.

### `llm.complete` (optional)

`{ tenant, purpose: "step" | "compile" | "agent", system, messages, tools?, output_schema?, max_tokens }` → `{ content, tool_calls?: [{ id, name, args }], model, usage: { input_tokens, output_tokens }, cost_usd? }`

A message is `{ role: "user" | "assistant", content, tool_calls? }` or `{ role: "tool", tool_call_id, content, is_error? }`. Tool names keep their dot (`crm.contacts`): a platform whose model refuses dots maps them both ways. Repair uses `compile`. A tenant uses this callback when its config says `"llm": "callback"`, or when the server runs with `BYROTE_LLM=callback`. byrote counts a cost only when the reply has `cost_usd`.

`llm()`, `agent()`, compile and repair use the platform's model through this callback. Without it, byrote uses its own provider key. `agent()` runs its loop inside byrote, on top of `llm.complete`. Every tool call the loop makes goes through the same permit check as any other, only to the tools the version was granted, with its own idempotency key. The agent step is journaled as a whole: a crash in the middle of it asks a person, as a write with an unknown outcome does. There is no `agent.run` callback: a platform's own agent would call tools outside both.

### `event`

`{ type: "event", event: "run.completed" | "run.failed" | "approval.requested" | "investigation.opened", tenant, actor?, … }`

`run.completed` carries `completed_by`: `"script"`, or `"agent"` when the tenant's `on_failure` let an agent finish a run whose script failed. Then it also carries `fallback: { failure, step, cost_usd }`.

Sent at least once, from a durable outbox. `approval.requested` covers both kinds, with a `kind` field: `version`, to activate one, and `step`, a pause in the middle of a run (an `ask` policy or `approval()`).

## Actor

`actor` is an opaque id for the platform's end user. It is set on a run or a trigger, kept on the run, and shown in the timeline, the receipt and every event. byrote passes it to `tools.list`, `tool.call` and `llm.complete`.

byrote echoes the actor and never authorizes it. Deciding who may start a run as which user is the platform's job.

## Tool sources

A tenant's config lists where its tools come from:

- `callback`: the platform's `tools.list` and `tool.call`.
- `mcp`: MCP servers, by HTTP URL only when they are set through the API. A stdio server is a command line, so it stays in the operator's config file.
  - URLs that resolve to private, loopback, link-local or metadata addresses are refused, unless the operator allows them. The check runs when the config is saved, and again on every connection, against the address the socket connects to: a name cannot pass the first check and rebind later.
  - Only a URL can be set through the API. A server that needs a header or a key is refused there: send credentials through the callback.

## Recording

`POST /recordings/{id}/calls` takes `{ tool, args, output, duration_ms? }`, as the platform's agent made the call. Each call is checked against the tenant's catalog as it arrives. An unknown tool, or args that fail the tool's schema, fail the whole recording with `RECORDING_REFUSED`, rather than dropping the call, and so does a call that nests its values more than 200 deep. Verification builds its fixtures from the recording, so the recording must not hold what the catalog would refuse.

Send each call as it was made, secrets included. Until `/stop`, byrote stores the calls encrypted, with a key made from `BYROTE_API_KEY`. At `/stop` it puts `[redacted A]` in place of each credential that it knows by its shape or by the name of its field, with the same letter for the same secret in the whole recording, and stores the result. `GET /traces/{id}` returns that. A recording that was begun under another `BYROTE_API_KEY` cannot be read any more: its next call, or its `/stop`, is answered with `RECORDING_REFUSED`, and it has to be recorded again. One that is never stopped stays in the database, encrypted.

### Code-first

`POST /code-first` takes `{ name, task, max_tries? }` and returns a job. The model is the tenant's, asked with `purpose: "agent"`. Each module it sends runs at once in the sandbox: reads go to the platform as usual, under the tenant's policy, and writes are held and answered with a sample of their output. A read the policy asks about is refused, as nobody is there to answer. The job's result is a draft (`schemas/code-first-draft.json`): the module, the held writes in order, the reads, and a status.

`POST /code-first/{id}/send` with `{ by }` moves the draft from `held` to `sending` under a lock, so a second send is a 409 and never a second write. Each write is authorized again and sent once, the run is saved as a trace, and the draft's module is verified against it; the job's result is the compile's. Each write is journaled in the draft, as a run's are: its intent before the call, its result right after. The sender holds a lease on the draft, renewed while it waits and while it sends (`BYROTE_SEND_LEASE_MS`, 60 s by default). A write that fails, or a sender that dies while it sends, leaves the draft `failed`: the server notices a dead sender when it starts and whenever the draft is read or sent, once the lease has run out. A sender that died while it still waited for its slot has sent nothing, and the draft is `held` again. `outcome` then lists the held writes as `sent`, `failed` (the tool said no), `unknown` (an intent with no result: it may have happened) and `not_sent`. A failed draft is never sent again, by byrote or by anyone: what is left is for a person to do. `POST /code-first/{id}/refuse` drops a draft that is held, or whose send still waits, and nothing is written. Once the send has begun it answers 409.

## Limits and fairness

Concurrent runs are limited per tenant and in total, so one tenant cannot starve the others.

## Erasure and retention

`DELETE /v1/tenants/{tenant}` erases every row of that tenant, in every table, and its records in the durable engine. Retention is set per tenant in its config.

## Invariants, as they map

- `authorize()` still mints every permit. The callback transport is built with `guarded()` in `src/mcp/transport.ts`, like the MCP one: no permit, no call.
- A write's intent is journaled before the call leaves, whichever transport carries it.
- The tenant in the path becomes the store's tenant, so every SQL statement filters on it. Durable-engine workflow ids start with the tenant, which is how one process sends each attempt to its tenant.
