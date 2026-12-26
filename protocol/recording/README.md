# byrote recording, version 1

The file `byrote export <recording>` writes and `byrote import <file>` reads: one run of an agent, with every tool call it made, the arguments it sent and what came back. Its JSON Schema is [`v1.json`](v1.json).

```json
{
  "$schema": "https://raw.githubusercontent.com/lowcodrAI/byrote/main/protocol/recording/v1.json",
  "version": 1,
  "name": "payouts-to-sheet",
  "task": "Every morning, append yesterday's payouts to the Finance sheet. Days are UTC.",
  "calls": [
    { "seq": 0, "tool": "payments.list_payouts", "effect": "read", "args": { "created_gte": 1797292800 }, "output": { "data": [] }, "startedAt": 1797404400000, "durationMs": 41 }
  ],
  "tools": [
    { "name": "payments.list_payouts", "server": "payments", "tool": "list_payouts", "inputSchema": { "type": "object" }, "effect": "read", "idempotent": false }
  ]
}
```

Shortened: the schema lists every field. The [examples](../../examples) hold whole files.

- **Version.** `version` is a whole number. Within a version fields are only added, so a reader ignores the ones it does not know. A change that would break a reader gets a new number. A file with no `version` was written before files had one, and is read as version 1. `byrote import` refuses a version it does not read, and a version 1 file with a field of the wrong kind.
- **Calls** are in the order the agent made them, with `seq` from 0. A call has `output` when the tool answered, and `error` when it failed.
- **Effect** is `read` or `write`. A tool that does not say it only reads is a write. The field reports what the tool was where the recording was made. It grants nothing: the reader's own servers say what a tool does, and byrote stops when a file calls a tool a read and its server says it writes.
- **Tools** are the definitions of the tools the calls used, as they were at the time. Verification pins their input schemas.
- **Secrets.** byrote redacts known credential shapes and field names before it stores a recording. When it imports a file, which may come from a tool that does not, it does so over the whole file, fields it does not know included. In `tools` it looks for credential shapes only, because a schema may have a property called `password`. In the rest of the file a secret becomes `[redacted A]`: the same letter for the same secret in the whole file, and another letter for another one. The word before a credential, as in `Bearer [redacted A]`, stays. A secret that byrote knows from its field is also taken out of the texts that quote it, when it has 8 to 4,096 characters, a letter, and something that is neither a letter nor a space. A mark that is in the file already stays as it is, and its letter is given to no other secret. A file from 0.4.0 or earlier has `[redacted]` for all of them, and so has `tools`. That is a filter: a recording still holds real data, so read one before you publish it.
- **Names.** The command line prints a recording's name, its model, its source, its tool names and the id of its run as they are. `byrote import` refuses a file that has a control character in one of them, or a character that reorders text, and a file that nests values more than 200 deep.
- **Trust.** Verification builds its fixtures from this file, and takes it as what happened. Import only a recording you made, or one you have read.

This is not the platform protocol. A platform sends a recording call by call, over HTTP: see [`../v1/`](../v1/README.md#recording).
