<p align="center">
  <img src="assets/wordmark.svg" width="420" alt="byrote">
</p>

<p align="center">
  <strong>Code Mode writes code every run. byrote writes it once.</strong><br>
  Your agent thought about it once. Now it does it by rote.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/byrote"><img src="https://img.shields.io/npm/v/byrote?style=flat-square&color=111&labelColor=111" alt="npm"></a>
  <a href="https://github.com/lowcodrAI/byrote/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/lowcodrAI/byrote/ci.yml?style=flat-square&label=ci&labelColor=111" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-111?style=flat-square&labelColor=111" alt="Apache-2.0 licence"></a>
  <a href="https://github.com/lowcodrAI/byrote/stargazers"><img src="https://img.shields.io/github/stars/lowcodrAI/byrote?style=flat-square&color=111&labelColor=111" alt="Stars"></a>
</p>

<p align="center">
  <img src="assets/demo.gif" width="830" alt="A terminal session. byrote records an agent doing a payouts task, compiles the recording into a TypeScript module, verifies it, asks a person to approve, runs it in milliseconds and prints a receipt.">
  <br><sub>One real session, waits shortened. Its figures are this recording's own; the benchmark is <a href="#fig-03-the-receipt">fig. 03</a>.</sub>
</p>

```bash
npx byrote demo                                  # the whole loop on local data: no key, no database
npx byrote record payouts "Every morning, …"     # your agent, your MCP tools, once
npx byrote compile payouts --cron "0 7 * * *"    # a typed module you can read, test and diff
```

