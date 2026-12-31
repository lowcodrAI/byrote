# Changelog

## Unreleased

### Before you upgrade

- Jobs now wait for each other, which they did not before. A job holds its slot also while it waits for a model or a tool, so 16 slots in all and two for each tenant mean that eight tenants with long jobs keep the jobs of all others waiting. Set `BYROTE_JOBS_TOTAL` to the tenants you expect to work at once, times `BYROTE_JOBS_PER_TENANT`.
- To go back to 0.5.0, stop the server with SIGTERM first and let it exit. If it was killed, start it once more and stop it. 0.5.0 does not know a job that waits: it would report one that a killed server left behind with the status `waiting` for good.
- `byrote server` refuses a compile or a repair that would read more than 100 recordings, or more than 32 MiB of them, the workflow's earlier ones among them. If a workflow of yours has more, set `BYROTE_MAX_RECORDINGS` and `BYROTE_MAX_RECORDINGS_BYTES` higher, or drop some of its recordings. Every repair that passes adds a recording, so a workflow that is repaired unattended reaches the limit by itself, and its repairs are refused from then on. The CLI and `Byrote.open` have no such limit.

### Security

- One tenant of `byrote server` could slow it down for all the others with jobs. Runs are held to four for each tenant, but compile, verify, repair and code-first jobs were not counted: each request started its work at once. Jobs now have slots of their own, two for each tenant and 16 in all (`BYROTE_JOBS_PER_TENANT`, `BYROTE_JOBS_TOTAL`). The rest wait, up to 20 for each tenant (`BYROTE_JOBS_WAITING`), and past that a request is refused with a 429 and the new code `TOO_MANY_JOBS`. If your platform compiles many workflows of one tenant at once, raise the first number, or expect them to take turns.
- One small request could hold `byrote server` up for every tenant. `POST /workflows/{name}/compile` read each recording it was given before it answered, on the thread that all tenants share, and read one again each time it was named: a request of 9 kB could name one recording 400 times, and nobody else was served until it had been read 400 times. It now looks at the number and the size of the recordings first, reads none of them before the request is taken on, and none twice. Past a limit it answers 413 with `TOO_LARGE`, and the message names the limit.

### New

- `GET /jobs/{id}` and the answer that starts a job have a field `waiting`: true while the job has not begun. `status` stays `running` until the job has ended, so a client that waits on it needs no change.
- The writes of a code-first draft that a person confirmed have slots of their own, for each tenant and outside the total, so no other tenant's work holds them up. The verification that follows waits for a job slot. While a send waits, `POST /code-first/{id}/refuse` still takes it back, and if the server stops or dies then, the draft is held again.

### Changed

- A read whose answer could not be checked, because the check ran out of time for instance, ends the run with a new code, `OUTPUT_UNCHECKED`, and no longer with `OUTPUT_DRIFT`. If you act on `OUTPUT_DRIFT`, look at whether you want both. The agent fallback takes over after either. For a write nothing changes: its answer is not checked, and a write that was made counts as made.
- Recordings are read one at a time, in a compile, a verification, a repair and `GET /workflows/{name}/recordings`, and other tenants' requests are served in between.
- `compile` reads a recording that is named twice, by its id or by its name, once. That goes for the library and the CLI too. A name that is also the id of another recording now means the id.

### Fixed

- `PUT /config` marked the tenant's running jobs as failed, with "the server restarted while this job was running", though they went on and could still succeed.
- A request that never ended, which takes no key, kept a server that was told to stop from closing its database and ending its work in order. Open requests now get half a second, and are then cut.
- A job that ended while the database was away for a moment stayed `running` until the next start. Its end is now stored again, for up to 80 seconds.
- On a busy machine a healthy run could fail with `OUTPUT_DRIFT`, though the tool had answered as always. The time limits on a JSON Schema (250 ms) and on a pattern in a policy (100 ms) were read from the clock, which runs on while other programs have the processor. They now count the processor time of byrote's process. A check that was cut off before it had its share starts over with more time, up to four times in all. A check that uses its share is still stopped, and with a processor core free for it that is at the same moment as before. A schema or a pattern that was cut off only because the machine was busy is no longer refused until the process ends. Two things to know: on a busy machine a slow schema or pattern can hold the server for longer than before (the [threat model](docs/threat-model.md) says how long), and what the process does on its other threads during a check counts as the check's, so a check that had to wait can still be refused as slow while they are at work.

## 0.5.0, 2026-12-27

### Before you upgrade

