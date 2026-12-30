import { canonical, sha256, signature, toJson } from "../canonical.js";
import { capLimits, type Config } from "../config.js";
import { completeTyped, effectHere, MISCALLED_HINT, outputMisfit, type LlmRequest } from "../engine/runtime.js";
import { ByroteError, serializeError } from "../errors.js";
import { addCost, type LlmProvider } from "../llm/provider.js";
import type { ToolTransport } from "../mcp/transport.js";
import { authorize, evaluate, type PolicyContext } from "../policy.js";
import { runSandboxed, StepFailure, type BridgeCall } from "../sandbox/host.js";
import { cleanRecording } from "../record/clean.js";
import { validate } from "../schema.js";
import { bundleHash } from "../store.js";
import type { CheckResult, Json, Run, Step, Trace, TraceCall, VerificationReport, WorkflowVersion } from "../types.js";
import { coverWrites, diffWrites, mutate, pathOf, recordedWrites, StandIns, Tape, type SimulatedWrite } from "./tape.js";

export interface VerifyOptions {
  version: WorkflowVersion;
  /** The version's recordings, the first one first. Each is replayed; fixtures come only from them. */
  traces: Trace[];
  config: Pick<Config, "policy" | "sandbox"> & Partial<Pick<Config, "limits">>;
  /** Real judgments for llm() steps. Opened only if the script makes one. */
  llm(): Promise<LlmProvider>;
  /** Live servers: also runs against today's real data, with writes simulated. */
  live?: ToolTransport;
  /** A failed run to replay: the repaired script must get through what broke the old one. */
  regression?: { run: Run; steps: Step[] };
  onCheck?(check: CheckResult): void;
}

interface Pass {
  output: Json;
  writes: SimulatedWrite[];
  sequence: string[];
  driver: string;
}

/**
 * Judges a version without asking whoever wrote it. Fixtures, expected writes and
 * perturbations are all derived from the recording by this file; no model is involved
 * except to answer the script's own llm() steps. No write leaves this function.
 */
