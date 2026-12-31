import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DEEPEST, newId, sha256, toJson } from "../canonical.js";
import { ByroteError, type ErrorCode } from "../errors.js";
import { ZERO_USAGE } from "../llm/provider.js";
import { cleanRecording, reasonWithout } from "../record/clean.js";
import { heldWrites, sendReport, type CodeFirstDraft, type SendEntry } from "../record/code-first.js";
import { deeperThan } from "../record/file.js";
import { receipt, timeline } from "../report/report.js";
import { unifiedDiff } from "../repair/repair.js";
import { validate } from "../schema.js";
import type { DraftRow, RecordingBody, Store } from "../store.js";
import type { Approval, Investigation, Json, Run, Step, Trace, Trigger, VerificationReport, WorkflowVersion } from "../types.js";
import { assertTrigger } from "../triggers/check.js";
import { checkSignature, hookPayload } from "../triggers/webhook.js";
import { VERSION } from "../version.js";
import { TENANT_ID, type JobOptions, type JobWork, type Platform, type TenantSettings } from "./platform.js";
import { Seal, Unopened } from "./seal.js";

export interface ServerOptions {
  apiKey: string;
  /** When set, only this key may decide an approval, and the API key may not. */
  approverKey?: string;
  maxBodyBytes?: number;
  maxOutputBytes?: number;
  /** How long a draft's send may go without a sign of life before it is taken as dead and failed. Default 60 s. */
  sendLeaseMs?: number;
}

interface Request {
  method: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: Json;
  approver: boolean;
}

type Handler = (platform: Platform, request: Request) => Promise<{ status?: number; body: Json }>;
type Route = [method: string, pattern: RegExp, handler: Handler, approver: boolean];
const APPROVER = true;

const STATUS: Partial<Record<ErrorCode, number>> = {
  NOT_FOUND: 404, UNAUTHORIZED: 401, FORBIDDEN: 403, TOO_LARGE: 413, STATE: 409, TOO_MANY_JOBS: 429,
  CONFIG: 422, INPUT_INVALID: 422, RECORDING_REFUSED: 422, TOOL_INPUT_INVALID: 422,
};

const MiB = 1024 * 1024;

