import { newId } from "./canonical.js";
import { compile, type CompileOptions, type CompileResult } from "./compile/compile.js";
import { loadConfig, type Config, type LlmConfig } from "./config.js";
import { dbosEngine } from "./engine/dbos-lazy.js";
import { Runtime } from "./engine/runtime.js";
import { localEngine } from "./engine/sqlite.js";
import { ByroteError } from "./errors.js";
import { openProvider, type LlmProvider } from "./llm/provider.js";
import { connectServers, type ToolTransport } from "./mcp/transport.js";
import { record, type Confirm } from "./record/recorder.js";
import { draftCodeFirst, recordCodeFirst, sendCodeFirst, type CodeFirstDraft, type CodeFirstOptions, type SendJournal, type CodeFirstResult } from "./record/code-first.js";
import { readRecordingFile, redactRecording } from "./record/file.js";
import { readSession, sessionTrace } from "./record/import.js";
import { repair, type Repair } from "./repair/repair.js";
import { assertSandbox } from "./sandbox/host.js";
import { Store } from "./store.js";
import type { Approval, Trace, Trigger, VerificationReport, WorkflowVersion } from "./types.js";
import { verify, type VerifyOptions } from "./verify/verify.js";
import { assertTrigger } from "./triggers/check.js";
import { Worker, type WorkerEvent } from "./triggers/worker.js";

export interface RecordingLimits {
  count: number;
  bytes: number;
}

export interface OpenOptions {
  root?: string;
  config?: Partial<Config>;
  /** Use this agent or API for everything that needs a model, whatever the config says. */
  agent?: LlmConfig;
  /** Replace the model, e.g. in tests or to add a provider. */
  provider?: LlmProvider;
  /** Replace the MCP connection. Build one with `guarded()`, so the policy still applies. */
  transport?: ToolTransport;
  /** A store on a database someone else owns and closes: a platform shares one among its tenants. */
  store?: Store;
  /** Opens the tool sources on first use, instead of the config's MCP servers. */
  tools?: () => Promise<ToolTransport>;
  /** The model for each role, when it is not the config's: a platform's own, through llm.complete. */
  providers?: (role: keyof Config["llm"]) => LlmProvider | null;
  /** Holds each run attempt until it may go: a platform's concurrency caps. */
  gate?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** The most that one compile or repair may read: a platform's, whose tenants share a thread. None on your own machine. */
  recordingLimits?: RecordingLimits;
  /** A trigger set outside the version, by a platform. Null keeps the version's own. */
  triggerFor?: (workflow: string) => Promise<Trigger | null>;
}

/** One project: its config, its database, its tools. Everything the CLI does goes through this class. */
export class Byrote {
  private transport: Promise<ToolTransport> | null = null;
  private live: Promise<Runtime> | null = null;

  private constructor(readonly config: Config, readonly store: Store, private readonly options: OpenOptions) {}

  static async open(options: OpenOptions = {}): Promise<Byrote> {
    const config = { ...loadConfig(options.root), ...options.config };
    if (options.agent) config.llm = { compile: options.agent, step: options.agent, agent: options.agent };
    if (options.store && options.store.tenant !== config.tenant) throw new ByroteError("CONFIG", "the store belongs to another tenant");
    return new Byrote(config, options.store ?? (await Store.open(config.database, config.tenant)), options);
  }

  tools(): Promise<ToolTransport> {
    this.transport ??= this.options.transport ? Promise.resolve(this.options.transport) : this.options.tools ? this.options.tools() : connectServers(this.config);
    // A source that could not be reached is tried again on the next call, not remembered as broken.
    this.transport.catch(() => (this.transport = null));
    return this.transport;
  }

  provider(role: keyof Config["llm"]): Promise<LlmProvider> {
    const chosen = this.options.providers?.(role) ?? this.options.provider;
    return chosen ? Promise.resolve(chosen) : openProvider(this.config.llm[role]);
  }

  runtime(): Promise<Runtime> {
    const live = (this.live ??= (async () => {
      // Fail at boot, not halfway through a run, if nothing can isolate the script.
      await assertSandbox(this.config.sandbox.driver);
      const runtime = new Runtime({
        store: this.store,
        engine: this.store.db.dialect === "postgres" ? await dbosEngine({ databaseUrl: this.config.database, tenant: this.config.tenant }) : localEngine(),
        transport: await this.tools(),
        config: this.config,
        llm: { step: () => this.provider("step"), agent: () => this.provider("agent") },
        ...(this.options.gate ? { gate: this.options.gate } : {}),
      });
      await runtime.launch();
      return runtime;
    })());
    // A start that failed is tried again on the next call, not remembered as broken: what it waited for, a tool
    // server or the database, may be back. Only the attempt that failed is forgotten, not one that replaced it.
    live.catch(() => {
      if (this.live === live) this.live = null;
    });
    return live;
  }

