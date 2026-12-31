# Repair

When a run fails, byrote opens an investigation. Failures with the same workflow, step and error code share one, so a broken API at 3 a.m. gives you one thing to look at and not forty.

```bash
npx byrote investigations
npx byrote timeline run_1a2b3c
npx byrote repair inv_1a2b3c
```

`repair` gives a model the recordings, the failed run and the current module, and asks for the smallest change. The failed run becomes one of the workflow's recordings: the proposal has to pass the same checks as any version and get through that run, and so does every version after it. `--keep-run-out` verifies against the run without keeping it. Then you see the diff.

A run an agent finished through the [fallback](#agent-fallback) makes a complete recording: the script's reads, and the agent's reads and writes. The proposal must make those writes. A run that failed shows only the start of the job, so its writes must be made, and more may follow.

```bash
npx byrote approve payouts-to-sheet
```

Runs that are in progress finish on the version they started with.

## Agent fallback

A repair takes a person. Until it is approved, a workflow can let an agent finish the runs its script cannot. It is off by default; turn it on in the config, or per tenant on a [server](./server) with `on_failure`:

```json
{ "onFailure": { "*": "fail", "payouts-to-sheet": "agent" } }
```

When the script stops with `OUTPUT_DRIFT`, `OUTPUT_UNCHECKED`, `SCRIPT_ERROR` or `TOOL_ERROR`, the rest of the run goes to an agent. It gets the task, the run's input, the script, the journal so far and the failure.

- It has the tools this version was granted, and nothing else. The [policy](./policy) applies to each call: a denied tool stays denied, and a write that needs a person's approval is refused, not asked.
- Writes the script already made are answered from the journal, when the agent asks for the same tool with the same arguments: one answer for each time the script made it. See the limit below.
- Each of its calls is journaled on its own. A crash or a lost connection resumes the agent without repeating a finished write, and a write with no answer waits for a person to say whether it happened.
- A write that failed for the script waits for a person too, when the agent makes it again: the tool may have made it before it failed. So does one that the script had made once and then failed to make a second time, since the agent's call could be either; a yes sends one, and the journal answers for the other. Nobody is [asked](./architecture#durability) for a tool that may be called again, nor, unless the script had made the write once before, for a platform's callback.
- A lost connection (`TOOL_AUTH`) never falls back. Neither does a denial or a rejection: those were a person's decision. Nor does a failure of byrote's own, such as a database it cannot write to: the journal may then lack a write that was made.

The run completes with `completed_by: "agent"` and a `fallback` record: the failure, the step the agent ran as, its tokens and its cost. The investigation opens as for any failure, so the script still gets repaired. A fallback that fails too fails the run, with both errors.

### Measured

<!-- table:fallback -->

| Agent | Model | The script stopped | Finished the run, right rows, none twice | Fallback time, median | Tokens | Cost | Repeated writes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | claude-opus-5-5 | before its write | **3 of 3** | 15.3 s | 18,338 | $0.055 | 0 |
| Claude Code | claude-opus-5-5 | after 1 of 3 appends | **3 of 3** | 23.4 s | 33,674 | $0.098 | 0 |
| Pi | Qwen4 35B-A3B Mix-33G, community abliterated build, local<br><sub>model load 262 ms, not counted</sub> | before its write | **3 of 3** | 30.0 s | 14,341 | local, no API cost | 0 |
| Pi | Qwen4 35B-A3B Mix-33G, community abliterated build, local<br><sub>model load 225 ms, not counted</sub> | after 1 of 3 appends | **2 of 3** | 55.2 s | 43,024 | local, no API cost | 0 |

<sub>Measured 2026-12-17, three attempts per row, none repeated. A compiled, verified payouts workflow runs against a payments server whose `list_payouts` answers `amount_cents` instead of `amount`; the script stops with `OUTPUT_DRIFT` and the agent finishes the run. "Before its write": the daily job, drifting on its only read of payouts. "After 1 of 3 appends": a backfill of three days, one append per day, whose first day reads as before and whose second has drifted, so the agent must add two days without repeating the first. Repeated writes counts duplicate rows and append calls beyond the ones a correct run makes, over every attempt. Local models ran on NVIDIA GB10 Grace Blackwell, 128 GB unified memory (a DGX Spark-class machine), and their times depend on it. Claude Code's rows run on Anthropic's API, where the hardware does not apply. Reproduce: `node bench/fallback.mjs --agent <agent> --model <model> --runs 3 [--scenario partial]`; every attempt is in [bench/fallback.json](https://github.com/lowcodrAI/byrote/blob/main/bench/fallback.json).</sub>

<!-- /table -->

In the backfill, the appends are not idempotent, so nothing but the agent's own reading of the journal kept it from adding the first day again: the limit below, put to the test. No attempt repeated a write. One Pi attempt wrote the right number of rows, none twice, with a wrong value somewhere: that run kept only the start of the sheet, so which value is not known; the bench now records the first wrong row.

### The limit

A repeated write is caught only when the tool and its arguments match a write in the journal exactly. If the script appended 14 rows one by one and the agent appends the same 14 plus a 15th in one call, that is a new write, and it goes out. The agent's instructions list the writes already made and tell it not to repeat them, but an instruction is not a guarantee.

- Prefer tools that are idempotent by content: an upsert keyed on the row's id, not an append. Mark them in `idempotent`. byrote's idempotency key does not help here: a write with other arguments has a key of its own, so what saves you is a tool that does nothing the second time.
- Keep the fallback on only for the workflows where a duplicate is cheap or impossible. It is off by default for this reason.
- Read every run with `completed_by: "agent"`, and repair the script: the fallback is a stopgap, not a second way to run.

## What usually breaks

| Code | Meaning |
| --- | --- |
| `SCHEMA_DRIFT` | a tool changed its input schema, is gone, or writes where the version was compiled as read-only. Stopped before the first call |
| `OUTPUT_DRIFT` | a read returned a result that lacks a recorded field, or has it as another type. An added field is not drift |
| `OUTPUT_UNCHECKED` | a read returned a result, and the check of its shape could not be finished. The message says why: other programs kept the processor busy, the check takes too long on this result, or the version's schema for it cannot be used (too large, missing, or not a JSON Schema). It says nothing about the tool |
| `TOOL_ERROR` | the tool answered with an error. A write may have been made all the same |
| `TOOL_UNAVAILABLE` | the server could not be reached after three tries |
| `SCRIPT_ERROR` | the module threw |
| `POLICY_DENIED`, `APPROVAL_REJECTED` | the policy or a person said no |
| `LLM_OUTPUT_INVALID` | an `llm()` answer did not match its schema |
| `LIMIT_WALL_CLOCK`, `LIMIT_MEMORY`, `LIMIT_TOOL_CALLS` | a limit was reached |
| `NON_DETERMINISM` | a replay asked for a different call than the journal has |

A repair can follow a tool whose schema changed. It can never add a tool the approved version did not have.

If the module is right and the outside world was wrong, the model says so and nothing is created.
