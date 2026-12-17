/**
 * A small agent platform with three tenants, each with its own CRM and sheet stand-ins. It answers
 * byrote's callbacks with byrote/platform, and makes one of its agent's tasks recurring.
 *
 *   BYROTE_CALLBACK_SECRETS=... node examples/platform-typescript/platform.ts --port 8790
 */
import { createServer, type Server } from "node:http";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { type CallContext, type CallbackOptions, type TenantClient, callbackHandler } from "byrote/platform";

// What each tenant has, as its own systems would hold it. A real platform reads these through each
// tenant's own connection; byrote never sees the credentials.
type Contact = { name: string; email: string };
export const TENANTS: Record<string, { contacts: Contact[]; sheet: Contact[] }> = {
  acme: { contacts: [{ name: "Ada", email: "ada@acme.example" }, { name: "Grace", email: "grace@acme.example" }], sheet: [] },
  globex: { contacts: [{ name: "Hank", email: "hank@globex.example" }], sheet: [] },
  initech: { contacts: [], sheet: [] },
};
const applied = new Map<string, { row: number }>();
const account = (ctx: CallContext) => (TENANTS[ctx.tenant] ??= { contacts: [{ name: "Sample", email: "sample@example.com" }], sheet: [] });
export const crm = { contacts: (ctx: CallContext) => ({ contacts: account(ctx).contacts }) };
export const sheet = {
  append(row: Contact, ctx: CallContext) {
    const done = ctx.idempotencyKey ? applied.get(ctx.idempotencyKey) : undefined;
    if (done) return done;
    const out = { row: account(ctx).sheet.push(row) };
    if (ctx.idempotencyKey) applied.set(ctx.idempotencyKey, out);
    return out;
  },
};
export const events: Record<string, unknown>[] = [];

/** `model` answers llm.complete with your own model, for compile and repair. */
export function serve(port: number, secrets: string[], host = "127.0.0.1", model?: CallbackOptions["onLlm"]): Server {
  // #region callback
  const handle = callbackHandler({
    secrets,
    tools: {
      "crm.contacts": { effect: "read", description: "Every contact in the tenant's CRM", run: (_, ctx) => crm.contacts(ctx) },
      "sheet.append": { idempotent: true, description: "Add a row to the tenant's sheet", run: (row, ctx) => sheet.append(row, ctx) },
    },
    onEvent: (event) => void events.push(event),
    ...(model ? { onLlm: model } : {}),
  });
  const server = createServer(async (req, res) => {
    const { status, body } = await handle(await buffer(req), req.headers);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  // #endregion callback
  return server.listen(port, host);
}

// #region recurring
export async function makeRecurring(acme: TenantClient, schedule = "0 8 * * *") {
  // Your agent does the task once, as it does today. byrote records each tool call and its real output.
  const ctx = { tenant: acme.id, actor: null, delivery: "", runId: null, step: null, idempotencyKey: null };
  const { traceId } = await acme.record("contacts-to-sheet", { task: "Copy every contact to the sheet" }, async (call) => {
    const { contacts } = await call("crm.contacts", {}, () => crm.contacts(ctx));
    for (const { name, email } of contacts) await call("sheet.append", { name, email }, (row) => sheet.append(row as Contact, ctx));
  });
  const job = await acme.waitJob(await acme.compile("contacts-to-sheet", traceId));
  await acme.decide(job.result.approval_id, { approved: true, by: "ada@acme.example" }); // after a person reads the script
  await acme.setConfig({ policy: { rules: [{ tool: "sheet.append", effect: "allow" }] } }); // writes that may run unattended
  return acme.schedule("contacts-to-sheet", schedule);
}
// #endregion recurring

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1] || 8790);
  const host = process.argv.includes("--host") ? process.argv[process.argv.indexOf("--host") + 1]! : "127.0.0.1";
  serve(port, (process.env.BYROTE_CALLBACK_SECRETS ?? "").split(",").filter(Boolean), host);
  process.stdout.write(`platform callback on http://${host}:${port}/byrote\n`);
}