  async record(options: { name: string; task: string; confirm: Confirm } & Pick<Parameters<typeof record>[0], "onEvent" | "onCall">): Promise<Trace> {
    const trace = await record({ ...options, provider: await this.provider("agent"), transport: await this.tools(), config: this.config });
    if (!trace.calls.some((call) => call.error === undefined)) {
      throw new ByroteError("STATE", `the agent finished without one successful tool call, so there is nothing to compile. It said: ${trace.finalText.slice(0, 500)}`);
    }
    await this.store.saveTrace(trace);
    return trace;
  }

  /**
   * Code-first: the model writes the module itself, and running it makes the recording. Reads are live,
   * writes are held until `confirmWrites` says yes, then sent once. The module then goes through the same
   * verification as a compiled one, against that recording; if it fails, the model fixes it from the
   * recording as in `compile`. Approval is still a separate step.
   */
  async recordCode(options: { name: string; task: string } & Pick<CodeFirstOptions, "confirm" | "confirmWrites" | "maxTries" | "onProgress"> & Pick<CompileOptions, "trigger"> & { onCompile?: CompileOptions["onProgress"] }): Promise<{ recording: CodeFirstResult; compiled: CompileResult }> {
    // Before the model is asked or a write leaves: a trigger found wrong afterwards would cost both.
    if (options.trigger !== undefined) assertTrigger(options.trigger);
    const provider = await this.provider("agent");
    const recording = await recordCodeFirst({ ...options, provider, transport: await this.tools(), config: this.config });
    return { recording, compiled: await this.compileCodeFirst(recording.trace, recording.source, options) };
  }

  /** The first half of `recordCode`, for a caller that confirms the writes later: runs the model's modules, sends nothing. */
  async draftCode(options: { name: string; task: string } & Pick<CodeFirstOptions, "confirm" | "maxTries" | "onProgress">): Promise<CodeFirstDraft> {
    const { module: _module, ...draft } = await draftCodeFirst({ ...options, provider: await this.provider("agent"), transport: await this.tools(), config: this.config });
    return draft;
  }

  /**
   * The second half: a person confirmed the draft's writes. They go out once, and the run is compiled from the draft's module.
   * `beforeCompile` is awaited once the recording is stored: a server waits there for a slot, with nothing left to lose.
   */
  async sendCode(draft: CodeFirstDraft, options: Pick<CompileOptions, "trigger"> & { onCompile?: CompileOptions["onProgress"]; onSent?(trace: Trace): Promise<void>; beforeCompile?(trace: Trace): Promise<void>; journal?: SendJournal } = {}): Promise<{ trace: Trace; compiled: CompileResult }> {
    if (options.trigger !== undefined) assertTrigger(options.trigger);
    const trace = await sendCodeFirst(draft, { transport: await this.tools(), config: this.config, ...(options.journal ? { journal: options.journal } : {}) });
    await options.onSent?.(trace);
    return { trace, compiled: await this.compileCodeFirst(trace, draft.source, { name: draft.name, ...options }) };
  }

  private async compileCodeFirst(trace: Trace, source: string, options: { name: string } & Pick<CompileOptions, "trigger"> & { onCompile?: CompileOptions["onProgress"]; beforeCompile?(trace: Trace): Promise<void> }): Promise<CompileResult> {
    if (!trace.calls.some((call) => call.error === undefined)) {
      throw new ByroteError("STATE", "the module made no successful tool call, so there is nothing to verify");
    }
    await this.store.saveTrace(trace);
    await options.beforeCompile?.(trace);
    const traces = [trace];
    const compiled = await compile({
      traces, name: options.name, provider: await this.provider("compile"), config: this.config, store: this.store, start: source,
      ...(options.trigger ? { trigger: options.trigger } : {}), ...(options.onCompile ? { onProgress: options.onCompile } : {}),
      verify: async (version) => this.save(version, await verify({ version, traces, config: this.config, llm: () => this.provider("step") })),
    });
    if (compiled.report.status === "passed") await this.keepRecordings(options.name, compiled.version.traceIds);
    return compiled;
  }

  /**
   * Adds a recording from a file that `byrote export` wrote, under a new id. Null when the text is some other kind
   * of file. The file is checked against the format and redacted again: it may come from someone else's machine.
   */
  async importRecording(text: string, options: { name?: string } = {}): Promise<Trace | null> {
    const file = readRecordingFile(text);
    if (!file) return null;
    const trace = { ...redactRecording(file), ...(options.name ? { name: options.name } : {}), id: newId("trc") };
    await this.store.saveTrace(trace);
    return trace;
  }

