# Workflows

A workflow is one module. byrote generates it, you can read it in a minute, and you can write one by hand with the same rules.

```ts
export const inputSchema = {
  type: "object",
  properties: { channel: { type: "string", default: "#support" } },
  additionalProperties: false,
} as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools, llm, approval, agent }: WorkflowContext) {
  const { tickets } = await tools.helpdesk.list_tickets({ date: "2026-12-15" });
  // ...
}
```

`InputOf`, `WorkflowContext` and the types of every tool are declared for you. The module is type checked before it is accepted.

## Several recordings

One recording shows one path through a task. A day with no items, or with a refund, may take another. Record the task again on such a day, and compile from both:

```bash
npx byrote record payouts-to-sheet "Copy yesterday's payouts to the sheet, flag anomalies"
npx byrote compile payouts-to-sheet
```

`compile` takes the workflow's recordings and the new one, and asks for one module that reproduces every one. Verification replays each, and counts the paths they cover. A recording joins the workflow only when its version passes, so a bad recording never weighs on the next compile. Name several at once with `byrote compile <recording> <recording>`; leave the earlier ones out with `--only`. `byrote recordings <workflow>` lists them, and `--drop` takes one out of later compiles.

A path is the order of tools a replay called, with repeats of one tool in a row counted once: a day with 3 payouts and a day with 40 share a path. Recordings of one task share their parameters; each replays with the defaults, on its own clock.

## `tools.server.tool(args)`

A durable call to an MCP tool. Once it has finished it is never made again, even after a crash. Writes go through the [policy](./policy), and an `ask` pauses the run until someone decides.

A call that fails throws, and a script may catch it. Do not write a loop that tries a write again: a tool can make its write and then fail, so the second try [waits for a person](./architecture#durability), unless the tool may be called again.

## `llm({ name, task, input, schema })`

One judgment by a model, with an answer that has to match the JSON Schema. This is the only place a model runs. Calls started together run together.

```ts
const { category } = await llm({
  name: "classify_ticket",
  task: "Classify this support ticket.",
  input: { subject, body },
  schema: { type: "object", properties: { category: { type: "string", enum: ["billing", "bug"] } }, required: ["category"], additionalProperties: false } as const,
});
```

## `approval({ title, details })`

Pauses the run until a person answers. It can wait for days: nothing is kept in memory. Returns `{ approved, by, note }`.

## `agent({ name, task, context, schema })`

Hands one step back to a full agent, limited to the tools this version was granted. Use it for the case the script cannot cover. Each tool call the agent makes is journaled on its own, like a script's, so an agent restarted after a crash or a lost connection is answered from the journal for the writes it already made, and does not make them again.

## What a script cannot do

No imports, network, file system, environment, timers or `Intl`. `new Date()` returns the time the run started, so a replay sees the same clock. Throw an `Error` for anything unexpected: a stopped run becomes an [investigation](./repair), a wrong write does not.

## Triggers

Choose one when you compile.

| Trigger | How |
| --- | --- |
| manual | the default: `byrote run` |
| cron | `--cron "0 7 * * *"`. UTC, or set `timezone` in a trigger file |
| webhook | `--webhook /orders`, with the secret in `BYROTE_WEBHOOK_SECRET`. See [below](#signed-webhooks) |
| poll | `--trigger trigger.json` |

```json
{ "type": "poll", "tool": "helpdesk.list_tickets", "args": { "status": "new" }, "everySeconds": 60, "itemsPath": "tickets", "idPath": "id" }
```

A poll tool has to be read-only. Each new id starts one run, with the item as `input.item`. What is listed when the trigger is set counts as new, so ten open tickets start ten runs. Set `"skipExisting": true` to start with the next one: the first list starts nothing. An item that comes in later while no worker is running still starts its run when one is back. `everySeconds` is a whole number from 1 to 2,147,483, about 24 days, which is the longest a timer holds.

### A cron time that was missed

A time that passes while no worker is running is not lost. The next worker to start runs the workflow once, for the last time that passed, however many did. The run gets that time as its `new Date()`, so a report for Monday is still Monday's. Two workers starting together start one run.

Nothing is owed by a schedule that is new, or was changed or set to manual in between. For a workflow that has no use late, set `"catchUp": false`:

```json
{ "type": "cron", "schedule": "0 7 * * *", "timezone": "Europe/Paris", "catchUp": false }
```

### Signed webhooks

The body is the workflow's input. Sign it with the secret. `BYROTE_WEBHOOK_SECRET` holds it, unless a trigger file names another variable in `secretEnv`:

```
X-Byrote-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">
```

`sign(secret, body)` from the package does this. The same delivery sent twice starts one run.
