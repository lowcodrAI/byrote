// A stand-in for the demo payments server whose output has drifted: list_payouts answers with `amount`
// renamed to `amount_cents`. Its input schema is the real one, so a run gets past its first call and stops
// on the output, with OUTPUT_DRIFT, as it would when a provider renames a field.
// Given a number n, the day n days ago answers as before and every other day has drifted, so a script that
// writes one day at a time, oldest first, has written that day before it stops.
// Usage: node bench/drift-server.mjs <state dir> [n]
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { payoutsOn } from "../dist/demo/world.js";

const spared = process.argv[3] ? (Math.floor(Date.now() / 86_400_000) - Number(process.argv[3])) * 86_400 : null;

const LIST = {
  name: "list_payouts",
  description: "List payouts created in a time range, oldest first. Amounts are in cents.",
  inputSchema: {
    type: "object",
    properties: {
      created_gte: { type: "integer", description: "Unix seconds, inclusive" },
      created_lt: { type: "integer", description: "Unix seconds, exclusive" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size, default 100" },
      starting_after: { type: "string", description: "Cursor: the id of the last payout of the previous page" },
    },
    required: ["created_gte", "created_lt"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, idempotentHint: false },
};

function list({ created_gte, created_lt, limit = 100, starting_after }) {
  const days = new Set();
  for (let t = created_gte; t < created_lt + 86_400 && days.size < 32; t += 86_400) days.add(new Date(t * 1000).toISOString().slice(0, 10));
  const all = [...days].flatMap(payoutsOn).filter((p) => p.created >= created_gte && p.created < created_lt);
  const from = starting_after ? all.findIndex((p) => p.id === starting_after) + 1 : 0;
  const page = all.slice(from, from + limit);
  const data = created_gte === spared ? page : page.map(({ amount, ...rest }) => ({ ...rest, amount_cents: amount }));
  return { object: "list", data, has_more: all.length > from + limit };
}

const server = new Server({ name: "byrote-demo-payments", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [LIST] }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => params.name === LIST.name
  ? { content: [{ type: "text", text: JSON.stringify(list(params.arguments ?? {})) }] }
  : { isError: true, content: [{ type: "text", text: `unknown tool ${params.name}` }] });
await server.connect(new StdioServerTransport());
