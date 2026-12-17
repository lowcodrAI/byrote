# The callback

One URL, one envelope `{ "type", "id", "tenant", … }`, signed:

- `Byrote-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`. More than five minutes off is refused. Several secrets may be valid at once, for rotation.
- `Byrote-Delivery: <id>`, the same on every retry: drop duplicates on it.

Types: `tools.list`, `tool.call`, `llm.complete` (optional, when the platform's model does byrote's thinking) and `event`.

```ts
import { callbackHandler } from "byrote/platform";

const handle = callbackHandler({
  secrets,
  tools: {
    "crm.contacts": { effect: "read", description: "Every contact in the tenant's CRM", run: (_, ctx) => crm.contacts(ctx) },
    "sheet.append": { idempotent: true, description: "Add a row to the tenant's sheet", run: (row, ctx) => sheet.append(row, ctx) },
  },
  onEvent: (event) => events.push(event),
});
// In any HTTP framework: const { status, body } = await handle(rawBody, headers);
```

## `tool.call` replies

- `200 { "output": … }`: done.
- `200 { "error": { "message", "code"?, "retry_after_s"? } }`: the call had no effect. `auth` fails the run with `TOOL_AUTH` and names the actor; `rate_limited` makes byrote wait and call again.
- Anything else (timeout, 5xx, broken connection): unknown. A write not marked idempotent waits for a person. The idempotency key is the same for one tenant, run and step on every attempt: a tool marked idempotent must use it.

`ctx` carries `tenant`, `actor` (the user the run acts for), `delivery`, `runId`, `step` and `idempotencyKey`. The Python SDK (`pip install ./sdk/python`, standard library only) has the same handler; its README shows FastAPI and Flask.

Protocol: https://github.com/lowcodrAI/byrote/blob/main/protocol/v1/README.md
