# Architecture

byrote turns one recorded agent run into a versioned TypeScript module, and runs that module durably. This page is the design document: what the parts are, what each one guarantees, and what was left out on purpose.

## The loop

| Step | Who does it | What comes out |
| --- | --- | --- |
| record | an agent, through byrote's proxy | a trace: every tool call with its real input, output, timing and cost |
| compile | a model | one TypeScript module and its envelope |
| verify | code, no model | a report, with the writes the version would make |
| approve | a person | an active version |
| run | the runtime | a journal and a result |
| repair | a model proposes, code verifies, a person approves | the next version |

## The pieces

```
src/
  policy.ts            authorize(): the one function that can allow a tool call
  mcp/transport.ts     the one file that talks to a tool server, and it wants a permit
  mcp/toolbox.ts       what an agent can reach over MCP (nothing here approves)
  record/recorder.ts   sits between the agent and its tools
  agents/              one adapter per agent CLI, behind one interface
  compile/             prompt, type check, bundle, and the context types scripts see
  verify/              fixtures from the recording, seven checks, one tape
  engine/runtime.ts    attempts, leases, the journal
  engine/sqlite.ts     local engine
  engine/dbos.ts       DBOS Transact on Postgres
  sandbox/host.ts      one child process per attempt, limits enforced on this side
  sandbox/drivers.ts   isolated-vm, or QuickJS compiled to WebAssembly
  repair/repair.ts     one investigation in, one proposed version out
  triggers/            cron, signed webhook, poll
  store.ts, db/        every table, on SQLite or Postgres
  report/report.ts     receipt and timeline
  cli/                 the byrote command
```

## Versions

A version is a module plus an envelope: trigger, input schema, permissions, pinned policy rules and limits. The pair is hashed. The hash is checked when a version is loaded, and the approval a person gives is for that hash.

Versions are never edited. A repair or a recompile creates the next one. A run keeps the version it started with until it ends, also if another version becomes active meanwhile.

Permissions are not chosen by the model. They are the tools the agent used successfully in the recording, with the schemas those tools had. If a server changes an input schema later, the run stops before its first call with `SCHEMA_DRIFT`. It stops the same way if the server says a tool writes and the recording called it a read: whether a tool reads or writes is the server's to say, never the recording's.

## Verification

The model that wrote the module does not write its tests. The fixtures are the recording.

1. The bundle matches its content hash.
2. The module replays each of the workflow's recordings in the sandbox. A call that is not in the recording fails the check.
3. It makes the writes the agent made, with the same arguments, in every recording.
4. Two replays are identical.
5. The source figures are changed and the writes must follow. This catches a module that pasted the recorded answer instead of computing it.
6. A recording a repair made from a run must get through, and make the writes that run made.
7. The report counts the paths the recordings cover: the order of tools each replay called, a loop counted once.
8. A dry run against live data, with every write held back and shown.

What this cannot tell you is whether the agent was right in the first place. byrote replays what the agent did. If the recording is wrong and someone approves it, every run is wrong in the same way. That is why `byrote approve` prints the recorded inputs and writes before it asks.

## Durability

The script runs from the top on every attempt. Its calls are answered from the journal until it reaches the first one that has no answer yet.

For a write, the journal has two entries: the intent, saved before the call leaves, and the result, saved right after. If a process dies between the two, nobody can know whether the write happened. byrote does not guess:

- A tool that was idempotent when it was recorded, and still is on the server the run talks to (its `idempotentHint`, or your `idempotent` list), is called again with the same idempotency key.
- Any other write pauses the run and asks a person: `byrote approve <id>` sends it again, `byrote approve <id> --already-done` records it as done.

The same doubt, and the same question, follow a write whose answer never came: a timeout, a dropped connection, an answer too large to take. They follow a write whose own server refused the tool's answer after it ran, when the server says so in words byrote knows. They follow a write whose answer came and could not be saved, because the database was away at that moment: byrote starts again from the journal, up to three times within about four seconds, and finds the intent. (Should the question itself fail to be saved each time, the run fails with the database's error and nobody is asked: the journal then shows the write as sent, without a result.) They follow a tool that answers with a question of its own (`input_required`), because nobody is there to answer it and the protocol does not say that nothing was done yet. A write that came back with a result was made, even when the result does not match the tool's output schema.

A failed write is not sent again without asking either. MCP tells a client that a call failed, not that nothing was done: a tool can charge a card and then crash on the receipt. The script may handle the failure and go on, but when it makes the same write again (the same tool with the same arguments), or an agent in the same run does, the run waits and a person says whether the first one happened. An agent can also make a write again before it has the answer to the first, because its client stopped waiting: it then gets that answer, now or when it asks later, and nothing is sent. When it did not stop waiting and sent two alike at once, a person says whether it meant two. Three writes go out without that question:

- one that never left, because its arguments did not match the tool's schema or the policy denied it;
- one to a tool that may be called again: it carries the idempotency key of the first try;
- one through a [platform](./platforms)'s callback that answered `error`, which by contract means that the call had no effect.

Time and randomness are fixed per run, so a replay takes the same path. If it does not, the run stops with `NON_DETERMINISM`.

A run belongs to one process at a time through a lease of 15 seconds, renewed while it works. When a process dies, another one picks the run up after the lease ends.

### Two engines

Postgres uses [DBOS Transact](https://github.com/dbos-inc/dbos-transact-ts) for dispatch and recovery. SQLite uses a small engine of our own, because DBOS for TypeScript has no SQLite backend. Both sit behind `DurableEngine`, and the same journal rules apply to both.

## Sandbox

Each attempt gets a fresh child process with an empty environment (on Windows, only `SystemRoot` and `WINDIR`), started with Node's permission model so it can read installed packages and nothing else. Inside it, the script runs in an isolate. It has no `fetch`, no `process`, no timers and no imports. The only way out is a message to the host, and the host treats every message as hostile.

Wall clock, memory and number of calls are enforced by the host. If no isolate can be loaded, byrote refuses to start.

## Tenancy and retention

Every row has a `tenant_id` and every statement filters on it. `retentionDays` (30 by default) removes finished runs, their steps, and recordings no version uses. Versions and approvals stay.

## Left out on purpose

- **A visual editor.** The module is the source of truth, and your editor is better than ours would be.
- **Our own connectors.** Tools come from MCP servers.
- **Automatic approval of repairs.** A repaired version that nobody read is how a wrong number gets into production.

## Prior art

[DBOS](https://dbos.dev) and [Temporal](https://temporal.io) for replay from a journal. Cloudflare's [Code Mode](https://blog.cloudflare.com/code-mode/) and Anthropic's [code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp) for letting a model write code against tools. [reelier](https://www.npmjs.com/package/@seldonframe/reelier) also records an agent and replays it. byrote contains no code from any of them, apart from using DBOS Transact as a dependency.
