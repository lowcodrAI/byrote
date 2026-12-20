# Commands

| Command | |
| --- | --- |
| `byrote init` | Write a `byrote.config.json` |
| `byrote demo [payouts-to-sheet] --yes` | The whole loop on local demo servers, no key |
| `byrote record <name> "<task>" [--agent claude\|codex\|opencode\|pi] [--model <m>] [--allow-writes]` | An agent does the task once; every call is kept |
| `byrote record <name> "<task>" --code` | The model writes the module; the run you confirm is the recording |
| `byrote proxy <name>` | An MCP server that records any MCP client |
| `byrote import <file> --name <name>` | A trace.json, or a Claude Code session file (experimental) |
| `byrote compile <recording...> [--only] [--cron '<expr>' \| --webhook /path] [--as <workflow>]` | One module from the recordings, verified against each |
| `byrote recordings <workflow> [--drop <recording>]` | The recordings a workflow compiles from |
| `byrote verify <workflow> [--version <n>] [--offline]` | Replays, then a dry run on live data with writes held |
| `byrote approve <approval\|workflow> [--by <name>]` / `byrote reject …` | Decide a version, a held write or a paused step |
| `byrote run <workflow> [--input <json>]` | Run the active version |
| `byrote serve [--port <n>]` | Fire cron, webhook and poll triggers |
| `byrote list`, `show`, `runs`, `timeline <run>`, `receipt <workflow>` | Inspect |

Exit codes: `0` done, `1` failed, `2` the command could not start (usage or configuration), `3` a run is waiting for a person. On `3`, do not run the command again: that starts another run. A person decides it with `byrote approve`.

Full reference: https://github.com/lowcodrAI/byrote/blob/main/docs/cli.md
