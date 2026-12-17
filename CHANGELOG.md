# Changelog

## 0.1.1, not released yet

- Fixed: on Postgres, a process starting up could deadlock with a worker writing to the same database and exit with "deadlock detected". Opening a database now reads its schema version and changes nothing when it is current. When it is behind, one process migrates it while the others wait, and a migration that still deadlocks with a writer is retried once.

## 0.1.0, not released yet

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