Claude Code already did it yesterday? Compile that session instead of running it again: `npx byrote import <session.jsonl> --name payouts` ([experimental](docs/agents.md#a-session-you-already-had)).

byrote is a TypeScript library and a command line. It records what an AI agent did, compiles it into one module, checks that module against the recording, and runs it on a schedule without a model. *By rote* means from memory, without thinking about it again.

<p align="center">
  <img src="assets/hero.png" width="600" alt="Rows of identical clerks in chrome helmets, each holding a rubber stamp in mid-air at exactly the same height">
</p>

## fig. 01: the problem

Agents do the same recurring task from zero every morning: same reasoning, same calls, same tokens.
It is slow, it costs money each time, and it can come out different on a Tuesday.
You cannot review it, test it or roll it back, because there is nothing to look at.

<p align="center"><img src="assets/fig-01-desk.png" width="640" alt="A tired office worker at a 1980s terminal, a tall stack of printed paper beside the chair"></p>

<p align="center"><img src="assets/fig-01-problem.svg" width="830" alt="Three runs of the same task, to scale: the agent takes 14 seconds each time, the compiled run is a sliver"></p>

## fig. 02: the loop

<p align="center"><img src="assets/fig-02-loop.svg" width="830" alt="Record, compile, verify, run and repair, drawn as five windows"></p>

1. **Record.** An agent does the task for real. byrote sits between it and its MCP tools and keeps every input and output.
2. **Compile.** A model turns the recording into one TypeScript module, bound to the schemas of the tools it uses.
3. **Verify.** Code replays the module against the recording, changes the data to see if the result follows, then does a dry run on live data. The model does not write its own tests.
4. **Run.** After a person approves, the module runs on a trigger. No model, except where you ask for one.
5. **Repair.** When something changes, failures are grouped, a fix is proposed and verified, and you approve a diff.

This is what comes out, shortened:

```ts
export default async function run(input: InputOf<typeof inputSchema>, { tools, llm, approval, agent }: WorkflowContext) {
  const { start, end, date } = yesterdayRange(new Date());
  const sheet = await tools.sheets.get_rows({ spreadsheet: input.spreadsheet, tab: input.tab });
  const { data: payouts } = await tools.payments.list_payouts({ created_gte: start, created_lt: end });

  const threshold = input.largeMultiplier * median(payouts.map((p) => p.amount));
  const rows = payouts.map((p) => sheet.rows[0].map((column) => cell(column, p, threshold)));

  await tools.sheets.append_rows({ spreadsheet: input.spreadsheet, tab: input.tab, rows });
  return { date, appended: rows.length };
}
```

`tools` are durable calls, `llm()` is one typed judgment, `approval()` waits for a person, and `agent()` hands a step back to a full agent. The [unshortened version](examples/payouts-to-sheet/workflow.ts) is in the examples.

## fig. 03: the receipt

<p align="center"><img src="assets/fig-03-receipt.svg" width="830" alt="A printed receipt comparing the agent run with the compiled run of the payouts task"></p>

<!-- table:receipt -->

| Task |  | Time | Tokens | Cost | Correct |
| --- | --- | --- | --- | --- | --- |
| **Payouts to a spreadsheet** | agent | 14.0 s | 10,662 | $0.058 | 5 of 5 |
|  | **compiled** | **61 ms**<br><sub>1.0 s with process start</sub> | **0** | **$0.00** | 20 of 20 |
| **Bank transfers to invoices** | agent | 12.6 s | 14,200 | $0.054 | 5 of 5 |
|  | **compiled** | **73 ms**<br><sub>1.1 s with process start</sub> | **0** | **$0.00** | 20 of 20 |
| **Support ticket triage** | agent | 9.7 s | 11,655 | $0.042 | 5 of 5 |
|  | **compiled** | **2.3 s**<br><sub>3.4 s with process start</sub> | **7,801** | **$0.024** | 5 of 5 |

<sub>Medians, claude-opus-5-5, 2026-12-16. The compiled time is the workflow inside a running process, as under `byrote serve`; "with process start" adds launching `byrote run` from a shell. Reproduce: `npm run bench -- --agent 5 --compiled 20`</sub>

<!-- /table -->

Ticket triage keeps a model, because reading a ticket takes judgment. It calls it only for that.

These services are local stand-ins that answer in milliseconds, so the times above show the overhead and not your network. Here is one task on real services, with the network in the way:

<!-- table:real -->

| Task |  | Time, median<br><sub>fastest to slowest</sub> | Tokens | Cost | Correct |
| --- | --- | --- | --- | --- | --- |
| **GitHub activity digest**<br><sub>real API, network included</sub> | agent | 19.9 s<br><sub>19.1 s to 22.5 s</sub> | 63,534 | $0.179 | 5 of 5 |
|  | **compiled** | **4.2 s**<br><sub>4.0 s to 5.1 s</sub><br><sub>5.6 s with process start</sub> | **0** | **$0.00** | 20 of 20 |

<sub>GitHub's own MCP server, read-only, over the public API, and the reference filesystem server. claude-opus-5-5, 2026-12-17. Compiling cost $0.166. Reproduce: `npm run bench:real -- --agent 5 --compiled 20`</sub>

<!-- /table -->

Over the network, the compiled run waits for GitHub just as the agent did: it makes the same ten calls, one after another, and most of its 4.2 s is that wait. What it drops is the thinking, so it uses no tokens, and compiling it cost $0.17, less than one agent run.

[Method, raw runs and limits](docs/benchmarks.md).

## fig. 04: why not the others?

Often you should use one of them.

| | a script your agent writes | byrote | Code Mode | n8n | Temporal |
| --- | --- | --- | --- | --- | --- |
| Who writes the workflow | a model, once, from the task text | a model, once, from a recording | a model, on every run | you, in an editor | you, in code |
| Model at run time | no | only in `llm()` steps | always | only in AI nodes | only if you call one |
| Tested before it goes live | by you | against the recording, by code | no | by you | by you |
| Survives a crash mid-run | if you build a journal | yes | depends on the host | per execution settings | yes, this is its job |
| Policy and approval on writes | if you build them | one policy for every call, approval built in | depends on the host | approval nodes you add | you write them |
| Connectors | whatever it imports | any MCP server | any MCP server | hundreds built in | you write them |
| Visual editor | no | no | no | yes | no |
| Maturity | yours to maintain | v0.2 | a technique, several vendors | years in production | years in production, at scale |
| **Choose it when** | **the task is small, and you will own the code** | **an agent already does the task, and it repeats** | **every request is different** | **people who do not code own the flow** | **you run critical systems at scale** |

[reelier](https://www.npmjs.com/package/@seldonframe/reelier) is the closest relative: it also replays what an agent did. byrote adds a typed module, a durable journal and a policy that covers every call.

## fig. 05: safe by design

<p align="center"><img src="assets/fig-05-approval.png" width="520" alt="A clerk in a chrome helmet waits, hands flat on the counter, while a woman signs the sheet in front of him"></p>

- [x] **One door.** Every tool call needs a single-use permit, and one function can issue it: allow, ask or deny, by tool and by argument. [A test](test/policy.test.ts) proves that nothing goes around it.
- [x] **No write twice.** The intent is saved before a write leaves, the result right after. If a crash falls in between, byrote asks a person what happened.
- [x] **No grading its own work.** The fixtures are the recording. The model that wrote the module never touches them.
- [x] **A person decides.** A version goes live after it passes and someone approves that exact hash. Versions never change afterwards.
- [x] **A real sandbox.** isolated-vm or QuickJS, in a child process with an empty environment (on Windows, only the path to the system folder). If neither loads, nothing runs.

These five are enforced on every run. Verification is evidence of another kind: it shows that the module reproduces what was recorded, not what it does with an input no recording showed.

One thing it cannot do: **tell you that the agent was right.** byrote repeats what it recorded. A wrong recording that gets approved stays wrong, so read the evidence that `approve` shows you. The [threat model](docs/threat-model.md) says where the other limits are, and what [a hostile line in a tool's output](docs/threat-model.md#prompt-injection) can and cannot do.

## fig. 06: quickstart

Node 22.13 or later. In a project where your agent already has a `.mcp.json`:

```bash
npm install --save-dev byrote
npx byrote init && npx byrote doctor

npx byrote record payouts "Every morning, append yesterday's payouts to the Finance sheet. Days are UTC."
npx byrote compile payouts --cron "0 7 * * *"
npx byrote verify payouts
npx byrote approve payouts

npx byrote serve          # fires triggers, resumes interrupted runs
```

SQLite by default. Set `BYROTE_DATABASE_URL` to a Postgres and it runs on [DBOS Transact](https://github.com/dbos-inc/dbos-transact-ts).

**Examples**, each with its recording and the module that came out: [payouts to a sheet](examples/payouts-to-sheet), [transfers to invoices](examples/invoice-matching), [ticket triage with `llm()`](examples/ticket-triage), [recorded from a chat](examples/recorded-from-chat), and one on real services: [a GitHub digest](examples/github-digest).

### Record with any of these

<!-- table:agents -->

| Agent | Version | Adapter works | Model | Mode | Passed the task | Recording, median | To a verified module, median | Tokens | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Pi | 1.8.0 | yes | Qwen4 35B-A3B Mix-33G, community abliterated build, local | recorded | **3 of 3** | 382.0 s | 846.7 s | 11,418 | local, no API cost |
| Pi | 1.8.0 | yes | Qwen4 35B-A3B Mix-33G, community abliterated build, local | code-first | **3 of 3** | 386.2 s | 386.4 s | 13,517 | local, no API cost |
| Claude Code | 2.1.337 | yes | claude-opus-5-5 | recorded | **3 of 3** | 14.2 s | 28.9 s | 10,639 | $0.058 |
| Claude Code | 2.1.337 | yes | claude-opus-5-5 | code-first | **3 of 3** | 28.6 s | 29.4 s | 17,851 | $0.147 |
| Codex CLI | 0.154.0 | yes | gpt-5.6-luna, the CLI default | recorded | **3 of 3** | 36.0 s | 83.0 s | 112,731 | not reported |
| Codex CLI | 0.154.0 | yes | Qwen3.8 27B Q8_0, local | recorded | **0 of 3** | none | none | not reported | local, no API cost |
| OpenCode | 2.0.32 | yes | Qwen3.8 27B Q8_0, local | recorded | **2 of 3** | 173.5 s | 529.5 s | 7,845 | local, no API cost |
| Codex CLI | 0.154.0 | yes | Qwen4 35B-A3B Q4_K_M, community abliterated build, local | recorded | **0 of 3** | none | none | not reported | local, no API cost |
| OpenCode | 2.0.32 | yes | Qwen4 35B-A3B Q4_K_M, community abliterated build, local | recorded | **0 of 3** | 83.4 s | none | 13,263 | local, no API cost |
| Pi | 1.8.0 | yes | Qwen4 35B-A3B Q4_K_M, community abliterated build, local | recorded | **2 of 3** | 49.5 s | 219.8 s | 9,399 | local, no API cost |
| Pi | 1.8.0 | yes | Qwen4 35B-A3B Q4_K_M, community abliterated build, local | code-first | **3 of 3** | 249.9 s | 250.2 s | 25,303 | local, no API cost |

<sub>Measured 2026-12-16 and 2026-12-17 on the payouts task, three attempts per row, none repeated. An attempt passes only if the agent's own result, the compile, the verification and a cold run were all correct. "Recorded": an agent does the task, then a model compiles it. "Code-first": the model writes the module and its run is the recording. "To a verified module" counts the recording and the compile, for the attempts that got there; model load is left out. Code-first tokens include writing the module; recorded tokens are the recording's only. "Adapter works" means at least one attempt with that agent, with any model, passed: a model that gets the task wrong does not make the agent unsupported. Local models ran on NVIDIA GB10 Grace Blackwell, 128 GB unified memory (a DGX Spark-class machine), and their times depend on it. Claude Code's rows run on Anthropic's API, and Codex's default model on OpenAI's, where the hardware does not apply. Every attempt is listed in [bench/agents.json](https://github.com/lowcodrAI/byrote/blob/main/bench/agents.json).</sub>

<!-- /table -->

With code-first recording, the same local model went from 2 of 3 to 3 of 3. `byrote record --code` has the model write the module and run it, reads live and writes held, instead of driving the tools in a loop. [How it works](docs/agents.md#code-first).

Any other MCP client can record through `byrote proxy`. Grok has no adapter and is untested. A Claude Code session you already had can be imported instead of recorded; Codex sessions cannot, because they keep the code Codex wrote and not each tool call. [More about agents](docs/agents.md).

### Give it back to your agent

An approved workflow can be one tool in your agent's list:

```bash
npx byrote expose payouts
claude mcp add byrote -- npx -y byrote mcp      # Claude Code
codex mcp add byrote -- npx -y byrote mcp       # Codex CLI
```

<!-- table:mcp -->

|  | Time | Tokens | Cost | Correct |
| --- | --- | --- | --- | --- |
| Claude Code does the task | 14.0 s | 10,662 | $0.058 | 5 of 5 |
| Claude Code calls the workflow | 6.2 s | 6,036 | $0.019 | 5 of 5 |

<sub>Whole sessions, medians, claude-opus-5-5, 2026-12-16. Reproduce: `npm run bench:mcp -- --runs 5 --task payouts-to-sheet`</sub>

<!-- /table -->

Pass an `idempotency_key` when a retry must not write twice. Without one, every call is a new run. [OpenCode, Pi and the details](docs/mcp.md).

### Teach Claude Code to use it

```
/plugin marketplace add lowcodrAI/byrote
/plugin install byrote@byrote
```

Three skills: `byrote` turns a recurring task into a workflow, `byrote-repair` fixes one that broke, `byrote-platform` runs byrote behind an agent platform. Each loads only when the conversation is about it.

## fig. 07: architecture and reference

| Understand it | Use it | Look it up |
| --- | --- | --- |
| [Architecture](docs/architecture.md) | [Quickstart](docs/quickstart.md) | [Command line](docs/cli.md) |
| [Threat model](docs/threat-model.md) | [Writing workflows](docs/workflows.md) | [Configuration](docs/config.md) |
| [Benchmarks](docs/benchmarks.md) | [Policy](docs/policy.md), [repair](docs/repair.md) | [TypeScript API](docs/api.md) |
| [Platform server](docs/server.md) | [Production](docs/operate.md) | [Platform protocol](protocol/v1/README.md) |
| | [For agent platforms](docs/platforms.md) | |

## Roadmap

- [x] **0.2:** several recordings of one task, compiled into one workflow that reproduces each
- [x] **0.2:** an agent finishes a run the script can't, without sending a write twice
- [x] **0.2:** `byrote server` and a Python SDK, for agent platforms
- [ ] A GitHub Action that runs an approved workflow on a cron, with no server
- [ ] Plain HTTP and OpenAPI tools next to MCP, under the same policy and journal
- [ ] A web page for approvals, next to the terminal
- [ ] OpenTelemetry export of the run timeline
- [ ] Measured adapters for more agents

Want one of them? [Open an issue](https://github.com/lowcodrAI/byrote/issues) or start with a [good first issue](https://github.com/lowcodrAI/byrote/labels/good%20first%20issue). [CONTRIBUTING.md](CONTRIBUTING.md) gets you running in three commands.

---

<p align="center">
  <sub>Apache-2.0 licence. Built by <a href="https://lowcodr.co">Lowcodr</a>.</sub>
</p>