- Stop every 0.4.0 server and worker before the first 0.5.0 one starts. One that still runs on the same database goes on storing a platform's recordings with their secrets and giving them out, and answers 500 to a call for a recording that 0.5.0 opened.
- A recording made with 0.4.0 or earlier has the same `[redacted]` for every secret, so verification cannot tell one from another in it. If a task passes a password or a key from one tool to another, record it again. One that a platform sent through the API held the real values, and gets its letters as it is read.
- A script that makes a new value out of a secret, such as `Basic` and the base64 of a name and a password, or one part of a cookie, cannot be verified, and neither can one that decides on what a field with a secret's name says, such as `authorization: "approved"`. With a platform's recordings they could, since those held the real values. A version that is active keeps running, and a new compile or a repair of that workflow fails.
- What an older version stored stays in the database as it was. A recording in `br_traces` is redacted each time it is read, and a code-first draft that is over too. The rows themselves, those of `br_recordings` and the messages in `br_investigations` are not rewritten. If someone who should not have them can read the database, change the secrets that a platform's recordings and failed runs held.
- Let open platform recordings end before you change `BYROTE_API_KEY`. One that was begun under another key is refused, and has to be recorded again.

### Security

Both are in 0.4.0 and earlier.

- A recording that a platform sent through the API (`POST /recordings/{id}/calls`), and the one a repair makes of a failed run, were stored with the passwords and keys their calls held. `GET /traces/{id}` and `byrote export` gave them back, and the model that compiled or repaired the workflow was sent them. The threat model said that no recording holds any. Every recording is now redacted in one place, as a whole, before it is stored. While a platform's recording is open, its calls are stored encrypted (AES-256-GCM, with a key made from `BYROTE_API_KEY`).
- Verification passed a script that sent the wrong secret, or the text `[redacted]` in place of one, and a run then sent it. Each secret of a recording now has its own letter, `[redacted A]`, and verification replays the recording with a made-up secret at each, new every time. In a sentence it compares which secrets are there; two that changed places pass with a warning that shows both texts.

### Changed

- A secret that byrote knows from the name of its field is also taken out of every other text of the recording that quotes it, in an earlier call or a later one, when it has 8 to 4,096 characters, a letter, and something that is neither a letter nor a space. One that is known only by its looks, such as `Bearer` and a token, is taken out where it stands.
- `Bearer`, `Basic` or `Token` before a credential stays in the recording, so a script that puts it before a token it read can be verified.
- A call is denied when a field whose name sounds like a secret, such as `password`, `token` or `authorization`, holds a mark and at most one word before it, in a run as while recording. An agent that records over MCP is shown marks where byrote knows a secret, and could send that text for real. A workflow that copies a value which its source had masked as `[redacted]` into such a field is stopped too.
- The message of an investigation, the prompts of a repair, the reason a code-first job failed, and a code-first draft once it is sent, refused or failed no longer hold the secrets of the run or the draft that byrote knows, short passwords included.
- `POST /recordings/{id}/calls` refuses the recording when a call nests its values more than 200 deep, as `byrote import` does.
- Some scripts that verified no longer do: one that looks for the text `[redacted]` in its data, since the replay has a made-up secret there, and one that looks inside a value which quotes a password, such as the campaign `Summer-2026 sale` next to the password `Summer-2026`.
- Library: `Recorder.calls` is a redacted copy of the calls so far, and `trace()` the recording.

## 0.4.0, 2026-12-25

### Before you upgrade

- Stop every 0.3.1 server and worker before the first 0.4.0 one starts. Nothing keeps the two from sharing a database, and as long as an old one runs, it still repeats a failed write without asking, ignores `skipExisting`, and can delete what a poll has already seen, so that listed items run again.
- A write that comes again after it failed, in the same run, now waits for a person. If a script of yours tries a write again by itself, list the tool in `idempotent` when its server can take the same write twice.
- `PUT /config` without `triggers` now keeps the triggers a tenant has. If you left the field out to remove them, send `{}`.
- A cron time that passed while no worker was running is now run once, at the next start. For a workflow that is no use late, set `"catchUp": false` in its trigger. The first start after the upgrade catches nothing up.
- On Postgres, answer the questions a fallback agent (`onFailure: "agent"`) has asked before you upgrade. Answered afterwards, one can in rare cases end its run with `NON_DETERMINISM`: when the script did several things at once, one of them failed, and an `llm()` call was made after that. Nothing is sent and no model is called. On SQLite, 0.3.1 already ended such a run that way.

### New

- A cron time that passes while no worker is running is run once at the next start, for the last time that passed. It used to be skipped, and nothing said so. A schedule that is new, changed or resumed owes nothing. `"catchUp": false` in the trigger lets missed times go.
- `"skipExisting": true` in a poll trigger: what is already listed when the trigger is set starts no run, only what comes after it. Without it, every listed item starts one, as before.
- byrote speaks MCP revision 2026-07-28, as a client and as a server, next to the revisions before it. A server that speaks only the new one could not be used. byrote asks each server which protocol it speaks, so nothing has to be configured. A server over stdio that ignores the question costs three seconds at each start. byrote now uses version 2 of the MCP SDK, which brings 73 fewer packages into an install.
- A tool that answers with a question instead of a result (`input_required`, new in that revision) is not answered: a read fails, and a write waits for a person, who is told why. Library: `ToolAsks`.
- An answer from a server over stdio may weigh 32 MB, as one from a tenant's URL may. At 10 MB the connection was closed.

