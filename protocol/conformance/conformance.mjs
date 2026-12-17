#!/usr/bin/env node
// The byrote v1 conformance suite. Plain Node 22, no dependencies, so any platform can run it.
//
//   node conformance.mjs platform <callback-url> --secrets s1[,s2]
//   node conformance.mjs server <byrote-url> --key <BYROTE_API_KEY> --platform <callback-url> --secrets s1[,s2]
//
// `platform` checks a platform's callback handler: signatures, tools.list, tool.call, events.
// `server` checks a byrote server against that platform: auth, isolation, config, recording.
import { createHmac, randomBytes } from "node:crypto";
import { check } from "./schema.mjs";

const sign = (secret, body, now = Date.now()) => {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
};
const id = (prefix) => `${prefix}_${randomBytes(8).toString("hex")}`;

async function deliver(url, envelope, { secret, signature, delivery } = {}) {
  const body = JSON.stringify(envelope);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json", "byrote-protocol": "1", "byrote-delivery": delivery ?? envelope.id,
      "byrote-signature": signature ?? sign(secret, body),
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: response.status, body: json };
}

/** Runs named checks in order; one failing does not stop the next. */
async function suite(checks) {
  const results = [];
  for (const [name, check] of checks) {
    try {
      await check();
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, reason: error.message });
    }
  }
  return results;
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

/** Holds a body to its schema in protocol/v1/schemas. */
function conforms(name, value) {
  const problems = check(name, value);
  expect(problems.length === 0, `does not match ${name}.json: ${problems.slice(0, 3).join("; ")}`);
}

export async function checkPlatform({ url, secrets, tenant = id("conf") }) {
  let tools = [];
  const [first] = secrets;
  return suite([
    ["tools.list answers a list of namespaced tools", async () => {
      const reply = await deliver(url, { type: "tools.list", id: id("cb"), tenant }, { secret: first });
      expect(reply.status === 200, `status ${reply.status}`);
      expect(Array.isArray(reply.body?.tools) && reply.body.tools.length > 0, "no tools array");
      tools = reply.body.tools;
      conforms("tools-list.reply", reply.body);
      for (const tool of tools) {
        expect(/^[^.]+\.[^.]+/.test(tool.name ?? ""), `"${tool.name}" is not named namespace.tool`);
        expect(tool.input_schema && typeof tool.input_schema === "object", `${tool.name} has no input_schema`);
        expect(tool.effect === undefined || tool.effect === "read" || tool.effect === "write", `${tool.name}: effect must be read or write`);
      }
    }],
    ["every secret in rotation is accepted", async () => {
      for (const secret of secrets) {
        const reply = await deliver(url, { type: "tools.list", id: id("cb"), tenant }, { secret });
        expect(reply.status === 200, `a delivery signed with secret #${secrets.indexOf(secret) + 1} got ${reply.status}`);
      }
    }],
    ["a wrong signature is refused", async () => {
      const reply = await deliver(url, { type: "tools.list", id: id("cb"), tenant }, { secret: "not-the-secret-not-the-secret" });
      expect(reply.status === 401 || reply.status === 403, `got ${reply.status}, want 401`);
    }],
    ["a missing signature is refused", async () => {
      const reply = await deliver(url, { type: "tools.list", id: id("cb"), tenant }, { signature: "" });
      expect(reply.status === 401 || reply.status === 403, `got ${reply.status}, want 401`);
    }],
    ["a timestamp more than five minutes off is refused", async () => {
      const envelope = { type: "tools.list", id: id("cb"), tenant };
      const reply = await deliver(url, envelope, { signature: sign(first, JSON.stringify(envelope), Date.now() - 6 * 60_000) });
      expect(reply.status === 401 || reply.status === 403, `got ${reply.status}, want 401`);
    }],
    ["a body changed after signing is refused", async () => {
      const envelope = { type: "tools.list", id: id("cb"), tenant };
      const signature = sign(first, JSON.stringify({ ...envelope, tenant: "someone-else" }));
      const reply = await deliver(url, envelope, { signature });
      expect(reply.status === 401 || reply.status === 403, `got ${reply.status}, want 401`);
    }],
    ["tool.call on a read tool answers output or error", async () => {
      const read = tools.find((tool) => tool.effect === "read" && !(tool.input_schema.required ?? []).length);
      expect(read, "no read tool without required arguments to call");
      const reply = await deliver(url, {
        type: "tool.call", id: id("tc"), tenant, run_id: id("run"), step: 0, tool: read.name, args: {}, effect: "read", idempotency_key: randomBytes(16).toString("hex"),
      }, { secret: first });
      expect(reply.status === 200, `status ${reply.status}`);
      conforms("tool-call.reply", reply.body);
    }],
    ["an unknown tool answers an error, not a 5xx", async () => {
      const reply = await deliver(url, {
        type: "tool.call", id: id("tc"), tenant, run_id: id("run"), step: 0, tool: "conformance.no_such_tool", args: {}, effect: "write", idempotency_key: randomBytes(16).toString("hex"),
      }, { secret: first });
      expect(reply.status < 500, `status ${reply.status}`);
      expect(reply.status !== 200 || reply.body?.error, "a tool that does not exist cannot succeed");
      if (reply.status === 200) conforms("tool-call.reply", reply.body);
    }],
    ["an event is acknowledged, and its repeat too", async () => {
      const envelope = { type: "event", id: id("evt"), tenant, event: "run.completed", run_id: id("run"), workflow: "conformance", version: 1, actor: null, output: null };
      for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await deliver(url, envelope, { secret: first });
        expect(reply.status >= 200 && reply.status < 300, `attempt ${attempt + 1}: status ${reply.status}`);
      }
    }],
    ["an event type it does not know is acknowledged", async () => {
      const reply = await deliver(url, { type: "event", id: id("evt"), tenant, event: "conformance.future_event" }, { secret: first });
      expect(reply.status >= 200 && reply.status < 300, `status ${reply.status}: new event types are additive within v1`);
    }],
  ]);
}

