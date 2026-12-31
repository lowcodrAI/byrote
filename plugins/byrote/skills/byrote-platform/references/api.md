# Control API, relative to /v1/tenants/{tenant}

| | |
| --- | --- |
| `GET` `PUT` `/config` | Policy, limits, tool sources, `on_failure`, retention. Secrets are never returned |
| `POST /recordings`, `POST /recordings/{id}/calls`, `POST /recordings/{id}/stop` | Record the platform's agent; stopping returns a trace |
| `POST /code-first`, `GET /code-first/{id}`, `POST /code-first/{id}/send`, `/refuse` | The tenant's model writes and runs the module, writes held; sending the draft sends them once and compiles |
| `POST /workflows/{name}/compile` | A job: a version from `trace_id` or `trace_ids`, verified against each recording. 413 `TOO_LARGE` when it would read too many or too much: send `only`, or drop some |
| `GET /workflows/{name}/recordings` | The recordings the workflow compiles from |
| `POST /workflows/{name}/versions/{v}/verify` | A job: verification, no model |
| `GET /jobs/{id}` | `status` is `running` until the job has ended; `waiting: true` while it has not begun |
| `GET /approvals?status=`, `POST /approvals/{id}/decide` | Each approval carries the verification report and the diff |
| `POST /workflows/{name}/runs` | `{ input, dedupe_key?, actor? }` |
| `GET` `PUT` `DELETE` `/workflows/{name}/trigger` | Manual, cron, poll or webhook |
| `GET /investigations`, `POST /investigations/{id}/repair` | Repair is a job; its proposal goes through approvals. 413 `TOO_LARGE` when the workflow holds too many recordings: drop some |
| `GET /runs/{id}/timeline`, `GET /workflows/{name}/receipt` | |

With the TypeScript SDK:

```ts
const { traceId } = await acme.record("contacts-to-sheet", { task: "Copy every contact to the sheet" }, async (call) => {
  const { contacts } = await call("crm.contacts", {}, () => crm.contacts(ctx));
  for (const { name, email } of contacts) await call("sheet.append", { name, email }, (row) => sheet.append(row, ctx));
});
const job = await acme.waitJob(await acme.compile("contacts-to-sheet", traceId));
await acme.decide(job.result.approval_id, { approved: true, by: "ada@acme.example" }); // after a person reads the script
await acme.setConfig({ policy: { rules: [{ tool: "sheet.append", effect: "allow" }] } });
await acme.schedule("contacts-to-sheet", "0 8 * * *");
```

Full spec: https://github.com/lowcodrAI/byrote/blob/main/protocol/v1/openapi.yaml