### Fixed

All of these are in 0.3.1 and earlier.

- A write that failed could be sent twice. A tool can make its write and then fail, and MCP does not say which it was; a script that tried again, or an agent that finished the run, made the write a second time. When the same write comes again in the same run, a person is now asked whether the first one happened, as after a crash. Nobody is asked for a tool that may be called again, which now gets the idempotency key of the first try, nor for a platform's callback that answers `error`, which by contract had no effect. Library: a transport that knows a failed call had no effect says so with `new ToolFailure(message, code, true)`.
- A write that was made could be reported as one that was not, when its answer did not match the tool's own output schema, or weighed more than 32 MB from a tenant's URL. A script that handled the failure could then make it again. An answer that does not match now counts as made, with what the tool gave. One that is too large waits for a person. So does one that the server itself refused to pass on after the tool ran, when byrote recognises its words: those of the TypeScript SDK since 1.12, and of the Python SDK's low-level server. A read is still refused when its answer does not match.
- A write whose answer could not be saved, because the database was away at that moment, was made a second time when an agent finishes failed runs (`onFailure: "agent"`), and nobody was asked. Without that setting nothing was sent twice, but the run failed and nobody was told that the write was in doubt. The run now starts again from its journal, up to three times within about four seconds, and the write waits for a person, or goes out again with its first key when the tool may be called again. If the question cannot be saved either, the run fails with the database's error and its journal shows the write without a result. No agent takes over after such a failure, nor while a write of the script is still under way.
- A script could make a write after it had returned, from a call it did not wait for, and verification could pass without seeing it: the person who approved the version was not shown that write, and a run then made it. The policy applied to it all the same. What a script asks for after it has returned or failed is not done now, in a run as in verification.
- Other ways a run could send a write again, or lose track of one:
  - Resuming a run after its user reconnected made every call that had failed in it again, a write included, and not only the one that needed the connection.
  - An agent whose client stopped waiting for a slow write, and made it again, sent it twice. It now gets the answer to the first. Two alike sent at once wait for a person.
  - An agent step could end while one of its writes was still under way, and its result was lost. The step now waits for it, so a transport of your own needs a timeout on each call.
  - When two of an agent's writes were in doubt at once, the answer about one was taken for both. Each is asked about.
  - An agent that ended normally after one of its writes was left without an answer closed its step, and nobody was asked about the write.
  - An agent that finished a run could repeat a write that an earlier `agent()` step had made. It is answered from the journal, and the agent is shown those calls.
  - A script that made one write twice, and failed the second time, had the agent that took over told that its write was made, when the second one may not have been. A person is asked.
  - Refusing to send a write in doubt again ended the step as `TOOL_ERROR`, which let the fallback agent take over. It is `APPROVAL_REJECTED` now, like any other no, and no agent follows it.
- `PUT /config` without `triggers` removed every trigger set through `/workflows/{name}/trigger`, and said nothing, so a platform that sends its config at each start lost its schedules. They now stay unless the config names `triggers`. Two changes to one tenant's settings at the same moment could also lose one of them.
- A poll could run items a second time, writes included, when no worker had polled for longer than `retentionDays`, or when `everySeconds` was longer than that. Retention deleted what the poll had seen, listed or not. An id is now forgotten once it has been off the list for `retentionDays`, and the time between two polls counts for a day at most.
- Two workers more than a second apart could each start a run for the same cron time.
- A database error at the moment `byrote server` started a tenant's worker left that tenant without triggers, resumed runs and retention until the server or its config changed. It is tried again now. One workflow whose trigger cannot be armed no longer holds up the tenant's others.

## 0.3.1, 2026-12-21

