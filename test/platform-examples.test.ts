import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ByroteClient, ByroteServerError, callbackHandler } from "byrote/platform";
import { afterAll, beforeAll, expect, it } from "vitest";
import { events, makeRecurring, serve, TENANTS } from "../examples/platform-typescript/platform.js";
// @ts-expect-error: plain JavaScript.
import { checkPlatform } from "../protocol/conformance/conformance.mjs";
import { startPlatformServer } from "../src/platform/start.js";

const SECRET = "typescript-example-secret-0123";
const KEY = "typescript-example-api-key-0123";
const bin = join(import.meta.dirname, "../bin/byrote.js");

// Stands in for the platform's model when byrote asks it to compile: what a model returns for this recording.
const SCRIPT = `export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: contact.name, email: contact.email });
  return { rows: contacts.length };
}
`;

let platform: ReturnType<typeof serve>;
let byrote: Awaited<ReturnType<typeof startPlatformServer>>;
let callback: string;

beforeAll(async () => {
  platform = serve(0, [SECRET], "127.0.0.1", async () => ({ content: JSON.stringify({ source: SCRIPT }), model: "stand-in", usage: { input_tokens: 0, output_tokens: 0 } }));
  await new Promise((resolve) => platform.once("listening", resolve));
  callback = `http://127.0.0.1:${(platform.address() as AddressInfo).port}/byrote`;
  byrote = await startPlatformServer({
    env: { BYROTE_API_KEY: KEY, BYROTE_CALLBACK_URL: callback, BYROTE_CALLBACK_SECRETS: SECRET, BYROTE_LLM: "callback" },
    port: 0, root: mkdtempSync(join(tmpdir(), "byrote-ts-example-")),
  });
});

afterAll(async () => {
  await byrote?.close();
  platform?.close();
});

it("the TypeScript example platform passes the conformance suite", async () => {
  const results: { name: string; ok: boolean; reason?: string }[] = await checkPlatform({ url: callback, secrets: [SECRET] });
  expect(results.filter((result) => !result.ok)).toEqual([]);
});

it("the quickstart's makeRecurring records, compiles, approves and schedules, and the server runs it", async () => {
  const client = new ByroteClient(`http://127.0.0.1:${byrote.port}`, KEY);
  const acme = client.tenant("acme");
  await makeRecurring(acme, "* * * * * *");
  let runs: { id: string; trigger: string; status: string; output: unknown }[] = [];
  for (const end = Date.now() + 20_000; Date.now() < end && !runs.length; await new Promise((resolve) => setTimeout(resolve, 200))) {
    runs = (await acme.runs({ workflow: "contacts-to-sheet" })).filter((run: { trigger: string; status: string }) => run.trigger === "cron" && run.status === "completed");
  }
  await acme.clearTrigger("contacts-to-sheet");
  expect(runs[0]?.output).toEqual({ rows: 2 });
  expect(TENANTS.acme!.sheet).toContainEqual({ name: "Grace", email: "grace@acme.example" });
  const elsewhere = await client.tenant("globex").run(runs[0]!.id).catch((error: unknown) => error);
  expect(elsewhere).toBeInstanceOf(ByroteServerError);
  expect((elsewhere as ByroteServerError).status).toBe(404);
  for (const end = Date.now() + 10_000; Date.now() < end && !events.some((event) => event.event === "run.completed"); ) await new Promise((resolve) => setTimeout(resolve, 100));
  expect(events.map((event) => event.event)).toEqual(expect.arrayContaining(["approval.requested", "run.completed"]));
});

it("the handler refuses a bad signature and answers unknown tools as not found", async () => {
  const handle = callbackHandler({ secrets: ["old-secret-0123456789", SECRET], tools: {} });
  const body = JSON.stringify({ type: "tool.call", id: "1", tenant: "acme", tool: "shell.exec", args: {}, effect: "write" });
  expect((await handle(body, { "byrote-signature": "t=1,v1=00" })).status).toBe(401);
  const { sign } = await import("../src/triggers/webhook.js");
  expect(await handle(body, { "Byrote-Signature": sign(SECRET, body) })).toEqual({ status: 200, body: { error: { message: "there is no tool shell.exec", code: "not_found" } } });
});

it("byrote server without a key says how to make one, in one line", () => {
  const result = spawnSync(process.execPath, [bin, "server"], { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("byrote server needs BYROTE_API_KEY. Make one with: export BYROTE_API_KEY=$(openssl rand -hex 32)\n");
});