export async function verify(options: VerifyOptions): Promise<VerificationReport> {
  const { version, config } = options;
  const secrets = new StandIns();
  const traces = options.traces.map((trace, i) => secrets.fill(trace, i));
  if (traces.length === 0) throw new ByroteError("STATE", `${version.workflow} v${version.version} has no recording to verify against`);
  const started = Date.now();
  const checks: CheckResult[] = [];
  const add = (found: CheckResult): void => {
    const check = secrets.hide(found);
    checks.push(check);
    options.onCheck?.(check);
  };
  const pinned = new Map(version.envelope.permissions.map((tool) => [tool.name, tool]));
  const server = new Map((options.live?.tools() ?? []).map((tool) => [tool.name, tool]));
  const policy: PolicyContext = { policy: config.policy, granted: new Set(pinned.keys()), pinned: version.envelope.policy };
  const answers = new Map<string, Json>();
  let llmCostUsd: number | null = 0;
  let driver = "none";

  const judge = async (call: BridgeCall, novel: "ask" | "stub"): Promise<Json> => {
    const key = signature(call.name, call.args);
    const known = answers.get(key);
    if (known !== undefined) return known;
    const request = call.args as unknown as LlmRequest;
    if (novel === "stub") return sampleOf(request.schema);
    const result = await completeTyped(await options.llm(), request);
    llmCostUsd = addCost(llmCostUsd, result.usage.costUsd);
    if ("failed" in result) throw new StepFailure(new ByroteError(result.failed.code, result.failed.message));
    answers.set(key, result.ok);
    return result.ok;
  };

  /** One sandboxed pass. `read` supplies data; writes are only ever written down. */
  const pass = async (tape: Tape, now: number, input: Json, opts: { live?: ToolTransport; novel?: "ask" | "stub" } = {}): Promise<Pass> => {
    const result = await runSandboxed({
      js: version.js, input, now, seed: 1, limits: capLimits(config.limits, version.envelope.limits), driver: config.sandbox.driver,
      onCall: async (call) => {
        if (call.kind === "approval") return { approved: true, by: "verification", note: null };
        if (call.kind === "llm") return judge(call, opts.novel ?? "ask");
        if (call.kind === "agent") {
          const { schema } = call.args as { schema?: Record<string, unknown> };
          return schema ? sampleOf(schema) : "";
        }
        const tool = pinned.get(call.name);
        // Only a call that the recording and the server both call a read is ever sent.
        const effect = opts.live ? effectHere(tool?.effect, server.get(call.name)) : tool?.effect ?? "write";
        // Not for a read that is about to be sent: what reaches a live server fits the schema, all of it.
        const invalid = tool && validate(tool.inputSchema, structuredClone(call.args), opts.live && effect === "read" ? undefined : secrets.is);
        if (invalid) throw new StepFailure(new ByroteError("TOOL_INPUT_INVALID", `${call.name}: ${invalid}`));
        const decision = authorize({ tool: call.name, args: call.args, effect }, policy);
        if (decision.effect === "deny") throw new StepFailure(new ByroteError("POLICY_DENIED", `${call.name} denied: ${decision.reason}`));
        if (opts.live && effect === "read") {
          if (decision.effect !== "allow") throw new ByroteError("POLICY_DENIED", `${call.name} needs approval, so it cannot run in a dry run`);
          tape.sequence.push(`${call.name}\n${canonical(call.args)}`);
          const output = await opts.live.invoke(decision.permit, call.name, call.args);
          const misfit = outputMisfit(call.name, tool!.outputSchema, output);
          if (misfit) throw new ByroteError(misfit.code, misfit.message);
          return output;
        }
        return tape.play(call.name, call.args, effect);
      },
    });
    driver = result.driver;
    return { output: result.output, writes: tape.writes, sequence: tape.sequence, driver: result.driver };
  };

  const attempt = async (fn: () => Promise<Pass>): Promise<Pass | { error: string }> => {
    try {
      return await fn();
    } catch (error) {
      const { code, message } = serializeError(error);
      return { error: `${code}: ${message}` };
    }
  };

  // 1. The bytes being judged are the bytes that will be activated.
  const hash = bundleHash(version.source, version.js, version.envelope);
  add({ id: "integrity", title: "bundle matches its content hash", status: hash === version.hash ? "pass" : "fail", detail: hash.slice(0, 12) });

  // 2. Each recording: its reads in, its writes out.
  const base = traces.find((trace) => !trace.run) ?? traces[0]!;
  const paths = new Set<string>();
  let shown: SimulatedWrite[] = [];
  for (const [i, trace] of traces.entries()) {
    const id = (name: string) => (i === 0 ? name : `${name}:${i + 1}`);
    const label = (title: string) => (traces.length > 1 ? `recording ${i + 1}${trace.run ? ` (run ${trace.run.id})` : ""}: ${title}` : title);
    // A failed run stops partway: the reads it never made come from the first recording.
    const calls = trace.run ? [...trace.calls, ...base.calls] : trace.calls;
    // Validation fills in defaults, as it does for a real run.
    const input: Json = structuredClone(trace.run?.input ?? {});
    const invalidInput = validate(version.envelope.inputSchema, input, secrets.is);
    const first = invalidInput
      ? { error: trace.run ? `the run's input is no longer valid: ${invalidInput}` : `input {} is not valid, so a property has no default: ${invalidInput}` }
      : await attempt(() => pass(new Tape(calls), trace.startedAt, input));
    if ("error" in first) {
      add({ id: id("replay"), title: label("replays the recording in the sandbox"), status: "fail", detail: first.error });
      continue;
    }
    if (i === 0) shown = first.writes;
    paths.add(pathOf(first.sequence));
    add({ id: id("replay"), title: label("replays the recording in the sandbox"), status: "pass", detail: `${first.sequence.length} calls, ${first.driver}` });
    const expected = recordedWrites(trace);
    const diff = trace.run && !trace.run.completedBy ? coverWrites(expected, first.writes, secrets) : diffWrites(expected, first.writes, secrets);
    add({
      id: id("writes"), title: label(trace.run ? "makes the writes the run made" : "makes the writes the agent made"),
      status: diff.mismatches.length ? "fail" : "pass",
      detail: diff.mismatches.length
        ? diff.mismatches.slice(0, 20).join("\n")
        : `${expected.length} of ${expected.length} identical${diff.reworded.length ? " in structure and figures" : ""}${trace.run && first.writes.length > expected.length ? `, then ${first.writes.length - expected.length} more` : ""}`,
    });
    if (diff.reworded.length) add({ id: id("prose"), title: label("prose is worded differently, read it before approving"), status: "warn", detail: diff.reworded.join("\n") });

    // 3. Same inputs, same calls, in the same order.
    if (i === 0) {
      const again = await attempt(() => pass(new Tape(calls), trace.startedAt, input));
      const same = !("error" in again) && canonical([again.sequence, again.output]) === canonical([first.sequence, first.output]);
      add({ id: "determinism", title: "two replays are identical", status: same ? "pass" : "fail", ...("error" in again ? { detail: again.error } : { detail: sha256(canonical(secrets.hide(first.sequence))).slice(0, 12) }) });
    }

    // 4. Different data must lead to different writes.
    if (!trace.run) {
      const check = await checkNotCopied(trace, first, (changed) => attempt(() => pass(new Tape(changed), trace.startedAt, input, { novel: "stub" })));
      add({ ...check, id: id(check.id), title: label(check.title) });
    }
  }
  add({
    id: "coverage", title: "paths the recordings cover", status: "pass",
    detail: `${paths.size} ${paths.size === 1 ? "path" : "paths"} from ${traces.length} ${traces.length === 1 ? "recording" : "recordings"}`,
  });

  // 5. A repair must survive the run that triggered it.
  if (options.regression) {
    const { run, steps } = options.regression;
    // Its journal has the real secrets, and a reason that quotes one would be stored and shown to a model.
    const seen = secrets.fill(cleanRecording({ ...options.traces[0]!, calls: callsOf(steps), run: { id: run.id, input: run.input, completedBy: null } }), traces.length);
    const replayed = await attempt(() => pass(new Tape([...seen.calls, ...base.calls]), run.now, seen.run!.input));
    add({
      id: "regression", title: `gets through the run that failed (${run.id})`,
      status: "error" in replayed ? "fail" : "pass", detail: "error" in replayed ? replayed.error : `${replayed.writes.length} writes simulated`,
    });
  }

  // 6. Today's real data, with every write simulated.
  // A recording file can come from anyone, so what it calls a read is checked against the server before anything is sent.
  const miscalled = [...pinned.values()].filter((tool) => effectHere(tool.effect, server.get(tool.name)) !== tool.effect).map((tool) => tool.name);
  if (options.live && miscalled.length) {
    add({
      id: "dry-run", title: "dry run on live data, writes simulated", status: "fail",
      detail: `SCHEMA_DRIFT: ${miscalled.join(", ")}: the recording says read-only, the server says it writes. Nothing was sent. ${MISCALLED_HINT}`,
    });
  } else if (options.live) {
    const input: Json = {};
    validate(version.envelope.inputSchema, input);
    const live = await attempt(() => pass(new Tape(base.calls), Date.now(), input, { live: options.live! }));
    if (!("error" in live)) shown = live.writes;
    add({
      id: "dry-run", title: "dry run on live data, writes simulated",
      status: "error" in live ? "fail" : "pass", detail: "error" in live ? live.error : `${live.sequence.length} calls, ${live.writes.length} ${live.writes.length === 1 ? "write" : "writes"} held back`,
    });
  } else {
    add({ id: "dry-run", title: "dry run on live data", status: "skip", detail: "no live servers" });
  }

  return {
    status: checks.some((check) => check.status === "fail") ? "failed" : "passed",
    hash,
    driver,
    checks,
    writes: shown.map(({ tool, args }) => ({ tool, args: secrets.hide(args), decision: evaluate({ tool, args, effect: "write" }, policy).effect })),
    llmCostUsd,
    durationMs: Date.now() - started,
    coverage: { recordings: traces.length, paths: paths.size },
  };
}

