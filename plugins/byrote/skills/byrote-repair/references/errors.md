# Failure codes

| Code | What happened | What to do |
| --- | --- | --- |
| `SCHEMA_DRIFT` | A tool changed its input schema, or is gone. Stopped before the first call | Repair: the model follows the new schema |
| `OUTPUT_DRIFT` | A read returned a shape that was not in the recording | Repair; check whether the field was renamed or the data changed |
| `OUTPUT_UNCHECKED` | A read answered, and the check of its shape could not be finished | Not the script's fault. Read the reason: if other programs kept the processor busy, start the run again; if the check takes too long, ask the tool for less at once; if the version's schema is too large, missing or not a JSON Schema, starting again changes nothing: the tool needs another output schema |
| `TOOL_ERROR` | The tool answered with an error. A write may have been made all the same | Read the error in the timeline. Often the data, sometimes the script. Check the outside world before you make a write again by hand or start another run |
| `TOOL_UNAVAILABLE` | The server could not be reached after three tries | Fix the server, then resume |
| `TOOL_AUTH` | A connection's credentials are gone | The user named in the run reconnects; resume. Never falls back to an agent |
| `SCRIPT_ERROR` | The module threw | Repair. The message is the script's own `Error` |
| `POLICY_DENIED`, `APPROVAL_REJECTED` | The policy or a person said no | A decision, not a bug. Change the policy if it was wrong |
| `LLM_OUTPUT_INVALID` | An `llm()` answer did not match its schema | Repair the step's task or schema |
| `LIMIT_WALL_CLOCK`, `LIMIT_MEMORY`, `LIMIT_TOOL_CALLS` | A limit was reached | Raise `limits` in the config, or repair a loop |
| `NON_DETERMINISM` | A replay asked for a different call than the journal has | The module reads something outside its input and clock. Repair |

Full list: https://github.com/lowcodrAI/byrote/blob/main/docs/repair.md#what-usually-breaks
