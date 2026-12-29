# The agent fallback

```json
{ "onFailure": { "*": "fail", "payouts-to-sheet": "agent" } }
```

When the script stops with `OUTPUT_DRIFT`, `OUTPUT_UNCHECKED`, `SCRIPT_ERROR` or `TOOL_ERROR`, an agent finishes the run. It gets the task, the input, the script, the journal so far and the failure, and only the tools the version was granted. The policy applies to each call; a write that needs approval is refused, not asked.

- Each agent call is journaled. A crash resumes without repeating a finished write.
- Writes the script already made are answered from the journal when the agent asks for the same tool with the same arguments.
- A write that failed for the script waits for a person when the agent makes it again: the tool may have made it before it failed. So does one the script had made once and then failed to make again. Not for a tool marked idempotent, nor, in the first case, for a platform's callback that answered `error`.
- The limit: a write with other arguments is a new write. If the script appended 14 rows one by one and the agent appends 15 in one call, 14 are duplicated. Use tools that are idempotent by content (an upsert keyed on an id) and mark them in `idempotent`.
- `TOOL_AUTH`, denials and rejections never fall back, nor does a failure of byrote's own, such as a database it cannot write to.
- The run ends `completed_by: "agent"` with the fallback's tokens and cost, and the investigation stays open.

On a server, a tenant sets it with `on_failure` in its config.

Full text: https://github.com/lowcodrAI/byrote/blob/main/docs/repair.md#agent-fallback