/** `byrote server`: the platform protocol over HTTP. Every route under a tenant sees that tenant's store and nothing else. */
export function createPlatformServer(platform: Platform, options: ServerOptions): Server {
  // The first check of a process prepares the validator itself: about 20 ms, on the thread every tenant shares.
  // The server spends them here, before it listens, and not in the middle of a tenant's request.
  validate({}, null);
  const seal = new Seal(options.apiKey);
  const routes: Route[] = [];
  /** `approver`: the approver key may call this route. It may call no other. */
  const route = (method: string, path: string, handler: Handler, approver = false) => {
    const pattern = new RegExp(`^${path.replace(/\{(\w+)\}/g, (_, name: string) => `(?<${name}>[^/]+)`)}$`);
    routes.push([method, pattern, handler, approver]);
  };
  const t = (path: string) => `/v1/tenants/{tenant}${path}`;
  const project = (platform: Platform, request: Request) => platform.tenant(request.params.tenant!);
  const outputLimit = options.maxOutputBytes ?? MiB;
  const sendLeaseMs = options.sendLeaseMs ?? 60_000;
  type Opening = (draft: RecordingBody, calls?: boolean) => Trace;
  /** Changes an open recording. `open` unseals it: one sealed with another key can never be read again, so it is refused. */
  const changeRecording = async (store: Store, { params }: Request, change: (draft: RecordingBody, open: Opening) => { status: "open" | "stopped" | "refused"; draft: RecordingBody }) => {
    const open: Opening = (draft, calls) => ("sealed" in draft ? seal.open(params.tenant!, draft, calls) : draft);
    let lost = false;
    const updated = await store.updateRecording(params.id!, (draft) => {
      try {
        return change(draft, open);
      } catch (error) {
        if (!(error instanceof Unopened)) throw error;
        lost = true;
        return { status: "refused", draft: { ...blank(draft), finalText: KEY_CHANGED } };
      }
    });
    if (!updated) throw new ByroteError("NOT_FOUND", `there is no recording ${params.id}`);
    if (lost) throw new ByroteError("RECORDING_REFUSED", `recording ${params.id} was refused: ${KEY_CHANGED}`);
    return updated;
  };

  route("GET", "/v1/health", async () => ({ body: { ok: true, version: VERSION, protocol: 1 } }));
  route("PUT", "/v1/callback", async (platform, { body }) => {
    const { url, secrets } = (body ?? {}) as { url?: string; secrets?: string[] };
    if (typeof url !== "string" || !Array.isArray(secrets)) throw new ByroteError("CONFIG", "send { url, secrets: [ ... ] }");
    await platform.setCallback({ url, secrets: secrets.map(String) });
    return { body: { url } };
  });

  route("GET", t("/config"), async (platform, { params }) => ({ body: (await platform.settings(params.tenant!)) as Json }));
  route("PUT", t("/config"), async (platform, { params, body }) => {
    await platform.putSettings(params.tenant!, (body ?? {}) as TenantSettings);
    return { body: (await platform.settings(params.tenant!)) as Json };
  });
  route("DELETE", t(""), async (platform, { params }) => ({ body: { erased: await platform.erase(params.tenant!) } }));

  // ── recording the platform's own agent ──
  route("POST", t("/recordings"), async (platform, request) => {
    const { name, task, actor } = (request.body ?? {}) as { name?: string; task?: string; actor?: string };
    if (!name || !/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new ByroteError("INPUT_INVALID", "name: lowercase letters, digits and dashes, starting with a letter");
    const draft: Trace = { ...blank({ id: newId("trc"), name, startedAt: Date.now() }), task: task ?? name, ...(actor ? { source: `platform:${actor}` } : {}) };
    await (await project(platform, request)).store.openRecording(seal.begin(request.params.tenant!, draft));
    return { status: 201, body: { id: draft.id, name } };
  });
  route("POST", t("/recordings/{id}/calls"), async (platform, request) => {
    const byrote = await project(platform, request);
    const call = (request.body ?? {}) as { tool?: string; args?: Json; output?: Json; error?: string; duration_ms?: number };
    const tool = (await byrote.tools()).tools().find((def) => def.name === call.tool);
    let refusal: string | null = null;
    if (!tool) refusal = `${call.tool} is not in this tenant's tool catalog`;
    // As deep as it would be in the recording's file, which byrote import has to read.
    else if (deeperThan({ calls: [{ args: call.args, output: call.output }] }, DEEPEST)) refusal = `a call of ${tool.name} nests its values more than ${DEEPEST} deep`;
    else {
      const invalid = validate(tool.inputSchema, toJson(call.args ?? {}));
      if (invalid) refusal = `the args of ${tool.name} do not match its schema: ${invalid}`;
      else if (Buffer.byteLength(JSON.stringify(call.output ?? null)) > outputLimit) refusal = `the output of ${tool.name} is larger than ${outputLimit} bytes`;
    }
    let seq = 0;
    const updated = await changeRecording(byrote.store, request, (draft, open) => {
      if (refusal) {
        // The call that is refused is not in the recording, and the reason may quote it.
        return { status: "refused", draft: cleanRecording({ ...open(draft), finalText: refusal }, call.args, call.output) };
      }
      const sealed = "sealed" in draft ? draft : seal.begin(request.params.tenant!, draft);
      open(sealed, false);
      seq = sealed.sealed.length - 1;
      seal.add(request.params.tenant!, sealed, {
        seq, tool: tool!.name, effect: tool!.effect, args: toJson(call.args ?? {}),
        ...(call.error !== undefined ? { error: String(call.error) } : { output: toJson(call.output ?? null) }),
        startedAt: Date.now() - draft.startedAt, durationMs: Number(call.duration_ms ?? 0),
      });
      return { status: "open", draft: sealed };
    });
    if (refusal || updated.status === "refused") throw new ByroteError("RECORDING_REFUSED", refusal ?? `recording ${request.params.id} was refused: ${(updated.draft as Trace).finalText}`);
    if (updated.status !== "open") throw new ByroteError("STATE", `recording ${request.params.id} is ${updated.status}`);
    return { status: 201, body: { seq } };
  });
  route("POST", t("/recordings/{id}/stop"), async (platform, request) => {
    const byrote = await project(platform, request);
    const catalog = (await byrote.tools()).tools();
    const { result } = (request.body ?? {}) as { result?: string };
    let trace: Trace | null = null;
    const updated = await changeRecording(byrote.store, request, (draft, open) => {
      const whole = open(draft);
      const used = new Set(whole.calls.map((call) => call.tool));
      trace = cleanRecording({ ...whole, durationMs: Date.now() - draft.startedAt, finalText: result ?? "", tools: catalog.filter((tool) => used.has(tool.name)) });
      return { status: "stopped", draft: trace };
    });
    if (!trace) throw new ByroteError("STATE", `recording ${request.params.id} is ${updated.status}`);
    const finished = trace as Trace;
    if (!finished.calls.some((call) => call.error === undefined)) throw new ByroteError("RECORDING_REFUSED", "the recording has no successful tool call, so there is nothing to compile");
    await byrote.store.saveTrace(finished);
    return { body: { trace_id: finished.id, calls: finished.calls.length } };
  });
  route("GET", t("/traces/{id}"), async (platform, request) => ({ body: (await (await project(platform, request)).trace(request.params.id!)) as unknown as Json }));

  // ── code-first: the tenant's model writes the module, and its writes wait for a person ──
  route("POST", t("/code-first"), async (platform, request) => {
    const { name, task, max_tries: maxTries } = (request.body ?? {}) as { name?: string; task?: string; max_tries?: number };
    if (!name || !/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new ByroteError("INPUT_INVALID", "name: lowercase letters, digits and dashes, starting with a letter");
    if (typeof task !== "string" || !task.trim()) throw new ByroteError("INPUT_INVALID", "send { name, task }: task says what the workflow does");
    if (maxTries !== undefined && (!Number.isInteger(maxTries) || maxTries < 1 || maxTries > 12)) throw new ByroteError("INPUT_INVALID", "max_tries: an integer from 1 to 12");
    return job(platform, request, "code-first", { name }, async (byrote) => {
      // Nobody is there to answer while the module runs, so a read the policy asks about is refused, and the model is told why.
      const draft = await byrote.draftCode({ name, task, ...(maxTries ? { maxTries } : {}), confirm: async () => false });
      const id = newId("cfd");
      await byrote.store.holdDraft(id, draft);
      return draftOut(id, "held", { draft, outcome: null, journal: [] });
    });
  });
  route("GET", t("/code-first/{id}"), async (platform, request) => {
    const store = (await project(platform, request)).store;
    await expireSends(store);
    const found = await store.getDraft(request.params.id!);
    if (!found) throw new ByroteError("NOT_FOUND", `there is no code-first draft ${request.params.id}`);
    return { body: draftOut(request.params.id!, found.status, found) };
  }, APPROVER);
  route("POST", t("/code-first/{id}/send"), async (platform, request) => {
    if (options.approverKey && !request.approver) throw new ByroteError("FORBIDDEN", "sending a draft's writes needs the approver key");
    const { by, trigger } = (request.body ?? {}) as { by?: string; trigger?: Trigger };
    // The approver key decides; it does not configure. A trigger says when the version runs from now on, and that is the API key's to set.
    if (request.approver && trigger != null) throw new ByroteError("FORBIDDEN", "the approver key cannot set a trigger: send without one, and set it with the API key through PUT /workflows/{name}/trigger");
    // Checked before the draft is claimed: found later, the writes would have gone out for a version that cannot be compiled.
    if (trigger != null) assertTrigger(trigger);
    if (!by) throw new ByroteError("INPUT_INVALID", "send { by: <who confirmed the writes> }");
    const { store } = await project(platform, request);
    const id = request.params.id!;
    await expireSends(store);
    const found = await store.getDraft(id);
    if (!found) throw new ByroteError("NOT_FOUND", `there is no code-first draft ${id}`);
    // Claimed before any write leaves, under a lock: a second send of the same draft gets a 409, never a second write.
    // The claim is a lease, renewed while this process sends: a draft whose sender died is failed when next looked at.
    const holder = newId("snd");
    const lease = (waiting = false) => ({ holder, until: Date.now() + sendLeaseMs, ...(waiting ? { waiting } : {}) });
    if (!(await store.changeDraft(id, "held", (row) => ({ status: "sending", row: { ...row, outcome: { by }, journal: [], lease: lease(true) } })))) {
      throw new ByroteError("STATE", `draft ${id} is ${(await store.getDraft(id))?.status ?? found.status}, not held`);
    }
    const journal = (change: (entries: SendEntry[]) => SendEntry[]) => store.changeDraft(id, "sending", (row) => ({ status: "sending", row: { ...row, journal: change(row.journal), lease: lease(row.lease?.waiting) } }), holder);
    // From the claim on, not from the first write: a send that waits for its slot has a live sender too.
    const renew = setInterval(() => void journal((entries) => entries).catch(() => undefined), Math.max(250, Math.floor(sendLeaseMs / 3)));
    renew.unref();
    // A send that never began has written nothing, so the draft is held again and can be sent later.
    const heldAgain = (row: DraftRow) => ({ status: "held", row: { ...row, outcome: null, lease: null } });
    const never = async () => {
      clearInterval(renew);
      await store.changeDraft(id, "sending", heldAgain, holder);
    };
    return job(platform, request, "code-first-send", { draft_id: id }, async (byrote, jobSlot) => {
      try {
        // The one step between waiting and sending. It and a refusal take the same lock, so one of them comes first and the other finds out.
        if (!(await store.changeDraft(id, "sending", (row) => ({ status: "sending", row: { ...row, lease: lease() } }), holder))) {
          throw new ByroteError("STATE", `draft ${id} was refused, or taken back from a sender that gave no sign of life, while its send waited. Nothing was sent`);
        }
        const { trace, compiled } = await byrote.sendCode(found.draft, {
          ...(trigger ? { trigger } : {}),
          journal: {
            async intent(n, write) {
              if (!(await journal((entries) => [...entries, { n, tool: write.tool, args: write.args, status: "intent" }]))) {
                throw new ByroteError("STATE", `draft ${id} was given up as failed while it was sending, so nothing more is sent`);
              }
            },
            async result(n, result) {
              await journal((entries) => entries.map((entry) => (entry.n === n ? { ...entry, ...result } : entry)));
            },
          },
          onSent: async (sent) => {
            clearInterval(renew);
            await store.changeDraft(id, "sending", (row) => ({ status: "sent", row: { ...row, outcome: { by, trace_id: sent.id }, lease: null } }), holder);
          },
          // The writes are out. What is left runs modules, and a model if they fail, so it waits its turn like any other job.
          beforeCompile: async (sent) => {
            await jobSlot().catch(() => {
              throw new ByroteError("STATE", `the writes went out, and recording ${sent.id} has them, but the server stopped before it was compiled: compile it from that recording`);
            });
          },
        });
        const approvalId = compiled.report.status === "passed" ? await byrote.requestActivation(compiled.version, compiled.report) : null;
        return {
          draft_id: id, trace_id: trace.id, version: compiled.version.version, verification: compiled.report.status, approval_id: approvalId,
          cost_usd: compiled.costUsd, tries: compiled.tries, coverage: coverageOut(compiled.report),
        };
      } catch (error) {
        // Only a failure while sending leaves the draft failed, with what went out. It is never sent again.
        await store.changeDraft(id, "sending", (row) => (row.lease?.waiting ? heldAgain(row) : { status: "failed", row: { ...row, outcome: failedOutcome(row, by, (error as Error).message), lease: null } }), holder);
        throw withoutSecrets(error as Error, found.draft);
      } finally {
        clearInterval(renew);
      }
    }, { send: true, never });
  }, APPROVER);
  route("POST", t("/code-first/{id}/refuse"), async (platform, request) => {
    const { by } = (request.body ?? {}) as { by?: string };
    const byrote = await project(platform, request);
    const id = request.params.id!;
    const found = await byrote.store.getDraft(id);
    if (!found) throw new ByroteError("NOT_FOUND", `there is no code-first draft ${id}`);
    // A confirmed send that waits for its slot has written nothing yet, so it can still be taken back.
    if (!(await byrote.store.changeDraft(id, ["held", "sending"], (row, status) => (status === "held" || row.lease?.waiting ? { status: "refused", row: { ...row, outcome: { by: by ?? null }, lease: null } } : null)))) {
      throw new ByroteError("STATE", `draft ${id} is ${(await byrote.store.getDraft(id))?.status ?? found.status}, not held`);
    }
    return { body: draftOut(id, "refused", (await byrote.store.getDraft(id))!) };
  }, APPROVER);

  // ── compile and verify, as jobs ──
  route("POST", t("/workflows/{name}/compile"), async (platform, request) => {
    const asked = await project(platform, request);
    const { trace_id: traceId, trace_ids: traceIds, only, trigger } = (request.body ?? {}) as { trace_id?: string; trace_ids?: string[]; only?: boolean; trigger?: Trigger };
    const refs = [...new Set([...(traceId ? [traceId] : []), ...(Array.isArray(traceIds) ? traceIds.map(String) : [])])];
    if (refs.length === 0) throw new ByroteError("INPUT_INVALID", "send { trace_id } or { trace_ids }");
    if (trigger != null) assertTrigger(trigger);
    const from = { name: request.params.name!, ...(only === true ? { only: true } : {}) };
    // A recording that is not there, or too much to read, is this request's answer and not a job's.
    await asked.compilesFrom(refs, from);
    return job(platform, request, "compile", { trace_ids: refs }, async (byrote) => {
      const result = await byrote.compile(refs, { ...from, ...(trigger ? { trigger } : {}) });
      const approvalId = result.report.status === "passed" ? await byrote.requestActivation(result.version, result.report) : null;
      return {
        version: result.version.version, verification: result.report.status, approval_id: approvalId, cost_usd: result.costUsd, tries: result.tries,
        coverage: coverageOut(result.report),
      };
    });
  });
  route("POST", t("/workflows/{name}/versions/{v}/verify"), async (platform, request) => {
    const version = Number(request.params.v);
    const { live } = (request.body ?? {}) as { live?: boolean };
    await (await project(platform, request)).version(request.params.name!, version);
    return job(platform, request, "verify", { version }, async (byrote) => {
      const result = await byrote.verify(request.params.name!, { version, live: live === true });
      return { version, verification: result.report.status, approval_id: result.approvalId, coverage: coverageOut(result.report) };
    });
  });
  route("GET", t("/jobs/{id}"), async (platform, request) => {
    const found = await (await project(platform, request)).store.getJob(request.params.id!);
    if (!found) throw new ByroteError("NOT_FOUND", `there is no job ${request.params.id}`);
    // A client waits for as long as `status` is "running", so a job in line keeps that, and says the rest in a field of its own.
    const waiting = found.status === "waiting";
    return { body: { id: found.id, kind: found.kind, status: waiting ? "running" : found.status, waiting, result: found.result, error: found.error as Json, created_at: found.createdAt, ended_at: found.endedAt } };
  }, APPROVER);

  // ── workflows and versions ──
  route("GET", t("/workflows"), async (platform, request) => ({
    body: { items: (await (await project(platform, request)).store.listWorkflows()).map((w) => ({ name: w.name, active_version: w.activeVersion, latest_version: w.latestVersion, runs: w.runs })), next_cursor: null },
  }));
  route("GET", t("/workflows/{name}/versions"), async (platform, request) => {
    const byrote = await project(platform, request);
    const latest = await byrote.store.latestVersion(request.params.name!);
    if (latest === null) throw new ByroteError("NOT_FOUND", `there is no workflow called ${request.params.name}`);
    const active = await byrote.store.activeVersion(request.params.name!);
    const items: Json[] = [];
    for (let v = latest; v >= 1; v--) items.push({ ...versionSummary(await byrote.store.getVersion(request.params.name!, v)), active: v === active });
    return { body: { items, next_cursor: null } };
  });
  route("GET", t("/workflows/{name}/versions/{v}"), async (platform, request) => {
    const byrote = await project(platform, request);
    const version = await byrote.version(request.params.name!, Number(request.params.v));
    const verification = await byrote.store.latestVerification(version.workflow, version.version);
    return {
      body: {
        ...versionSummary(version), source: version.source, envelope: version.envelope as unknown as Json, diff: await diffToParent(byrote.store, version),
        verification: verification?.status ?? null, coverage: verification ? coverageOut(verification) : null,
      },
    };
  });
  route("GET", t("/workflows/{name}/recordings"), async (platform, request) => {
    const { store } = await project(platform, request);
    const items = await store.readTraces((await store.recordingSizes(request.params.name!)).map(({ id }) => id), (trace) => ({
      id: trace.id, started_at: trace.startedAt, calls: trace.calls.length,
      writes: trace.calls.filter((call) => call.effect === "write" && call.error === undefined).length,
      run_id: trace.run?.id ?? null, completed_by: trace.run ? trace.run.completedBy ?? null : null,
    }));
    return { body: { items, next_cursor: null } };
  });
  route("DELETE", t("/workflows/{name}/recordings/{id}"), async (platform, request) => {
    const dropped = await (await project(platform, request)).store.dropRecording(request.params.name!, request.params.id!);
    if (!dropped) throw new ByroteError("NOT_FOUND", `${request.params.id} is not one of ${request.params.name}'s recordings`);
    return { status: 204, body: null };
  });

  // ── approvals ──
  route("GET", t("/approvals"), async (platform, request) => {
    const status = request.query.get("status") as Approval["status"] | null;
    return { body: { items: (await (await project(platform, request)).store.listApprovals(status ? { status } : {})).map(approvalOut), next_cursor: null } };
  }, APPROVER);
  route("GET", t("/approvals/{id}"), async (platform, request) => {
    const byrote = await project(platform, request);
    const approval = await byrote.store.getApproval(request.params.id!);
    if (!approval) throw new ByroteError("NOT_FOUND", `there is no approval ${request.params.id}`);
    if (approval.kind !== "version") return { body: approvalOut(approval) };
    const version = await byrote.store.getVersion(approval.workflow, approval.version);
    return {
      body: {
        ...approvalOut(approval),
        verification: (await byrote.store.latestVerification(approval.workflow, approval.version)) as unknown as Json,
        diff: await diffToParent(byrote.store, version), source: version.source,
      },
    };
  }, APPROVER);
  route("POST", t("/approvals/{id}/decide"), async (platform, request) => {
    if (options.approverKey && !request.approver) throw new ByroteError("FORBIDDEN", "deciding an approval needs the approver key");
    const { approved, by, note, response } = (request.body ?? {}) as { approved?: boolean; by?: string; note?: string; response?: Json };
    if (typeof approved !== "boolean" || !by) throw new ByroteError("INPUT_INVALID", "send { approved: true | false, by: <who decided> }");
    const byrote = await project(platform, request);
    if (!(await byrote.store.getApproval(request.params.id!))) throw new ByroteError("NOT_FOUND", `there is no approval ${request.params.id}`);
    const decided = await byrote.decide(request.params.id!, { approved, by, ...(note ? { note } : {}), ...(response !== undefined ? { response } : {}) });
    if (decided.kind === "version" && approved) await platform.refreshTriggers(request.params.tenant!);
    return { body: approvalOut(decided) };
  }, APPROVER);

  // ── runs ──
  route("POST", t("/workflows/{name}/runs"), async (platform, request) => {
    const { input, dedupe_key: dedupeKey, actor } = (request.body ?? {}) as { input?: Json; dedupe_key?: string; actor?: string };
    const runtime = await (await project(platform, request)).runtime();
    const run = await runtime.start(request.params.name!, input ?? {}, { trigger: "api", ...(dedupeKey ? { dedupeKey } : {}), ...(actor ? { actor } : {}) });
    return { status: 201, body: runOut(run) };
  });
  route("GET", t("/runs"), async (platform, request) => {
    const workflow = request.query.get("workflow") ?? undefined;
    const status = (request.query.get("status") ?? undefined) as Run["status"] | undefined;
    const asked = request.query.get("limit");
    if (asked !== null && !/^-?\d+$/.test(asked)) return { status: 400, body: problem(400, "INPUT_INVALID", `limit must be a whole number, not ${JSON.stringify(asked)}; it is kept between 1 and 500`) };
    // Kept between 1 and 500. SQLite reads LIMIT -1 as no limit at all, and Postgres refuses it.
    const limit = Math.min(Math.max(Number(asked ?? 50), 1), 500);
    const runs = await (await project(platform, request)).store.listRuns({ ...(workflow ? { workflow } : {}), ...(status ? { status } : {}), limit });
    return { body: { items: runs.map(runOut), next_cursor: null } };
  });
  route("GET", t("/runs/{id}"), async (platform, request) => ({ body: runOut(await findRun((await project(platform, request)).store, request.params.id!)) }));
  route("POST", t("/runs/{id}/resume"), async (platform, request) => {
    const byrote = await project(platform, request);
    await findRun(byrote.store, request.params.id!);
    await (await byrote.runtime()).resume(request.params.id!);
    return { status: 202, body: runOut(await findRun(byrote.store, request.params.id!)) };
  });
  route("GET", t("/runs/{id}/timeline"), async (platform, request) => {
    const byrote = await project(platform, request);
    const run = await findRun(byrote.store, request.params.id!);
    return { body: { run: runOut(run), steps: (await byrote.store.listSteps(run.id)).map(stepOut), timeline: (await timeline(byrote.store, run)) as unknown as Json } };
  });
  route("GET", t("/workflows/{name}/receipt"), async (platform, request) => {
    const found = await receipt((await project(platform, request)).store, request.params.name!);
    if (!found) throw new ByroteError("NOT_FOUND", `there is nothing to show for ${request.params.name}`);
    return { body: found as unknown as Json };
  });

  // ── triggers: set by the platform, kept outside the version ──
  route("GET", t("/workflows/{name}/trigger"), async (platform, request) => {
    const byrote = await project(platform, request);
    const override = (await platform.settings(request.params.tenant!)).triggers?.[request.params.name!];
    if (override) return { body: { trigger: override as unknown as Json, source: "platform" } };
    return { body: { trigger: (await byrote.version(request.params.name!)).envelope.trigger as unknown as Json, source: "version" } };
  });
  route("PUT", t("/workflows/{name}/trigger"), async (platform, request) => {
    const trigger: unknown = request.body;
    assertTrigger(trigger);
    await (await project(platform, request)).version(request.params.name!);
    await platform.putTrigger(request.params.tenant!, request.params.name!, trigger);
    return { body: { trigger: trigger as unknown as Json, source: "platform" } };
  });
  route("DELETE", t("/workflows/{name}/trigger"), async (platform, request) => {
    await platform.putTrigger(request.params.tenant!, request.params.name!, null);
    return { status: 204, body: null };
  });

  route("POST", "/v1/hooks/{tenant}/{name}", async (platform, request) => {
    const byrote = await project(platform, request);
    const override = (await platform.settings(request.params.tenant!)).triggers?.[request.params.name!];
    const trigger = override ?? (await byrote.version(request.params.name!)).envelope.trigger;
    if (trigger.type !== "webhook") throw new ByroteError("NOT_FOUND", `${request.params.name} is not triggered by a webhook`);
    const run = await (await byrote.runtime()).start(request.params.name!, request.body ?? {}, { trigger: "webhook", dedupeKey: request.params.delivery! });
    return { status: 202, body: { run_id: run.id } };
  });

  // ── investigations and repair ──
  route("GET", t("/investigations"), async (platform, request) => ({
    body: { items: (await (await project(platform, request)).store.listInvestigations()).map(investigationOut), next_cursor: null },
  }));
  route("POST", t("/investigations/{id}/repair"), async (platform, request) => {
    const asked = await project(platform, request);
    if (!(await asked.store.getInvestigation(request.params.id!))) throw new ByroteError("NOT_FOUND", `there is no investigation ${request.params.id}`);
    await asked.repairsFrom(request.params.id!);
    return job(platform, request, "repair", { investigation_id: request.params.id! }, async (byrote) => {
      const result = await byrote.repair(request.params.id!);
      return { version: result.version.version, verification: result.report.status, approval_id: result.approvalId };
    });
  });

  return createServer((req, res) => {
    void handle(platform, routes, options, req, res);
  });
}

const KEY_CHANGED = "it was begun under another BYROTE_API_KEY and cannot be read with the one this server has now. Record it again";

const blank = ({ id, name, startedAt }: Pick<Trace, "id" | "name" | "startedAt">): Trace => ({
  id, name, task: name, source: "platform", model: "platform", startedAt, durationMs: 0, usage: ZERO_USAGE, costUsd: null, turns: 0, calls: [], tools: [], finalText: "",
});

/** The reason a send stopped, for its job, which is kept: a tool may have quoted what it was sent. */
const withoutSecrets = (error: Error, draft: CodeFirstDraft): ByroteError =>
  new ByroteError(error instanceof ByroteError ? error.code : "STATE", reasonWithout(error.message, draft.steps, draft.output));

async function handle(platform: Platform, routes: Route[], options: ServerOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", "http://byrote");
    const method = req.method ?? "GET";
    const matches = routes.filter(([, pattern]) => pattern.test(url.pathname));
    const found = matches.find(([verb]) => verb === method);
    if (!found) {
      if (matches.length) return reply(res, 405, problem(405, "STATE", `${method} is not allowed here`));
      return reply(res, 404, problem(404, "NOT_FOUND", `no route ${url.pathname}`));
    }
    let params: Record<string, string>;
    try {
      params = Object.fromEntries(Object.entries(url.pathname.match(found[1])!.groups ?? {}).map(([key, value]) => [key, decodeURIComponent(value)]));
    } catch {
      return reply(res, 400, problem(400, "INPUT_INVALID", "the path is not valid percent-encoding"));
    }
    if (url.pathname.startsWith("/v1/hooks/")) {
      // A webhook trigger has no bearer key: it is signed like a callback, with the platform's secret.
      const raw = await readRaw(req, options.maxBodyBytes ?? MiB);
      const callback = await platform.callback();
      const header = req.headers["byrote-signature"];
      const deliveryHeader = req.headers["byrote-delivery"];
      const delivery = typeof deliveryHeader === "string" && deliveryHeader ? deliveryHeader : undefined;
      // The tenant, the workflow and the delivery id are signed with the body: a signature is good for one hook only.
      const signed = hookPayload(params.tenant ?? "", params.name ?? "", delivery, raw);
      const checks = (callback?.secrets ?? []).map((secret) => checkSignature(secret, signed, typeof header === "string" ? header : undefined));
      const passed = checks.find((check) => check.ok);
      if (!passed || !passed.ok) throw new ByroteError("UNAUTHORIZED", `bad signature: ${checks.map((check) => (check.ok ? "" : check.reason)).filter(Boolean)[0] ?? "no callback secret is set"}`);
      let body: Json = null;
      try {
        body = raw ? (JSON.parse(raw) as Json) : {};
      } catch {
        throw new ByroteError("INPUT_INVALID", "the body is not JSON");
      }
      // A retry signs again with a new timestamp but the same delivery id, so the id dedupes it; without one, the signature does.
      const dedupe = delivery ? `webhook:${sha256(JSON.stringify([params.name, delivery]))}` : passed.deliveryKey;
      const result = await found[2](platform, { method, params: { ...params, delivery: dedupe }, query: url.searchParams, body, approver: false });
      return reply(res, result.status ?? 200, result.body);
    }
    if (url.pathname !== "/v1/health") {
      const key = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const approver = options.approverKey ? same(key, options.approverKey) : false;
      if (!approver && !same(key, options.apiKey)) throw new ByroteError("UNAUTHORIZED", "send Authorization: Bearer <BYROTE_API_KEY>");
      // The approver key reads and decides approvals and drafts, and nothing else: the route it matched says so, not a pattern over the path.
      if (approver && !found[3]) throw new ByroteError("FORBIDDEN", "the approver key only reads and decides approvals and code-first drafts");
      if (params.tenant !== undefined && !TENANT_ID.test(params.tenant)) throw new ByroteError("NOT_FOUND", `there is no tenant called ${params.tenant}`);
      const body = await readBody(req, options.maxBodyBytes ?? MiB);
      const result = await found[2](platform, { method, params, query: url.searchParams, body, approver });
      return reply(res, result.status ?? 200, result.body);
    }
    const result = await found[2](platform, { method, params, query: url.searchParams, body: null, approver: false });
    return reply(res, result.status ?? 200, result.body);
  } catch (error) {
    const code: ErrorCode = error instanceof ByroteError ? error.code : "STATE";
    const status = error instanceof ByroteError ? STATUS[error.code] ?? 422 : 500;
    reply(res, status, problem(status, code, status === 500 ? "internal error" : (error as Error).message));
  }
}

/** Answers at once: 202 with the job's id. `status` is `running` until a job has ended, and `waiting` says that it has not begun. */
async function job(platform: Platform, request: Request, kind: string, detail: Json, work: JobWork, options?: JobOptions): Promise<{ status: number; body: Json }> {
  const { id, waiting } = await platform.job(request.params.tenant!, kind, detail, work, options);
  return { status: 202, body: { job_id: id, status: "running", waiting } };
}

function same(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readRaw(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new ByroteError("TOO_LARGE", `the request body is larger than ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(req: IncomingMessage, limit: number): Promise<Json> {
  const raw = await readRaw(req, limit);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Json;
  } catch {
    throw new ByroteError("INPUT_INVALID", "the body is not JSON");
  }
}

function problem(status: number, code: ErrorCode, detail: string): Json {
  return { type: "about:blank", title: code.toLowerCase().replace(/_/g, " "), status, code, detail };
}

function reply(res: ServerResponse, status: number, body: Json): void {
  if (status === 204) return void res.writeHead(204).end();
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json", "byrote-protocol": "1" }).end(json);
}

async function findRun(store: Store, id: string): Promise<Run> {
  const run = await store.getRun(id);
  if (!run) throw new ByroteError("NOT_FOUND", `there is no run ${id}`);
  return run;
}

async function diffToParent(store: Store, version: WorkflowVersion): Promise<string | null> {
  const parent = version.parentVersion ?? (version.version > 1 ? version.version - 1 : null);
  if (parent === null) return null;
  return unifiedDiff((await store.getVersion(version.workflow, parent)).source, version.source);
}

/** What a person needs to confirm a draft: the module, the writes it would make, and what it read. Outputs stay on the server. */
/** A send that stopped, as the draft keeps it: who sent it, why it stopped, and which writes went out. */
const failedOutcome = (row: DraftRow, by: unknown, error: string): Json => ({ by: (by ?? null) as Json, error, ...(sendReport(row.draft, row.journal) as unknown as Record<string, Json>) });

/** Fails each draft whose sender died while sending, and holds again one whose send still waited: on startup, and whenever a draft is read or sent. */
export async function expireSends(store: Store): Promise<void> {
  await store.expireSending(Date.now(), (row) => failedOutcome(row, (row.outcome as { by?: string } | null)?.by, "the sender stopped while sending, so no write was sent again"));
}

const draftOut = (id: string, status: string, { draft, outcome, journal }: Pick<DraftRow, "draft" | "outcome" | "journal">): Json => ({
  id, name: draft.name, status, task: draft.task, model: draft.model, source: draft.source,
  held_writes: heldWrites(draft).map((write) => ({ tool: write.tool, args: write.args, reason: write.reason })),
  reads: draft.steps.flatMap((step) => (step.kind === "read" ? [{ tool: step.call.tool, args: step.call.args, ...(step.call.error !== undefined ? { error: step.call.error } : {}) }] : [])),
  output: draft.output, tries: draft.tries, cost_usd: draft.costUsd, outcome,
  journal: journal as unknown as Json,
});

const coverageOut = (report: VerificationReport): Json => (report.coverage ? { recordings: report.coverage.recordings, paths: report.coverage.paths } : null);

const versionSummary = (version: WorkflowVersion): Record<string, Json> => ({
  workflow: version.workflow, version: version.version, hash: version.hash, parent_version: version.parentVersion, trace_id: version.traceId, trace_ids: version.traceIds,
  generated_by: version.generatedBy, trigger: version.envelope.trigger as unknown as Json, created_at: version.createdAt,
});

const runOut = (run: Run): Record<string, Json> => ({
  id: run.id, workflow: run.workflow, version: run.version, status: run.status, trigger: run.trigger, actor: run.actor,
  input: run.input, output: run.output, error: run.error as Json, created_at: run.createdAt, started_at: run.startedAt, ended_at: run.endedAt,
  active_ms: run.activeMs, attempts: run.attempts,
  completed_by: run.status === "completed" ? (run.fallback ? "agent" : "script") : null,
  fallback: run.fallback ? {
    failure: run.fallback.failure as unknown as Json, step: run.fallback.seq, input_tokens: run.fallback.inputTokens, output_tokens: run.fallback.outputTokens, cost_usd: run.fallback.costUsd,
  } : null,
});

const stepOut = (step: Step): Json => ({
  seq: step.seq, kind: step.kind, name: step.name, effect: step.effect, status: step.status, input: step.input, output: step.output,
  error: step.error as Json, approval_id: step.approvalId, started_at: step.startedAt, ended_at: step.endedAt,
});

const approvalOut = (approval: Approval): Record<string, Json> => ({
  id: approval.id, kind: approval.kind === "version" ? "version" : "step", reason: approval.kind, workflow: approval.workflow, version: approval.version,
  run_id: approval.runId, title: approval.title, details: approval.details, status: approval.status, decided_by: approval.decidedBy, note: approval.note,
  created_at: approval.createdAt, decided_at: approval.decidedAt,
});

const investigationOut = (item: Investigation): Json => ({
  id: item.id, workflow: item.workflow, step: item.step, error_code: item.errorCode, status: item.status, count: item.count,
  last_run_id: item.lastRunId, last_version: item.lastVersion, message: item.message, proposed_version: item.proposedVersion,
  first_seen: item.firstSeen, last_seen: item.lastSeen,
});
