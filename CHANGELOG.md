# Changelog

## 0.2.1, 2026-12-17

- Policy: a `not` matcher negates another argument matcher, for example `{ "not": { "matches": "^/srv/reports/" } }`. A missing argument matches nothing, `not` included, so a deny rule on an argument the tool does not require does not fire when the argument is absent. Thanks to @20vaidehiv-lgtm (#7).
- Releases publish to PyPI from the version tag too, through trusted publishing, when `sdk/python` has a version PyPI does not have yet. The Python SDK moves to 0.2.1 for `sign_hook()`.
- Fixed: right after an approval was decided, `byrote approve` could report the run as still waiting, because the engine had not picked it up yet. Waiting for a run now treats a waiting run with nothing pending as one that is about to go on.
- Fixed: a tenant with more runs than its limit held slots of the server-wide limit while it waited for its own, so one busy tenant could delay every other. A run now takes its tenant's slot before a shared one.
- Fixed: `byrote server` exits promptly on SIGTERM or SIGINT. Each tenant had duplicate workers, and workers could arm new timers after stop(), so the process stayed up. Every worker now stops, and work still in flight is picked up from the journal at the next start.
- Fixed: on SIGTERM, a tool or model call still running no longer keeps `byrote server` up for as long as the call takes, up to a minute. The server exits within 2 s, and the next start picks the call up from the journal.
- `byrote server` names, at every start, each secret that still holds a `change-me` example value: the API key, the approver key, the callback secrets and the database password. It used to check the API key only, and `.env.example` and the platform guide said two values needed changing, where there are three.
- `byrote server` listens on 127.0.0.1 by default. `BYROTE_HOST` or `--host` sets another address; the Docker image and `docker compose` set 0.0.0.0, and compose still publishes the port on this machine only. An empty `BYROTE_HOST` counts as unset, so it does not mean every interface.
- `byrote server` refuses to start when a limit (`BYROTE_RUNS_PER_TENANT`, `BYROTE_RUNS_TOTAL`, `BYROTE_MAX_BODY_BYTES`, `BYROTE_MAX_OUTPUT_BYTES`, `BYROTE_SEND_LEASE_MS`) or the port is not a whole number. It used to become `NaN`, which switched the limit off.
- The private-address guard also refuses IPv4-translated addresses (`::ffff:0:0:0/96`).
- `byrote --help | head` ends quietly instead of printing an `EPIPE` trace. Docs: the README links the server, platform and protocol docs from fig. 07, the platform guide says `pip install byrote` and reproduces its timings from the `v0.2.0` tag, and the link to importing a past session works on GitHub.

- Releases: every action in the release workflow is pinned to a commit. The package is built and tested in a job that holds no token; the jobs that publish to npm and PyPI download that artifact and run nothing from the repository, and no job has more than the one permission it needs.
- Fixed: a project whose runtime could not start, because a tool server or the database was down, kept that failure for as long as the process lived: every later run, resume and trigger of that tenant got the same error until a restart. The next call now starts it again.
- Fixed: `GET /runs?limit=-1` returned every run of the tenant on SQLite, where a negative limit means none, and was a 500 on Postgres. `limit` is kept between 1 and 500, and a value that is not a whole number is a 400.
- `byrote serve` listens on 127.0.0.1 by default, as `byrote server` does; it used to listen on every interface. `--host` or `BYROTE_HOST` sets another address, and the Docker image sets 0.0.0.0. Set one where a proxy, a probe or a webhook sender on another machine reaches the port. `Worker.start(port, host)` takes the address too.
### Security

- A tenant's module could stop the whole server: a result JSON cannot hold, such as a function, or a message forged through `Object.prototype.toJSON`, threw outside any catch on both isolated-vm and QuickJS. Every message from the sandbox is now checked field by field and parsed under a catch; a bad one fails that run with `SCRIPT_ERROR`, and nothing else.
- A module could still stop the server through Node's own IPC: with `Object.prototype.toJSON` returning `{ cmd: "NODE_HANDLE_ACK" }` (or `NODE_HANDLE_NACK`), its next tool call sent an object Node acts on itself, before byrote's checks see it, and Node threw outside any catch. The sandbox now sends the host strings only, and the host parses each one under a catch and checks it like any other message.
- The private-address guard on a tenant's MCP server URL let IPv4-mapped IPv6 through: `http://[::ffff:127.0.0.1]/` reached loopback, because Node writes it `::ffff:7f00:1`. The guard is now built on `net.BlockList`, decodes IPv4 inside IPv6 in its dotted and hex forms, and also refuses all of fe80::/10, NAT64, Teredo, multicast and the reserved IPv4 ranges. An error answer's body from a tenant's server no longer appears in the error the tenant reads.
- A policy rule with a misspelled or missing effect (`"Deny"`, `"block"`, none) let the call through with a permit. Any effect but exactly `allow` or `ask` now counts as `deny`, and a policy is checked when `byrote.config.json` loads and on `PUT /config`: an unknown effect, rule key or matcher key is an error that names the rule. A config file or tenant policy that relied on a misspelling now fails to load, on purpose.
- With `BYROTE_APPROVER_KEY` set, sending a code-first draft answered 403 to both keys, and the approver key could reach a tenant named `approvals`, its config and its deletion included, because it was checked against a pattern over the path. Each route now says whether the approver key may call it: it reads and decides approvals, reads, sends and refuses drafts, and follows their jobs, and nothing else.
- A signed webhook delivery to `POST /v1/hooks/{tenant}/{workflow}` could be replayed: the unsigned `Byrote-Delivery` header chose the dedupe key, so a new value started a new run, and the signature covered only the body, so one tenant's delivery was accepted on another tenant's hook or another workflow. The signature now covers the tenant, the workflow and the delivery id (`signHook()` in `byrote`, `sign_hook()` in the Python SDK, which moves to 0.2.1), and a delivery is deduped on what was signed. A platform that signs hooks with `sign(secret, body)` must switch to `signHook`: those deliveries are now refused.
- On Postgres, erasing a tenant, or pruning its old runs, also deleted the DBOS records of any tenant whose id matched it with `_` read as any character (erasing `a_b` deleted `aXb`'s), because DBOS matches the workflow id prefix with an unescaped `LIKE`. Each id is now checked against the exact prefix before it is deleted.
- A module a tenant's model wrote could stop the whole server at compile time: forty type aliases in 1 kB made the type-checker take the whole heap, on the thread that serves every tenant, and Node aborts a process that runs out of heap. A module is now type-checked in a process of its own, in a thread with a 512 MB heap, for 20 s and 256 kB of source at most; one that passes a limit is reported as a module that does not compile.
- A tenant's MCP server could fill the server's memory with one answer that never ends, or with a tool list that always has one more page. One answer is cut off at 32 MB and a tool list at 100 pages.
- `PUT /config` stored values of the wrong type, and one of them (`"idempotent": 5`) stopped the server from starting again, for every tenant. Every field is checked when it is stored and again when the tenant is opened, and a tenant that cannot be opened at start is named in the log while the server starts for the others.
- A policy pattern that backtracks (`"matches": "^(a+)+$"`) held the server for as long as the match took, which can be hours, and so did a glob with several `*`. A pattern gets 100 ms; past that the call is denied and the reason names the pattern. Globs are matched without a regular expression, and `*` now also matches a line break. The same holds for a `pattern` in a JSON Schema, such as a module's own `inputSchema`: a value is checked for 250 ms at most, and is invalid past that.
- A tenant could raise its own sandbox limits through `PUT /config`. The operator's `limits` are now the ceiling: a higher value is refused, one already stored is lowered, and a version compiled under higher limits runs under the operator's.
- The type-checker could be made to read files on the server: `typeof import("/path")` and `/// <reference path>` resolved on disk, and what they found came back in the error text. It now reads the workflow, its tool types and TypeScript's own library, nothing else, and both forms are refused as imports.
- A poll trigger without `everySeconds`, or with more seconds than a timer can hold (2,147,483, about 24 days), polled every millisecond. A trigger is now checked wherever it comes in: the config, the trigger route, a compile, a draft that is sent, the CLI and the library. A poll interval is a whole number of seconds from 1 to 2,147,483, and a cron schedule and its time zone have to be readable. A version already stored with a trigger that cannot be armed is left unarmed, and `byrote serve` and `byrote server` say so; a schedule the worker could not read used to stop it from starting.
- With `BYROTE_APPROVER_KEY` set, the approver key could attach a trigger to the version when it sent a code-first draft, so the key that only decides could also say when a workflow runs. A trigger sent with the approver key is now a 403, before the draft is claimed; the API key sets one through `PUT /workflows/{name}/trigger`.

## 0.2.0, 2026-12-17

- byrote is now licensed under Apache-2.0. Releases 0.1.x remain under MIT.
- `byrote server`: one process serves every tenant of an agent platform over HTTP, the v1 protocol in `protocol/v1/`. It starts with only `BYROTE_API_KEY` set, on SQLite, or on Postgres with `BYROTE_DATABASE_URL`.
- Tools come from the platform through one signed callback (`tools.list`, `tool.call`), so the platform keeps its users' credentials. An `auth` error fails the run with `TOOL_AUTH`, and the run resumes once the user reconnects. A `rate_limited` error is waited out and retried.
- Every run records its `actor`, and events (`run.completed`, `run.failed`, `approval.requested`, `investigation.opened`) go to the platform through an outbox, at least once.
- Tenants are isolated: another tenant's id is a 404. `DELETE /v1/tenants/{tenant}` erases every row of a tenant and its durable-engine records. Concurrent runs are capped per tenant and in total.
- Every `br_*` table has row-level security on and no policy, so Supabase's Data API reads nothing from them. `bench/supabase-rls.sh` checks it on Supabase's image.
- `llm()`, `agent()`, compile and repair can use the platform's own model through `llm.complete`. `agent()` keeps its loop inside byrote, and its tool calls carry the run's actor and their own idempotency keys.
- Fixed: two processes starting at once on an empty Postgres database could both set up DBOS's system schema, and one would exit with "tuple concurrently updated" or a duplicate migration row. DBOS now launches under a lock, one process at a time.
- A tenant's MCP server URL is checked on every connection, against the address the socket connects to, so a name that passed when the config was saved cannot rebind to a private address later.
- `docker compose up` starts `byrote server` and Postgres 17 from `.env.example`. The image has two stages, runs as a non-root user, builds isolated-vm, falls back to QuickJS, and checks `/v1/health`.
- `byrote/platform`: the TypeScript side of the protocol, with a client and one callback handler.
- `docs/platforms.md`: add recurring tasks to an agent platform, in TypeScript and Python. Its snippets are the code the tests run. It includes the measured time from a fresh clone to the first scheduled run, and `bench/first-run.sh` reproduces it.
- `byrote server` with no key prints one line that says how to make one. At start it checks the sandbox and names it.
- A trigger set through the API, or a newly approved version, is armed at once instead of at the next five-second reload.
- `sdk/python`: the Python SDK, standard library only. A typed client, `verify_signature` with several secrets for rotation, one framework-free callback handler, and a recorder. Its types are generated from the protocol's schemas. `examples/platform-python` passes the conformance suite.
- `protocol/v1/openapi.yaml` and JSON Schemas for every envelope. Any other language implements the callback from them, and the conformance suite checks it.
- `protocol/conformance/` checks a platform's callback handler and a byrote server.
- Agent fallback, off by default: with `onFailure: "agent"` (or a tenant's `on_failure`), a run whose script stops with `OUTPUT_DRIFT`, `SCRIPT_ERROR` or a `TOOL_ERROR` is finished by an agent, with the version's tools under the same policy. Writes the script made are answered from the journal, never sent again. A lost connection never falls back. The run records that the agent completed it and what it cost, and an investigation opens.
- Each tool call an agent makes, in `agent()` or a fallback, is journaled as its own sub-step. A restarted agent does not redo a finished write, and a write with no answer asks a person whether it happened. A run interrupted inside `agent()` no longer asks whether to restart the whole step.
- A Claude Code plugin in `plugins/byrote`, with three skills: `byrote`, `byrote-repair` and `byrote-platform`. `/plugin marketplace add lowcodrAI/byrote`. `bench/skills.sh` checks that each loads on its own prompts and not on the others'.
- Code-first over HTTP: `POST /code-first` drafts on the tenant's model with the writes held, `POST /code-first/{id}/send` sends them once and compiles. Each write is journaled as it goes out; a send whose server dies is failed once its lease runs out, listing the writes sent, not sent and unknown, and is never sent again. In both SDKs: `codeFirst`, `draft`, `sendDraft`, `refuseDraft`, and `code_first`, `draft`, `send_draft`, `refuse_draft`.
- Code-first recording, `byrote record --code`: the model writes the module, each version runs at once with live reads and held writes, and the run you confirm is the recording. The module is then verified like a compiled one, and fixed from the recording if it fails.
- A workflow compiles from several recordings: record the task again, or name several, and the module has to reproduce each. Verification replays every recording and counts the paths they cover. A recording joins the workflow only once its version passes. `byrote recordings` lists them; the server has `GET /workflows/{name}/recordings` and `trace_ids` on compile.
- A repair keeps the failed run as one of the workflow's recordings, so every later version must get through it. A run the fallback agent finished brings the agent's writes as the expected result.

## 0.1.1, 2026-12-17

- Fixed: on Postgres, a process starting up could deadlock with a worker writing to the same database and exit with "deadlock detected". Opening a database now reads its schema version and changes nothing when it is current. When it is behind, one process migrates it while the others wait, and a migration that still deadlocks with a writer is retried once.

## 0.1.0, 2026-12-17

The first version.

- Record an agent's MCP calls, with Claude Code, Codex, OpenCode or Pi, or from any MCP client through `byrote proxy`.
- Import a Claude Code session you already had as a recording. Experimental.
- Compile a recording into one typed TypeScript module, with its tools pinned from the recording.
- Verify it without a model: replay the recording, change the data to see the writes follow, dry run on live data.
- Activate a version only after it passes and a person approves its hash.
- Run it durably on SQLite or on Postgres with DBOS Transact: every write's intent is journaled, and a crash never repeats one.
- One policy function for every tool call, a sandbox in a child process, cron, webhook and poll triggers, tenants and retention.
- Group failures, propose a verified fix, and show it as a diff to approve.
- Serve approved workflows to agents as MCP tools.