  /**
   * Experimental. Makes a recording from a Claude Code session file instead of running the agent again.
   * The recording still has to be compiled, verified and approved like any other.
   */
  async importSession(text: string, options: { name: string; task?: string; allowOtherTools?: boolean }): Promise<{ trace: Trace; dropped: string[] }> {
    const result = sessionTrace(readSession(text), (await this.tools()).tools(), options);
    if (!result.trace.calls.some((call) => call.error === undefined)) {
      throw new ByroteError("IMPORT_REFUSED", "every call in this session failed, so there is nothing to compile");
    }
    await this.store.saveTrace(result.trace);
    return result;
  }

  /**
   * Compiles a workflow from its recordings and the new ones named here. When the version passes verification,
   * the new recordings join the workflow, so every later version replays them too. Recording a task again, or
   * adding a recording to an existing workflow, is one call. `only` leaves the earlier recordings out.
   */
  async compile(refs: string | string[], options: Pick<CompileOptions, "name" | "trigger" | "maxTries" | "onProgress"> & { only?: boolean } = {}): Promise<CompileResult> {
    const { only, ...rest } = options;
    if (options.trigger !== undefined) assertTrigger(options.trigger);
    const { name, ids } = await this.compilesFrom(refs, options);
    const traces = await this.store.readTraces(ids);
    if (traces.length < ids.length) throw new ByroteError("NOT_FOUND", `a recording of ${name} was erased while it was being read`);
    const result = await compile({
      ...rest, traces, provider: await this.provider("compile"), config: this.config, store: this.store,
      verify: async (version) => this.save(version, await verify({ version, traces, config: this.config, llm: () => this.provider("step") })),
    });
    if (result.report.status === "passed") await this.keepRecordings(name, result.version.traceIds);
    return result;
  }

  /**
   * What `compile` would read: each recording once, the workflow's earlier ones first. Only their sizes are looked at, so
   * a platform can refuse a request that names too much for next to nothing, before it takes the request on.
   */
  async compilesFrom(refs: string | string[], options: { name?: string; only?: boolean } = {}): Promise<{ name: string; ids: string[] }> {
    const wanted = [...new Set(Array.isArray(refs) ? refs : [refs])];
    if (wanted.length === 0) throw new ByroteError("INPUT_INVALID", "name at least one recording to compile");
    const limits = this.options.recordingLimits;
    if (limits && wanted.length > limits.count) throw new ByroteError("TOO_LARGE", `this names ${wanted.length} recordings, and one compile reads at most ${limits.count}`);
    const found = await this.store.traceSizes(wanted);
    const given = wanted.map((ref) => found.get(ref) ?? noRecording(ref));
    const name = options.name ?? given[0]!.name;
    return { name, ids: this.withinLimits(name, [...(options.only ? [] : await this.store.recordingSizes(name)), ...given]) };
  }

  private withinLimits(workflow: string, recordings: { id: string; bytes: number }[], advice = `Name fewer, drop some of the workflow's recordings, or compile with "only", which leaves its earlier ones out`): string[] {
    const sizes = new Map(recordings.map(({ id, bytes }) => [id, bytes]));
    const bytes = [...sizes.values()].reduce((sum, each) => sum + each, 0);
    const { count: most, bytes: mostBytes } = this.options.recordingLimits ?? { count: Infinity, bytes: Infinity };
    const over = sizes.size > most ? `${sizes.size} recordings, and the limit is ${most}` : bytes > mostBytes ? `${bytes} bytes of recordings, and the limit is ${mostBytes}` : null;
    if (over) throw new ByroteError("TOO_LARGE", `for ${workflow} this would read ${over}. ${advice}`);
    return [...sizes.keys()];
  }

  private keepRecordings(workflow: string, traceIds: string[]): Promise<void> {
    return this.store.addRecordings(workflow, traceIds);
  }

  /** The recordings a workflow compiles from. */
  recordings(workflow: string): Promise<Trace[]> {
    return this.store.recordings(workflow);
  }

  /** Checks a version and stores the verdict. `live` adds the dry run on real data. */
  async verify(workflow: string, options: { version?: number; live?: boolean } & Pick<VerifyOptions, "onCheck"> = {}): Promise<{ version: WorkflowVersion; report: VerificationReport; approvalId: string | null }> {
    const version = await this.version(workflow, options.version);
    const traces = await this.store.readTraces(version.traceIds);
    const gone = version.traceIds.find((id) => !traces.some((trace) => trace.id === id));
    if (gone) noRecording(gone);
    const report = await verify({
      version, traces, config: this.config, llm: () => this.provider("step"),
      ...(options.live ? { live: await this.tools() } : {}),
      ...(options.onCheck ? { onCheck: options.onCheck } : {}),
    });
    await this.save(version, report);
    return { version, report, approvalId: report.status === "passed" ? await this.requestActivation(version, report) : null };
  }

