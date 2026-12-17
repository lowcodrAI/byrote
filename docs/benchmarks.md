# Benchmarks

Three recurring tasks, done by an agent and by the workflow compiled from one recording of it. Each run starts from fresh data and its result is compared with an independently written answer, so "correct" means the right rows were written and not only that nothing crashed.

## Agent and compiled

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

The third task reads free text, so its compiled version keeps one `llm()` step per ticket. That is why it is neither instant nor free.

## On a real service

The tasks above use local stand-ins. This one reads four public repositories through [GitHub's own MCP server](https://github.com/github/github-mcp-server), started read-only, and writes a file through the reference filesystem server. Both sides wait for the network. The task and the module are in [examples/github-digest](https://github.com/lowcodrAI/byrote/tree/main/examples/github-digest).

<!-- table:real -->

| Task |  | Time, median<br><sub>fastest to slowest</sub> | Tokens | Cost | Correct |
| --- | --- | --- | --- | --- | --- |
| **GitHub activity digest**<br><sub>real API, network included</sub> | agent | 19.9 s<br><sub>19.1 s to 22.5 s</sub> | 63,534 | $0.179 | 5 of 5 |
|  | **compiled** | **4.2 s**<br><sub>4.0 s to 5.1 s</sub><br><sub>5.6 s with process start</sub> | **0** | **$0.00** | 20 of 20 |

<sub>GitHub's own MCP server, read-only, over the public API, and the reference filesystem server. claude-opus-5-5, 2026-12-17. Compiling cost $0.166. Reproduce: `npm run bench:real -- --agent 5 --compiled 20`</sub>

<!-- /table -->

The compiled run makes the same ten calls as the agent, one after another, and most of its time is spent waiting for GitHub. Network time varies, so the table gives the fastest and slowest run as well as the median. "With process start" adds launching byrote and both servers, one of them in docker. Compiling cost $0.17, less than one agent run, and every run on both sides was correct.

The oracle asks the GitHub REST API directly which releases were published and which pull requests were merged that UTC day, and checks every line of the digest against it. Compiled runs are spaced ten seconds apart to stay under GitHub's search limit; the pause is not part of any time.

## What the compile costs

<!-- table:once -->

| Task | Compile, once | Pays back after | With process start |
| --- | --- | --- | --- |
| Payouts to a spreadsheet | 15.2 s, $0.069 | 2 runs | 1.0 s |
| Bank transfers to invoices | 14.8 s, $0.068 | 2 runs | 1.1 s |
| Support ticket triage | 11.0 s, $0.047 | 3 runs | 3.4 s |

<!-- /table -->

The compiled time is the run itself inside a live process, which is what `byrote serve` does. Starting the command line adds Node's start-up, shown in the last column.

## Called by an agent

This is a different measurement, because a model still decides to make the call. See [MCP](./mcp).

<!-- table:mcp -->

|  | Time | Tokens | Cost | Correct |
| --- | --- | --- | --- | --- |
| Claude Code does the task | 14.0 s | 10,662 | $0.058 | 5 of 5 |
| Claude Code calls the workflow | 6.2 s | 6,036 | $0.019 | 5 of 5 |

<sub>Whole sessions, medians, claude-opus-5-5, 2026-12-16. Reproduce: `npm run bench:mcp -- --runs 5 --task payouts-to-sheet`</sub>

<!-- /table -->

## Other agents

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

Before the task said which time zone "yesterday" is in, Codex got it wrong twice: once it recorded the wrong year, and once it used the machine's local days. Verification cannot catch that, because it compares the module with the recording. The task text and byrote's prompt were then made explicit and the scores above were measured from zero. That is also why `approve` shows the recorded inputs first.

## Limits of these numbers

- The payments service, spreadsheet, bank, ledger, helpdesk and chat are local stand-ins that speak MCP. They answer in milliseconds. With real services, both sides wait for the network: see [On a real service](#on-a-real-service).
- Cost is the list price of the tokens used, as the agent reports it.
- The tasks are small: three to ten tool calls. Longer tasks widen the gap, harder ones may not compile on the first try.
- One machine, one day. The raw runs are in [bench/](https://github.com/lowcodrAI/byrote/tree/main/bench).

## Reproduce

```bash
git clone https://github.com/lowcodrAI/byrote && cd byrote && npm install
npm run bench -- --agent 5 --compiled 20
npm run bench:mcp -- --runs 5 --task payouts-to-sheet
npm run bench:real -- --agent 5 --compiled 20     # needs docker and a signed-in gh
node bench/agent.mjs --agent codex --runs 3
```

These call real models and cost money.