async function checkNotCopied(trace: Trace, base: Pass, replay: (calls: TraceCall[]) => Promise<Pass | { error: string }>): Promise<CheckResult> {
  const check = { id: "not-copied", title: "follows the data when it changes" };
  const mutation = mutate(trace);
  if (!mutation) return { ...check, status: "skip", detail: "the recording holds no figures to change" };
  const changed = await replay(mutation.calls);
  // A guard in the script may rightly refuse impossible data; that is not evidence of copying.
  if ("error" in changed) return { ...check, status: "warn", detail: `stopped on altered data: ${changed.error.split("\n")[0]!.slice(0, 200)}` };
  const stuck = mutation.flowing.filter(({ tool, path, before }) =>
    [base, changed].every((run) => run.writes.filter((write) => write.tool === tool).some((write) => readPath(write.args, path) === before)));
  if (stuck.length) {
    return { ...check, status: "fail", detail: `hard-coded: ${stuck.slice(0, 10).map(({ tool, path, before }) => `${tool} ${path} stays ${before} after the source figure changed`).join("; ")}` };
  }
  if (mutation.flowing.length === 0 && base.writes.length > 0 && canonical(base.writes) === canonical(changed.writes)) {
    return { ...check, status: "warn", detail: "no figure reaches a write, so this proves nothing" };
  }
  return { ...check, status: "pass", detail: mutation.flowing.length ? `${mutation.flowing.length} figures traced` : "the writes change with the source figures" };
}

function readPath(value: Json, path: string): Json | undefined {
  return path.split(".").reduce<Json | undefined>((node, key) => (node !== null && typeof node === "object" ? (node as Record<string, Json>)[key] : undefined), value);
}

/** What a failed run really saw, as a recording. Drifted reads keep the output that broke the script. */
export function callsOf(steps: Step[]): TraceCall[] {
  return steps
    .filter((step) => step.kind === "tool")
    .flatMap((step): TraceCall[] => {
      const drifted = (step.error?.details as { output?: Json } | undefined)?.output;
      const output = step.status === "done" ? step.output : drifted;
      if (output === undefined) return [];
      return [{ seq: step.seq, tool: step.name, effect: step.effect, args: step.input, output, startedAt: step.startedAt, durationMs: 0 }];
    });
}

/** The smallest value that satisfies a schema, for passes where no judgment is being tested. */
export function sampleOf(schema: Record<string, unknown> | undefined): Json {
  if (!schema) return null;
  if ("const" in schema) return toJson(schema.const);
  if ("default" in schema) return toJson(schema.default);
  if (Array.isArray(schema.enum)) return toJson(schema.enum[0]);
  const union = (schema.anyOf ?? schema.oneOf) as Record<string, unknown>[] | undefined;
  if (union?.[0]) return sampleOf(union[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object":
      return Object.fromEntries(Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>).map(([key, value]) => [key, sampleOf(value)]));
    case "array":
      return Array.from({ length: Number(schema.minItems ?? 0) }, () => sampleOf(schema.items as Record<string, unknown>));
    case "string":
      return "";
    case "number":
    case "integer":
      return Number(schema.minimum ?? 0);
    case "boolean":
      return false;
    default:
      return null;
  }
}
