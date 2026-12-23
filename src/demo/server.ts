import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Json } from "../types.js";
import { bankDay, payoutsOn, readServerState, ticketsOn, writeServerState, type DemoState } from "./world.js";

// Usage: node server.js <payments|sheets|bank|ledger|helpdesk|chat> <state dir>

interface DemoTool {
  name: string;
  description: string;
  write?: "once" | "idempotent";
  properties: Record<string, unknown>;
  required: string[];
  run(args: any, state: DemoState): unknown;
}

const text = (description: string) => ({ type: "string", description });
const day = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Calendar day, UTC, as YYYY-MM-DD" };

const SERVERS: Record<string, DemoTool[]> = {
  payments: [
    {
      name: "list_payouts",
      description: "List payouts created in a time range, oldest first. Amounts are in cents.",
      properties: {
        created_gte: { type: "integer", description: "Unix seconds, inclusive" },
        created_lt: { type: "integer", description: "Unix seconds, exclusive" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size, default 100" },
        starting_after: text("Cursor: the id of the last payout of the previous page"),
      },
      required: ["created_gte", "created_lt"],
      run({ created_gte, created_lt, limit = 100, starting_after }) {
        const days = new Set<string>();
        for (let t = created_gte; t < created_lt + 86_400 && days.size < 32; t += 86_400) days.add(new Date(t * 1000).toISOString().slice(0, 10));
        const all = [...days].flatMap(payoutsOn).filter((p) => p.created >= created_gte && p.created < created_lt);
        const from = starting_after ? all.findIndex((p) => p.id === starting_after) + 1 : 0;
        return { object: "list", data: all.slice(from, from + limit), has_more: all.length > from + limit };
      },
    },
  ],
  sheets: [
    {
      name: "get_rows",
      description: "Read every row of a tab. The first row is the header.",
      properties: { spreadsheet: text("Spreadsheet name"), tab: text("Tab name") },
      required: ["spreadsheet", "tab"],
      run: ({ spreadsheet, tab }, state) => ({ rows: state.sheets[`${spreadsheet}/${tab}`] ?? [["date", "payout_id", "seller", "amount_eur", "status", "flag"]] }),
    },
    {
      name: "append_rows",
      description: "Append rows to the end of a tab.",
      write: "once",
      properties: { spreadsheet: text("Spreadsheet name"), tab: text("Tab name"), rows: { type: "array", items: { type: "array", items: { type: ["string", "number"] } } } },
      required: ["spreadsheet", "tab", "rows"],
      run({ spreadsheet, tab, rows }, state) {
        const sheet = (state.sheets[`${spreadsheet}/${tab}`] ??= [["date", "payout_id", "seller", "amount_eur", "status", "flag"]]);
        sheet.push(...rows);
        return { appended: rows.length };
      },
    },
  ],
  bank: [
    {
      name: "list_transactions",
      description: "Bank transactions booked on one day. Amounts are in cents; money in is positive.",
      properties: { date: day },
      required: ["date"],
      run: ({ date }) => ({ transactions: bankDay(date).transactions }),
    },
  ],
  ledger: [
    {
      name: "list_open_invoices",
      description: "Invoices that were still open on a given day. amount_due is in cents.",
      properties: { as_of: day },
      required: ["as_of"],
      run: ({ as_of }) => ({ invoices: bankDay(as_of).invoices }),
    },
    {
      name: "mark_paid",
      description: "Mark an invoice as paid by a bank transaction. amount is in cents.",
      write: "idempotent",
      properties: { invoice_id: text("Invoice id"), transaction_id: text("Bank transaction id"), amount: { type: "integer" } },
      required: ["invoice_id", "transaction_id", "amount"],
      run(args, state) {
        if (!state.paid.some((p) => p.invoice_id === args.invoice_id)) state.paid.push(args);
        return { status: "paid", invoice_id: args.invoice_id };
      },
    },
  ],
  helpdesk: [
    {
      name: "list_tickets",
      description: "Tickets received on one day that nobody has triaged yet.",
      properties: { date: day },
      required: ["date"],
      run: ({ date }) => ({ tickets: ticketsOn(date).tickets }),
    },
    {
      name: "set_category",
      description: "Set the category of a ticket.",
      write: "idempotent",
      properties: { ticket_id: text("Ticket id"), category: { type: "string", enum: ["billing", "bug", "feature_request", "account"] } },
      required: ["ticket_id", "category"],
      run({ ticket_id, category }, state) {
        state.tickets[ticket_id] = { category };
        return { ticket_id, category };
      },
    },
  ],
  chat: [
    {
      name: "post_message",
      description: "Post a message to a channel.",
      write: "once",
      properties: { channel: text("Channel, e.g. #finance"), text: text("Message text") },
      required: ["channel", "text"],
      run(args, state) {
        state.messages.push(args);
        return { ok: true, position: state.messages.length };
      },
    },
  ],
};

const [, , name = "", dir = "."] = process.argv;
const tools = SERVERS[name];
if (!tools) {
  process.stderr.write(`usage: server.js <${Object.keys(SERVERS).join("|")}> <state dir>\n`);
  process.exit(2);
}

serveStdio(() => {
  const server = new Server({ name: `byrote-demo-${name}`, version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: "object" as const, properties: tool.properties as Record<string, Json>, required: tool.required, additionalProperties: false },
      annotations: { readOnlyHint: !tool.write, idempotentHint: tool.write === "idempotent" },
    })),
  }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    const tool = tools.find((t) => t.name === params.name);
    if (!tool) return { isError: true, content: [{ type: "text", text: `unknown tool ${params.name}` }] };
    const state = readServerState(dir, name);
    const result = tool.run(params.arguments ?? {}, state);
    if (tool.write) {
      state.log.push({ tool: `${name}.${tool.name}`, args: params.arguments, key: (params._meta?.["byrote/idempotencyKey"] as string) ?? null });
      writeServerState(dir, name, state);
    }
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  });
  return server;
});
