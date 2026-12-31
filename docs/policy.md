# Policy

Every tool call, while recording and while running, goes through one function. It answers `allow`, `ask` or `deny`.

```json
{
  "policy": {
    "defaults": { "read": "allow", "write": "ask" },
    "rules": [
      { "tool": "sheets.append_rows", "effect": "allow", "args": { "spreadsheet": "Finance" } },
      { "tool": "payments.refund", "effect": "ask", "args": { "amount": { "gt": 5000 } }, "reason": "large refund" },
      { "tool": "*.delete_*", "effect": "deny" }
    ]
  }
}
```

- `tool` is a glob over `server.tool`.
- `args` maps a dotted path to a value, or to a matcher: `equals`, `in`, `matches` (a regular expression), `lt`, `lte`, `gt`, `gte`, `not` (negates a nested matcher, e.g. `{ "not": { "matches": "^/srv/reports/" } }`). All of them have to match, and a missing argument matches nothing (including `not`). A deny rule with an argument matcher (including `not`) does not fire when the argument is missing, so the tool's schema must require that argument if the deny rule is intended to fail closed. A `matches` pattern gets 100 ms of processor time on a call's arguments: one that takes longer denies the call and the reason names the pattern, so write patterns that do not backtrack (`^(a+)+$` does).
- When several rules match, the strictest one wins. Order does not matter.
- When none match, the defaults apply: reads are allowed, writes ask.
- `effect` is exactly `allow`, `ask` or `deny`. A policy is checked when `byrote.config.json` loads and when a platform sends `PUT /config`: an unknown effect, rule key or matcher key is an error that names the rule. A matcher object takes only the keys above; to match a literal object, write `{ "equals": { ... } }`. Should an unchecked policy reach a call anyway, any effect but `allow` or `ask` counts as `deny`.

## Read or write

A tool is a read only if its server says so with the MCP annotation `readOnlyHint`. Anything else is a write. Correct a server that gets this wrong:

```json
{ "effects": { "crm.search_*": "read" } }
```

A recording does not decide this. It reports what a tool was on the machine that recorded, and a recording file can come from someone else. When a recording calls a tool a read and the server says it writes, `byrote verify` fails before it sends anything, and a run stops before its first call with `SCHEMA_DRIFT`.

## Ask

The run pauses and the call waits in `byrote approvals`. An approval covers that one call with those exact arguments.

```bash
npx byrote approvals
npx byrote approve apr_1a2b3c
```

## Idempotent writes

If a process dies after sending a write and before saving the answer, byrote asks a person what happened. When your server honours an idempotency key, list the tool and byrote retries by itself:

```json
{ "idempotent": ["payments.create_transfer"] }
```

The key is sent as `_meta["byrote/idempotencyKey"]`. It is the same for every retry of a step, and for a later step that makes the same write again because the first try failed. Only list a tool whose server really uses it. One that keeps a failure under its key answers the second try with that failure.

The same list decides what happens when a script or an agent makes a write again after it failed. A listed tool is called again. For any other, a person is asked first, because a tool can make its write and then fail.

A recording does not decide this either. A write is retried only when the recording and the server you run against both call it idempotent: the server through `idempotentHint`, or you through this list. A recording file that says so by itself changes nothing, and a person is asked.

## Why there is no way around it

The transport takes a permit along with each call. A permit is valid once, for one tool and one set of arguments, and only `authorize()` can create it. `test/policy.test.ts` checks that forged, reused and mismatched permits are refused, and that no other file in the source can reach a tool server.