  private async save(version: WorkflowVersion, report: VerificationReport): Promise<VerificationReport> {
    await this.store.saveVerification(version.workflow, version.version, report);
    return report;
  }

  /** Opens (or finds) the approval that stands between a verified version and production. */
  async requestActivation(version: WorkflowVersion, report: VerificationReport): Promise<string> {
    const existing = await this.store.listApprovals({ kind: "version", workflow: version.workflow, version: version.version });
    const open = existing.find((approval) => approval.status !== "rejected");
    if (open) return open.id;
    return this.store.createApproval({
      kind: "version", workflow: version.workflow, version: version.version, sig: version.hash,
      title: `Activate ${version.workflow} v${version.version}`, details: { hash: version.hash, writes: report.writes },
    });
  }

  /** Records a person's decision and applies it: activates a version, or wakes a run. */
  async decide(approvalId: string, decision: { approved: boolean; by: string; note?: string; response?: Parameters<Store["decide"]>[1]["response"] }): Promise<Approval> {
    const approval = await this.store.getApproval(approvalId);
    if (!approval) throw new ByroteError("NOT_FOUND", `approval ${approvalId} does not exist`);
    if (approval.kind !== "version") return (await this.runtime()).decide(approvalId, { ...decision });
    // Approving twice retries the activation, e.g. after a re-verification.
    const decided = approval.status === "approved" && decision.approved ? approval : await this.store.decide(approvalId, { ...decision });
    if (decided.status === "approved") {
      await this.store.activate(approval.workflow, approval.version);
      await this.store.resolveInvestigationsFor(approval.workflow, approval.version);
    }
    return decided;
  }

  async repair(investigationId: string, onProgress?: (message: string) => void, options: { addRun?: boolean } = {}): Promise<Repair & { approvalId: string }> {
    await this.repairsFrom(investigationId);
    const result = await repair({
      store: this.store, investigationId, provider: await this.provider("compile"), transport: await this.tools(),
      verify: async (version, traces) => this.save(version, await verify({ version, traces, config: this.config, llm: () => this.provider("step") })),
      ...(onProgress ? { onProgress } : {}),
      ...(options.addRun === false ? { addRun: false } : {}),
    });
    if (options.addRun !== false) await this.keepRecordings(result.version.workflow, result.version.traceIds);
    return { ...result, approvalId: await this.requestActivation(result.version, result.report) };
  }

  /** What `repair` would read: the workflow's recordings. Only their sizes are looked at, so a platform can refuse before it takes the request on. */
  async repairsFrom(investigationId: string): Promise<void> {
    const found = await this.store.getInvestigation(investigationId);
    if (found) this.withinLimits(found.workflow, await this.store.recordingSizes(found.workflow), "Drop some of the workflow's recordings, or raise the limit");
  }

  async worker(onEvent?: (event: WorkerEvent) => void): Promise<Worker> {
    return new Worker({
      store: this.store, runtime: await this.runtime(), transport: await this.tools(), config: this.config,
      ...(onEvent ? { onEvent } : {}), ...(this.options.triggerFor ? { triggerFor: this.options.triggerFor } : {}),
    });
  }

  async version(workflow: string, version?: number): Promise<WorkflowVersion> {
    const wanted = version ?? (await this.store.latestVersion(workflow));
    if (wanted === null) throw new ByroteError("NOT_FOUND", `there is no workflow called ${workflow}`);
    return this.store.getVersion(workflow, wanted);
  }

  async trace(ref: string): Promise<Trace> {
    return (await this.store.getTrace(ref)) ?? noRecording(ref);
  }

  /** Erases this tenant: every row, and the durable engine's records. The project is closed afterwards. */
  async erase(): Promise<Record<string, number>> {
    const runtime = await this.runtime();
    await runtime.erase();
    const removed = await this.store.erase();
    await this.close();
    return removed;
  }

  async close(): Promise<void> {
    if (this.live) await (await this.live.catch(() => null))?.close();
    else if (this.transport) await (await this.transport.catch(() => null))?.close();
    if (!this.options.store) await this.store.close();
  }
}

function noRecording(ref: string): never {
  throw new ByroteError("NOT_FOUND", `there is no recording called ${ref}`);
}