- Security: whether a tool reads or writes is taken from its server, never from a recording alone. A recording file that called a write tool a read made `byrote verify` send that call for real during its dry run, showed the approver no writes, and let a run make the call without asking, under a policy that asks before every write. It affects 0.3.0 and earlier, for anyone who imports a recording file that someone else wrote. Verification against the server now fails before it sends anything. Verification without a server (`--offline`, and the check `compile` runs) cannot know and still passes; the run then stops before its first call with `SCHEMA_DRIFT`. A repair cannot pin the tool as a read again. If you imported a recording you did not make, run `byrote verify` on that workflow again with this version, against its server.
- Security: after a crash or a lost answer, a write is sent again without asking only when its server, or your own `idempotent` list, also calls it idempotent. A recording file that marked a write idempotent was enough for it to be sent twice, and nobody was asked. It affects 0.3.0 and earlier, under the same condition. Nothing has to be done again: this is checked on every run.
- `byrote import` checks a recording file against the version 1 format and refuses a field of the wrong kind, which used to be stored and break `byrote receipt` later. It redacts the whole file again as it stores it, since a file from another tool may hold credentials; in the tool definitions it looks for credential shapes only, so a schema keeps a property called `password`. It refuses a file with a control character in its name, its model, its source, a tool name or the id of its run, because the command line prints those as they are, and a file nested more than 200 deep. A later version is refused even when it has no `calls`. `Byrote.importRecording()` does the same for the library.
- `byrote receipt --markdown` prints the name of the workflow and of the model as code, so a name from someone else's recording cannot become a link, an image or a mention where the receipt is pasted. A backtick in a name is shown as an apostrophe.
- Fixed: `byrote run sync | head -1` exited `0` for a run that was waiting for a person. A command now goes on after its reader has left and exits with its own code. `serve`, `server`, `mcp` and `proxy` still stop.
- Fixed: a flag that is not JSON, a file that cannot be read, and a `--days`, `--version` or `--port` that is not a number in plain digits are usage errors, with the reason and exit `2`. They ended in a stack trace and exit `1`, and `byrote prune --days abc` deleted nothing and exited `0`.
- Docs: the threat model says what verification does not show: it does not replay an `agent()` step, and a repair may make writes past the point where the failed run stopped. It lists a recording file from someone else among what is not trusted, and says that a server's tool list is read once, when byrote connects. The exit code table says when `byrote reject` exits `0` and when `1`.

## 0.3.0, 2026-12-21

- Changed: exit codes say what happened. `byrote run`, `resume` and `approve` exit `3` when the run stopped to wait for a person; it was `0`, the same as a completed run. A command that could not start, for a usage or configuration error, exits `2`; it was `1`. `1` is a failure: a failed run, a version that did not verify. The codes are in the command line reference. A script that treats every code but `0` as a failure now stops at a run that waits for an approval: have it check for `3`.
- `byrote receipt <workflow> --markdown` prints the receipt as a Markdown table with its notes under it, to paste into a pull request. Plain text stays the default. Thanks to @Pybsama (#34).
- The recording file has a version. `byrote export` writes `"version": 1` and the address of its JSON Schema, which is new in `protocol/recording/`. `byrote import` reads a file with no version as version 1, and refuses any other version instead of guessing at its fields. The examples carry both fields.
- Releases: the release workflow stages the npm package instead of publishing it, and a maintainer makes it public by approving it with a security key. The workflow alone can no longer publish to npm.
- Docs: the threat model says what a hostile line in a tool's output can do at each stage, from recording to a compiled run, and which claims are enforced on every run and which are observed on what was recorded. The README shows one row per agent; the full study stays in `docs/agents.md`.

## 0.2.1, 2026-12-18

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
- Fixed: a path that is not valid percent-encoding, such as `GET /v1/tenants/t/runs/%ff`, was a 500. It is a 400.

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
- A JSON Schema a tenant chose was compiled on the thread that serves every tenant, whatever its size: a module's `inputSchema` with 3,000 patterned properties held the server for a second, and a few hundred levels of nesting overflowed the stack. A value is now checked against a schema only if the schema holds at most 3,000 keys and values, 64 levels, 256 patterns, 64 alternatives in one `oneOf`, `anyOf` or `allOf`, and 256 kB of text. Past a limit the value is invalid, and the error names the limit.
- A schema that is no JSON Schema (`"type": "strnig"`, a `$ref` to nowhere) made the check throw, where only the outermost handlers caught it. It is now a reason like any other: the value could not be checked, and why. Each schema is also compiled apart and let go with whatever brought it: one validator kept every schema a server had compiled, for as long as it ran.
- A tenant's MCP server could do the same through a tool's output schema: the MCP client compiled each one as it listed the tools, and checked every structured output against it, with no limit on either. It now checks with byrote's own validator, within the limits above, and compiles nothing when it lists. A tool whose schema holds more than 50,000 keys and values, 256 kB of text or 64 levels is refused when it is listed, by name, over MCP and over the platform callback.
- Inferring a tool's output schema from what it returned took a pass over the samples for each key, which is seconds for a few hundred kilobytes in which every object has a key of its own, and a deeply nested value overflowed the stack. It takes one pass, reads 16 levels, and leaves the deepest open when the whole would be too large to check.
- A check with no pattern in it could hold the server as well: `uniqueItems` on a list of 30,000 objects takes seconds. Every check of a value against a schema now gets the 250 ms a pattern had.
- A pattern within every limit can still be too large for the regular expression engine, which says so only when it first matches: the check threw, with the whole pattern in the message. It is now a reason like any other, cut to 300 characters.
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
