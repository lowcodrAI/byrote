# Agents

byrote can drive a signed-in agent CLI to record, to compile and to repair. Choose one per command, or in the [config](./config).

```bash
npx byrote record payouts "…" --agent codex
npx byrote compile payouts --agent claude --model claude-opus-5-5
```

While it records, the agent gets byrote's tools and none of its own: no shell, no file access, no web. If it uses a built-in tool anyway, the recording fails.

## Code-first

With `--code`, the model skips the agent run and writes the module itself:

```bash
npx byrote record payouts-to-sheet "…" --code --agent pi --model <model>
```

Each module it sends runs at once in the sandbox. Reads are live and go through the policy. Writes are held: the model sees each one, with every read's output and what `log()` printed, and fixes the module until it says the writes are right. A tool's return type is `any` until the module has read it; after that it is typed from the data, the way the version will be.

Then you see the writes, and confirm them. They are sent once, and that run is the recording. The same module goes through the [verification](./architecture#verification) any compiled module does, against that recording. If it fails, the model fixes it from the recording, as `compile` would. Approval is still `byrote verify` and `byrote approve`.

A platform does the same over HTTP, on its own model: see [code-first in the platform guide](./platforms#or-let-your-model-write-it-code-first).

What changes is where the model's work goes. Record-then-compile needs a model that can drive tools in a loop, then a second one that can write the module. Code-first needs only the second. `agent()` is not available while recording; a module that needs it is written by `compile`.

On the payouts task, every pair tried passed 3 of 3 code-first, including the Q4_K_M build that passed 2 of 3 by recording and compiling. The modules that failed along the way are listed with each attempt: mostly type errors, and a column the module could not fill until it had read the data.

<!-- table:codefirst -->

| Agent | Model | How | Passed the task | Time to a verified module, median | Tokens | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| Pi | Qwen4 35B-A3B Mix-33G, community abliterated build, local<br><sub>model load 77.1 s, not counted</sub> | record, then compile | **3 of 3** | 846.7 s | 11,418 | local, no API cost |
| Pi | Qwen4 35B-A3B Mix-33G, community abliterated build, local<br><sub>model load 112.4 s, not counted</sub> | code-first | **3 of 3** | 386.2 s | 13,517 | local, no API cost |
| Pi | Qwen4 35B-A3B Q4_K_M, community abliterated build, local<br><sub>model load 472 ms, not counted</sub> | code-first | **3 of 3** | 249.9 s | 25,303 | local, no API cost |
| Claude Code | claude-opus-5-5 | code-first | **3 of 3** | 28.6 s | 17,851 | $0.147 |

<sub>Measured 2026-12-17 on the payouts task, three attempts per row, none repeated, same pass criteria as above: the recording, the verification and a cold run all correct. Time is from the start of the recording to a verified module, compile included. For record-then-compile the tokens are the recording's only: these runs did not keep the compile's. The model's load time is measured once, before the first attempt, and left out. Local models ran on NVIDIA GB10 Grace Blackwell, 128 GB unified memory (a DGX Spark-class machine), and their times depend on it. Claude Code's rows run on Anthropic's API, where the hardware does not apply. Every attempt, with what had to be fixed, is in [bench/agents.json](https://github.com/lowcodrAI/byrote/blob/main/bench/agents.json).</sub>

<!-- /table -->

## Tested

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

A low score means the model often gets this task or the module wrong. It does not mean that a wrong version was activated: verification refused it, or the recording was already wrong, which is what your approval is for.

Local models ran behind an OpenAI-compatible endpoint: Qwen3.8 27B (Q8_0), and Qwen4 35B-A3B in two community builds, both abliterated: Q4_K_M and Mix-33G. The official 35B weights were not tested. Times leave out loading the model, which took between 40 seconds and 4 minutes the first time.

Pi with the Mix-33G build is the first local pair to pass 3 of 3, both by recording and compiling and [code-first](#code-first). It is slow: a median of 382 seconds to record and 847 seconds to a verified module, against 14 seconds to record with Claude Code on Opus.

Why the local attempts failed:

- **OpenCode**, with the 27B, 1 of 3: the model looked for a shell to explore the folder and never called a tool it had. With the 35B, 3 of 3: once it looked for a shell, twice it asked for the wrong day.
- **Codex CLI**, 6 of 6 with both models: the model called tools that do not exist in this run, such as `codex`, `sheets` or `finance`, so byrote stopped it before anything was recorded. The same adapter passed 3 of 3 with Codex's own default model.
- **Pi**, with the 35B Q4_K_M, 1 of 3: the module did not compile after four tries, and the recording had already asked for the wrong 20 minutes of the day.

With a hosted model, Codex CLI also had runs that failed before the task text named the year: it counted the wrong year once, and the wrong time zone once. Those runs are in [the benchmark notes](./benchmarks).

## A session you already had

<Badge type="warning" text="experimental" />

If Claude Code already did the task, you do not need to run it again. Its session files are in `~/.claude/projects/<folder>/`, one `.jsonl` per session:

```bash
npx byrote import ~/.claude/projects/<folder>/<session>.jsonl --name payouts-to-sheet
npx byrote compile payouts-to-sheet
```

The import keeps the MCP calls to the servers in your `byrote.config.json`, with their real arguments and results. Then the recording goes through the same compile, verification and approval as any other.

It refuses, rather than guess, when:

- a call has no result in the file, or the client cut the result short because it was too long,
- the session used tools byrote cannot replay, such as the shell or file edits. If they did not matter to the task, pass `--allow-other-tools` and they are left out,
- a subagent made calls, or a server in the session is not in your config.

Credentials that byrote knows by their shape or the name of their field are redacted before anything is stored. The file has token counts but no price, so the receipt shows the cost as not reported. The task is the session's first message; pass `--task` if that was not it.

Codex sessions cannot be imported: Codex calls MCP tools from code it writes, and its session file keeps that code and what it printed, not each call and its result. Record those with `byrote record --agent codex`.

A session is only as right as it was. The approve screen shows what was read and written: check it.

## Any other agent

`byrote proxy` is an MCP server that wraps your MCP servers and writes down what passes through. Any MCP client can use it:

```json
{ "mcpServers": { "byrote": { "command": "npx", "args": ["-y", "byrote", "proxy", "payouts-to-sheet"] } } }
```

Do the task, disconnect, and compile the recording. Writes are refused unless the policy allows them or you add `--allow-writes`.

Grok has no adapter and was not tested. It should work through the proxy if it can connect to a stdio MCP server.

## Skills for Claude Code

```
/plugin marketplace add lowcodrAI/byrote
/plugin install byrote@byrote
```

The plugin has three skills, each a short page that loads only when a conversation needs it, with the details in its `references/` folder. The plugin is in [plugins/byrote](https://github.com/lowcodrAI/byrote/tree/main/plugins/byrote):

| Skill | Loads when |
| --- | --- |
| `byrote` | a task an agent repeats should become a workflow: record, compile, verify, approve, schedule |
| `byrote-repair` | a workflow failed: an investigation, a drift, a run in doubt, the agent fallback |
| `byrote-platform` | byrote runs behind an agent platform: `byrote server`, the callback, tenants, the SDKs |

<!-- table:skills -->

| Prompt about | Prompts | Loaded the right skill, or none | Loaded a wrong byrote skill |
| --- | --- | --- | --- |
| a recurring task to automate | 3 | 6 of 6 | 0 of 6 |
| a workflow that broke | 3 | 6 of 6 | 0 of 6 |
| byrote behind an agent platform | 3 | 6 of 6 | 0 of 6 |
| something else (a cron job, a median) | 2 | 4 of 4 | 0 of 4 |

<sub>Measured 2026-12-17 with claude-opus-5-5, 2 runs per prompt. Reproduce: `bench/skills.sh --model claude-opus-5-5`; the prompts are in [evals/](https://github.com/lowcodrAI/byrote/tree/main/plugins/byrote/evals).</sub>

<!-- /table -->

## A model without an agent

With `ANTHROPIC_API_KEY` set, or `"provider": "anthropic"`, byrote calls the API directly. The [API page](./api) shows how to plug in something else.