export async function checkServer({ url, key, platform, secrets }) {
  const call = async (method, path, body, auth = key) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, type: response.headers.get("content-type") ?? "", body: text ? JSON.parse(text) : null };
  };
  const [a, b] = [id("conf"), id("conf")];
  let traceId = null;
  return suite([
    ["health answers without a key", async () => {
      const reply = await call("GET", "/v1/health", undefined, null);
      expect(reply.status === 200 && reply.body.protocol === 1, `status ${reply.status}`);
    }],
    ["no key, or a wrong one, is a 401 problem", async () => {
      for (const auth of [null, "wrong-key-wrong-key"]) {
        const reply = await call("GET", `/v1/tenants/${a}/runs`, undefined, auth);
        expect(reply.status === 401 && reply.type.startsWith("application/problem+json") && reply.body.code === "UNAUTHORIZED", `got ${reply.status} ${reply.body?.code}`);
        conforms("problem", reply.body);
      }
    }],
    ["the callback is set", async () => {
      const reply = await call("PUT", "/v1/callback", { url: platform, secrets });
      expect(reply.status === 200, `status ${reply.status}: ${reply.body?.detail}`);
    }],
    ["a tenant's config is stored and read back", async () => {
      const put = await call("PUT", `/v1/tenants/${a}/config`, { policy: { rules: [{ tool: "*", effect: "allow" }] }, retention_days: 7 });
      expect(put.status === 200, `status ${put.status}: ${put.body?.detail}`);
      const got = await call("GET", `/v1/tenants/${a}/config`);
      expect(got.body.retention_days === 7, "retention_days was not kept");
      conforms("tenant-config", got.body);
    }],
    ["a recording takes calls from the platform's catalog and refuses others", async () => {
      const tools = (await deliver(platform, { type: "tools.list", id: id("cb"), tenant: a }, { secret: secrets[0] })).body.tools;
      const read = tools.find((tool) => tool.effect === "read" && !(tool.input_schema.required ?? []).length);
      const started = await call("POST", `/v1/tenants/${a}/recordings`, { name: "conformance", task: "Read once" });
      expect(started.status === 201, `status ${started.status}`);
      const added = await call("POST", `/v1/tenants/${a}/recordings/${started.body.id}/calls`, { tool: read.name, args: {}, output: { ok: true } });
      expect(added.status === 201, `a call to ${read.name}: ${added.status} ${added.body?.detail}`);
      const stopped = await call("POST", `/v1/tenants/${a}/recordings/${started.body.id}/stop`, { result: "done" });
      expect(stopped.status === 200 && stopped.body.calls === 1, `stop: ${stopped.status} ${stopped.body?.detail}`);
      traceId = stopped.body.trace_id;
      const other = await call("POST", `/v1/tenants/${a}/recordings`, { name: "refused" });
      const refused = await call("POST", `/v1/tenants/${a}/recordings/${other.body.id}/calls`, { tool: "conformance.no_such_tool", args: {}, output: null });
      expect(refused.status === 422 && refused.body.code === "RECORDING_REFUSED", `got ${refused.status} ${refused.body?.code}`);
    }],
    ["another tenant's ids are 404s", async () => {
      expect(traceId, "no trace from the step before");
      expect((await call("GET", `/v1/tenants/${a}/traces/${traceId}`)).status === 200, "the owner cannot read its trace");
      const seen = await call("GET", `/v1/tenants/${b}/traces/${traceId}`);
      expect(seen.status === 404 && seen.body.code === "NOT_FOUND", `got ${seen.status}`);
    }],
    ["an unknown run is a 404 problem", async () => {
      const reply = await call("GET", `/v1/tenants/${a}/runs/run_0000000000000000`);
      expect(reply.status === 404 && reply.type.startsWith("application/problem+json"), `got ${reply.status}`);
      conforms("problem", reply.body);
    }],
    ["lists answer items that match their schemas", async () => {
      for (const [path, name] of [[`/v1/tenants/${a}/runs`, "run"], [`/v1/tenants/${a}/approvals`, "approval"]]) {
        const reply = await call("GET", path);
        expect(reply.status === 200 && Array.isArray(reply.body.items) && "next_cursor" in reply.body, `${path}: ${reply.status}`);
        for (const item of reply.body.items) conforms(name, item);
      }
    }],
    ["a tenant can be erased", async () => {
      const reply = await call("DELETE", `/v1/tenants/${a}`);
      expect(reply.status === 200, `status ${reply.status}`);
      expect((await call("GET", `/v1/tenants/${a}/traces/${traceId}`)).status === 404, "the trace is still there");
    }],
  ]);
}

function report(results) {
  for (const result of results) console.log(`${result.ok ? "pass" : "FAIL"}  ${result.name}${result.ok ? "" : `: ${result.reason}`}`);
  const failed = results.filter((result) => !result.ok).length;
  console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  return failed ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, url, ...rest] = process.argv.slice(2);
  const flag = (name) => { const at = rest.indexOf(`--${name}`); return at >= 0 ? rest[at + 1] : undefined; };
  const secrets = (flag("secrets") ?? process.env.BYROTE_CALLBACK_SECRETS ?? "").split(",").filter(Boolean);
  if (!url || !secrets.length || !["platform", "server"].includes(mode)) {
    console.log("usage: conformance.mjs platform <callback-url> --secrets s1[,s2]\n       conformance.mjs server <byrote-url> --key <key> --platform <callback-url> --secrets s1[,s2]");
    process.exit(2);
  }
  const results = mode === "platform"
    ? await checkPlatform({ url, secrets })
    : [...await checkPlatform({ url: flag("platform"), secrets }), ...await checkServer({ url, key: flag("key") ?? process.env.BYROTE_API_KEY, platform: flag("platform"), secrets })];
  process.exit(report(results));
}
