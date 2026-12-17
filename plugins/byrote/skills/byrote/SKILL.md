---
name: byrote
description: Turn a task an agent repeats (every morning, every week, on every webhook) into a byrote workflow - a typed TypeScript module that runs without a model - by recording it, compiling it, verifying it, approving it and scheduling it. Use when someone wants a recurring agent task to stop costing tokens, to run on a cron or webhook, or asks how to record, compile, verify, approve or run a byrote workflow. Not for fixing a workflow that already fails (byrote-repair) or for running byrote as a server for other users (byrote-platform).
---

# byrote: from a recurring task to a workflow

byrote watches an agent do a task once through MCP, compiles what it did into one module, checks the module against that recording, and runs it with no model except explicit `llm()` steps.

## Steps

1. **Set up.** In the project folder, `byrote.config.json` lists the MCP servers and a policy. `npx byrote init` writes one. Every write the workflow may make needs a rule (`allow`, `ask` or `deny`). See [references/config.md](references/config.md).
2. **Record.** `npx byrote record <name> "<task>"` runs an agent with byrote's tools only. Write the task as it should run any day: relative dates ("yesterday"), the exact output wanted, the rule for edge cases.
   - `--code`: the model writes the module directly; each version runs with live reads and held writes. Prefer it when the model is good at code but weak at long tool loops, such as a small local model.
3. **Compile.** `npx byrote compile <name> [--cron '0 7 * * *' | --webhook /path]`. Recording the task again on a different kind of day and compiling again makes one module that covers both.
4. **Verify.** `npx byrote verify <name>` replays the recordings and dry-runs against live data with writes held. No model grades it.
5. **Approve.** `npx byrote approve <name>` shows the recorded reads and writes. The person approving checks that the agent was right in the first place: verification cannot know.
6. **Run.** `npx byrote run <name>` once, or `npx byrote serve` for the triggers.

## Gotchas

- Approval is a person's decision. Never approve on the user's behalf unless they said so for this version.
- A recording is only as right as the agent was. If the writes in it are wrong, record again; do not approve.
- The module is typed against the tools as recorded. A tool that later changes its input stops runs with `SCHEMA_DRIFT`: that is byrote-repair's job.
- Writes not allowed by the policy are refused while recording. `--allow-writes` lets them through for that recording only.

More: [references/commands.md](references/commands.md) for every command and flag, [references/workflow-module.md](references/workflow-module.md) for writing or reading a module by hand.
