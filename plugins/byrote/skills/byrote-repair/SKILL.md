---
name: byrote-repair
description: Fix a byrote workflow that stopped working - a failed or stuck run, an open investigation, SCHEMA_DRIFT, OUTPUT_DRIFT, OUTPUT_UNCHECKED, TOOL_ERROR, SCRIPT_ERROR, TOOL_AUTH, a write left in doubt, a run an agent had to finish - by reading the timeline, proposing a repair, verifying it and getting it approved. Use when a byrote run failed, an API or MCP tool changed under a workflow, someone asks why a workflow broke, or whether to turn on the agent fallback. Not for creating a new workflow (byrote) or running byrote for a platform's users (byrote-platform).
---

# byrote-repair: when a workflow breaks

Failures with the same workflow, step and error code share one investigation. A repair is a new version: it passes the same checks as any version, a person approves it, and runs already going finish on their old version.

## Steps

1. **Find it.** `npx byrote investigations` lists open ones. `npx byrote timeline <run>` shows every step, its input and output, and where it stopped.
2. **Read the code.** It says what to do; see [references/errors.md](references/errors.md). Some are not the script's fault: `TOOL_AUTH` needs the user to reconnect, `TOOL_UNAVAILABLE` is the server, `OUTPUT_UNCHECKED` is a check that did not finish, `POLICY_DENIED` and `APPROVAL_REJECTED` were decisions.
3. **Repair.** `npx byrote repair <investigation>` gives a model the recordings, the failed run and the module, and asks for the smallest change. It shows the diff and the verification. The failed run joins the workflow's recordings, so every later version must get through it (`--keep-run-out` to verify without keeping it).
4. **Approve.** `npx byrote approve <workflow>` after reading the diff. A repair can follow a tool whose schema changed; it can never add a tool the approved version did not have.
5. **Resume.** A run parked on a write with no answer, or on one that failed and is about to be made again, waits for a person: `npx byrote approve <approval> --already-done` records it as done when it happened, `npx byrote approve <approval>` sends it again when it did not. `npx byrote resume <run>` continues a run whose process died.

## Gotchas

- Never mark a write as done or not done without evidence from the tool's side (the sheet, the payment, the message). Guessing either way repeats or loses a write.
- If the module is right and the outside world was wrong (a bad day of data, an outage), the repair says so and creates nothing. Do not force a change.
- The agent fallback (`onFailure: "agent"`) is a stopgap until the repair is approved. It catches a repeated write only on an exact match of tool and arguments, so keep it to workflows whose writes are idempotent by content. See [references/fallback.md](references/fallback.md).
- A run finished by the fallback is `completed_by: "agent"`: it still opened an investigation. Repair the script.
