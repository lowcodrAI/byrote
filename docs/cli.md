# Command line

`byrote <command> --help` prints the options of one command.

## Start here

| Command | |
| --- | --- |
| `byrote demo [payouts-to-sheet\|invoice-matching\|ticket-triage] [--live] [--agent <a>] [--yes]` | The whole loop on local data, in a new folder. Only --live and ticket-triage call a model |
| `byrote init` | Write byrote.config.json for this folder |
| `byrote doctor` | Check the sandbox, the database, the tool servers and the agents |

## The loop

| Command | |
| --- | --- |
| `byrote record <name> "<task>" [--agent claude\|codex\|opencode\|pi] [--model <m>] [--allow-writes]` | Let an agent do the task once, and keep every call it makes |
| `byrote record <name> "<task>" --code [--cron '<expr>' \| --webhook /path \| --trigger <file.json>]` | [Code-first](./agents#code-first): the model writes the module, its run is the recording, and the module is verified against it |
| `byrote proxy <name> [--allow-writes]` | Record from your own agent: an MCP server that wraps your MCP servers |
| `byrote compile <recording...> [--only] [--cron '<expr>' \| --webhook /path \| --trigger <file.json>] [--as <workflow>] [--agent <a>] [--model <m>]` | Turn recordings into one typed module, and check it against each |
| `byrote verify <workflow> [--version <n>] [--offline]` | Judge a version against the recording, then against live data with writes held back |
| `byrote approve <approval\|workflow> [--by <name>] [--note <text>] [--already-done [--output <json>]]` | Approve a version, a held write, or a paused step |
| `byrote reject <approval\|workflow> [--by <name>] [--note <text>]` | Say no |
| `byrote run <workflow> [--input <json>]` | Run the active version. No model, except for explicit llm() steps |

## For agents

| Command | |
| --- | --- |
| `byrote mcp [--allow-writes]` | Serve approved, exposed workflows to your agent as MCP tools (stdio) |
| `byrote expose <workflow>` | Let agents call this workflow as one MCP tool |
| `byrote unexpose <workflow>` | Take it away from agents again |

## Operate

| Command | |
| --- | --- |
| `byrote serve [--port 8321] [--host 127.0.0.1]` | Run triggers (cron, webhook, poll), resume runs, apply retention |
| `byrote approvals` | Everything waiting for a person |
| `byrote runs [workflow] [--json]` | Recent runs, optionally filtered by workflow. Use `--json` for an array of the table rows with `createdAt` in milliseconds since the Unix epoch. |
| `byrote timeline <run> [--json]` | Every step of a run, with timing and cost |
| `byrote receipt <workflow> [--json\|--markdown]` | Compare time, tokens, tool calls and cost. Use `--markdown` for a table and notes to paste into a pull request. |
| `byrote resume <run>` | Continue a run whose process died |
| `byrote prune [--days 30]` | Delete old runs and unused recordings. Versions are kept |

## Repair

| Command | |
| --- | --- |
| `byrote investigations` | Failures, grouped by workflow, step and error |
| `byrote repair <investigation> [--keep-run-out] [--agent <a>] [--model <m>]` | Have a fix proposed, verified and shown as a diff. You approve it |
| `byrote recordings <workflow> [--drop <recording>]` | The recordings a workflow compiles from, and the paths they cover |
| `byrote diff <workflow> <from> <to>` | Compare two versions |

## Inspect

| Command | |
| --- | --- |
| `byrote list` | Workflows and their active version |
| `byrote show <workflow> [--version <n>]` | Print a version's source |
| `byrote export <recording>` | Print a recording as JSON: a [recording file](https://github.com/lowcodrAI/byrote/blob/main/protocol/recording/README.md), with its version |
| `byrote import <file> [--name <name>] [--task <text>] [--allow-other-tools]` | Add a recording: a trace.json from `export`, or (experimental) a Claude Code session file. A recording file of a version this byrote does not read is refused, and so is one with a field of the wrong kind. What a file holds is redacted again as it is stored, and a file with a control character in a name is refused |

`approve`, `reject` and `expose` refuse to run when the environment says an agent started them. See the [threat model](./threat-model#where-it-stops) for what that is worth.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done. For `run`, `resume` and an `approve` that lets a run go on: the run completed |
| `1` | It failed: a run failed, a version did not verify, a `doctor` check failed, you answered no to a question it asked, or the workflow, run or recording you named does not exist |
| `2` | The command could not start: an unknown command or option, a missing argument, a value that is not the number or the JSON it should be, a file that cannot be read, or a configuration that cannot be used |
| `3` | A run stopped to wait for a person: an approval, or a write whose result is unknown. Nothing failed, and nothing is retried. Decide it with `byrote approve`. Running the command again starts another run |

In a script or a CI job, treat `3` as "not finished yet", not as an error to retry.

`byrote reject` exits `0` once the rejection is stored. Rejecting a call that a run was waiting on ends that run, so that exits `1`.

The code does not depend on who reads the output. In `byrote run sync | head -1` the run goes on after `head` has left, and `byrote` still exits `3` if it waits. Your shell reports that code with `set -o pipefail`.
