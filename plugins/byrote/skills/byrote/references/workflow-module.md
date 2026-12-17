# A workflow module

```ts
export const inputSchema = {
  type: "object",
  properties: { tab: { type: "string", default: "Payouts", description: "Tab that receives the rows" } },
  additionalProperties: false,
} as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools, llm, approval, agent, log }: WorkflowContext) {
  const { rows } = await tools.sheets.get_rows({ spreadsheet: "Finance", tab: input.tab });
  // ...
}
```

- One file, no imports. `InputOf`, `WorkflowContext` and every tool's types are declared by byrote, and the module is type checked.
- `tools.server.tool(args)`: a durable call. A finished write is never repeated, even after a crash.
- `llm({ name, task, input, schema })`: one judgment with a typed answer. The only place a model runs.
- `approval({ title, details })`: pauses the run until a person decides.
- `agent({ name, task, context, schema })`: hands one step to an agent limited to this workflow's tools.
- `new Date()` is the run's start, fixed for every replay. No `fetch`, timers, `Intl` or `process`.
- Parameters a user would change go in `inputSchema`, each with a default.

Full reference: https://github.com/lowcodrAI/byrote/blob/main/docs/workflows.md
