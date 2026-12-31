import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Byrote, type RecordingLimits } from "../byrote.js";
import { capLimits, loadConfig, onFailureMap, type Config } from "../config.js";
import { openDb, type Db } from "../db/db.js";
import { ByroteError, type SerializedError } from "../errors.js";
import type { LlmProvider } from "../llm/provider.js";
import { isPrivate } from "../mcp/address.js";
import { checkPolicy } from "../policy.js";
import { callbackTools, combine, connectServers, postCallback, type Callback, type ToolTransport } from "../mcp/transport.js";
import { callbackProvider } from "../llm/callback.js";
import { Store } from "../store.js";
import { triggerProblem } from "../triggers/check.js";
import type { Worker, WorkerEvent } from "../triggers/worker.js";
import type { Effect, Json, Limits, OnFailure, Policy, Trigger } from "../types.js";
import { DEFAULT_JOBS, JobSlots, type JobLimits, type Turn } from "./jobs.js";

export const TENANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** What a platform sets for one tenant, through `PUT /config`. Stored in the database, never in a file. */
export interface TenantSettings {
  policy?: Partial<Policy>;
  limits?: Partial<Limits>;
  tools?: { callback?: boolean; mcp?: Record<string, { url: string }> };
  effects?: Record<string, Effect>;
  idempotent?: string[];
  retention_days?: number;
  triggers?: Record<string, Trigger>;
  /** Whose model `llm()`, `agent()`, compile and repair use: the platform's, through llm.complete, or byrote's own. */
  llm?: "callback" | "byrote";
  /** When a script fails: `"agent"` lets an agent finish the run, for every workflow or by name (`{ "*": "fail", "report": "agent" }`). */
  on_failure?: OnFailure | Record<string, OnFailure>;
}

export interface PlatformOptions {
  database: string;
  /** Where the operator's own config file lives: stdio MCP servers and model settings stay there. */
  root?: string;
  /** The callback set at start, e.g. from BYROTE_CALLBACK_URL. `PUT /v1/callback` overrides it. */
  callback?: Callback | null;
  provider?: LlmProvider;
  /** The default for tenants that do not say: the platform's model through llm.complete, or byrote's own. */
  llm?: "callback" | "byrote";
  /** MCP URLs set through the API may reach private addresses. Off unless the operator says so. */
  allowPrivateUrls?: boolean;
  /** Concurrent runs: per tenant, and across all of them, so one tenant cannot starve the others. */
  concurrency?: { perTenant: number; total: number };
  /** Jobs (compile, verify, repair, code-first) have slots of their own beside the runs', and a bound on how many wait. */
  jobs?: JobLimits;
  /** The most recordings one compile or repair reads, and their bytes in all: they are read on the thread every tenant shares. */
  recordings?: RecordingLimits;
  onEvent?(tenant: string, event: WorkerEvent): void;
}

/** A counting semaphore: `run` waits for a slot. */
class Slots {
  private used = 0;
  private readonly queue: (() => void)[] = [];
  constructor(private readonly size: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.used >= this.size) await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.used++;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.used--;
    }
  }
}

/** `jobSlot` waits for one of the jobs' slots and gives up the send's: for a send whose writes are out, before its version is verified. */
export type JobWork = (project: Byrote, jobSlot: () => Promise<void>) => Promise<Json>;

export interface JobOptions {
  /** Writes that a person confirmed. They have slots of their own, for each tenant and with no total, so that no other work can hold them up. */
  send?: boolean;
  /** Runs, once, when `work` never will: the job was refused, or dropped while it waited. */
  never?: () => Promise<unknown>;
}

const PLATFORM = "*";
const FINISH_AGAIN_MS = [1_000, 4_000, 15_000, 60_000];
const DEFAULT_CONCURRENCY = { perTenant: 4, total: 32 };
export const DEFAULT_RECORDINGS: RecordingLimits = { count: 100, bytes: 32 * 1024 * 1024 };

/**
 * One process serving every tenant of one platform: one database, one durable engine, one worker loop.
 * Each tenant is a `Byrote` project opened on first use, with its own store bound to its tenant id.
 */
export class Platform {
  private readonly tenants = new Map<string, Promise<Byrote>>();
  private readonly workers = new Map<string, Worker>();
  private readonly perTenant = new Map<string, Slots>();
  private readonly changing = new Map<string, Promise<void>>();
  private readonly total: Slots;
  private readonly jobs: JobSlots;
  private readonly sends: JobSlots;
  // Tenants this process has opened before: a job of theirs that has not ended is its own, not one a dead process left.
  private readonly known = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  // Set by close(). Work that was already on its way, a worker starting or a delivery, is waited for, and nothing new starts.
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  // One worker per tenant: a second start while one is on its way joins it, or the first would run on, unstopped.
  private readonly starting = new Map<string, Promise<void>>();
  private syncing = false;
  private delivering = false;

  private constructor(readonly db: Db, private readonly base: Config, private readonly options: PlatformOptions) {
    this.total = new Slots((options.concurrency ?? DEFAULT_CONCURRENCY).total);
    this.jobs = new JobSlots(options.jobs ?? DEFAULT_JOBS);
    this.sends = new JobSlots({ ...(options.jobs ?? DEFAULT_JOBS), total: Infinity });
  }

  static async open(options: PlatformOptions): Promise<Platform> {
    const base = { ...loadConfig(options.root), database: options.database };
    return new Platform(await openDb(options.database), base, options);
  }

  get dialect(): Db["dialect"] {
    return this.db.dialect;
  }

  /** The store of the platform's own settings: the row no tenant id can name. */
  private platformStore(): Store {
    return new Store(this.db, PLATFORM);
  }

  async callback(): Promise<Callback | null> {
    const saved = await this.platformStore().getSettings<{ callback?: Callback }>();
    return saved?.callback ?? this.options.callback ?? null;
  }

  async setCallback(callback: Callback): Promise<void> {
    if (!/^https?:\/\//.test(callback.url)) throw new ByroteError("CONFIG", "the callback url must be http or https");
    if (!callback.secrets.length || callback.secrets.some((secret) => secret.length < 16)) throw new ByroteError("CONFIG", "give at least one secret, of 16 characters or more");
    const store = this.platformStore();
    await store.putSettings({ ...((await store.getSettings<Record<string, Json>>()) ?? {}), callback: callback as unknown as Json });
    await this.reopenAll();
  }

  async settings(tenant: string): Promise<TenantSettings> {
    return (await this.store(tenant).getSettings<TenantSettings>()) ?? {};
  }

  /**
   * Replaces the config. Triggers have a door of their own, so a config that does not mention them leaves them as they
   * are: a schedule that vanished would be noticed by nobody. One that could not be armed anyway is not carried over.
   */
  async putSettings(tenant: string, settings: TenantSettings): Promise<void> {
    await this.changeSettings(tenant, ({ triggers }) => {
      checkSettings(settings, this.base.limits);
      if (settings.triggers !== undefined || !triggers) return settings;
      return { ...settings, triggers: Object.fromEntries(Object.entries(triggers).filter(([, trigger]) => !triggerProblem(trigger))) };
    });
  }

  /** `null` takes the platform's trigger away, which leaves the version's own. */
  async putTrigger(tenant: string, workflow: string, trigger: Trigger | null): Promise<void> {
    await this.changeSettings(tenant, (settings) => {
      const { [workflow]: _old, ...others } = settings.triggers ?? {};
      return { ...settings, triggers: trigger ? { ...others, [workflow]: trigger } : others };
    }, () => this.refreshTriggers(tenant));
  }

  /** One at a time per tenant: a second change would close the project whose triggers the first is still arming. */
  private changeSettings(tenant: string, change: (stored: TenantSettings) => TenantSettings, then?: () => Promise<void>): Promise<void> {
    const turn = (this.changing.get(tenant) ?? Promise.resolve()).then(async () => {
      await this.store(tenant).changeSettings<TenantSettings>(async (stored) => {
        const next = change(stored ?? {});
        await this.check(next);
        return next;
      });
      await this.reopen(tenant);
      await then?.();
    });
    this.changing.set(tenant, turn.catch(() => undefined));
    return turn;
  }

  /** Opens the tenant on first use. A tenant comes into being when it is first named. */
  tenant(id: string): Promise<Byrote> {
    if (this.closed) return Promise.reject(new ByroteError("STATE", "byrote server is shutting down"));
    if (!TENANT_ID.test(id)) return Promise.reject(new ByroteError("NOT_FOUND", `there is no tenant called ${id}`));
    let open = this.tenants.get(id);
    if (!open) {
      open = this.openTenant(id);
      this.tenants.set(id, open);
      open.catch(() => this.tenants.delete(id));
    }
    return open;
  }

  /** Erases a tenant: every row, in every table, and its records in the durable engine. */
  async erase(id: string): Promise<Record<string, number>> {
    const project = await this.tenant(id);
    // A job that began after this would bring the tenant back.
    await this.dropJobs(id, "the tenant was erased before this job began");
    await this.workers.get(id)?.stop();
    this.workers.delete(id);
    this.tenants.delete(id);
    return project.erase();
  }

  /**
   * Takes a job on: it begins now, or it waits for a slot. A tenant with too many waiting is refused.
   * `work` is given the project as it is when the job begins, since the tenant's policy may have changed while it waited.
   */
  async job(tenant: string, kind: string, request: Json, work: JobWork, { send = false, never = async () => undefined }: JobOptions = {}): Promise<{ id: string; waiting: boolean }> {
    const store = this.store(tenant);
    let turn: Turn;
    try {
      // Opened first: a tenant that cannot be opened is told now, not by a job that fails.
      await this.tenant(tenant);
      // close() has told the jobs in line that they never begin. One that joined after that would wait for good.
      if (this.closed) throw new ByroteError("STATE", "byrote server is shutting down");
      turn = (send ? this.sends : this.jobs).take(tenant);
    } catch (error) {
      await never();
      throw error;
    }
    const waits = turn.waiting;
    const stored = store.createJob(kind, request, waits);
    let slot: Turn | undefined;
    const jobSlot = async (): Promise<void> => {
      if (this.closed) throw new ByroteError("STATE", "byrote server is shutting down");
      slot = this.jobs.take(tenant, true);
      slot.settled = turn.settled!;
      turn.park();
      await slot.begun;
    };
    let starts!: () => void;
    const started = new Promise<void>((resolve) => (starts = resolve));
    const run = async (): Promise<void> => {
      let outcome: { result: Json } | { error: SerializedError };
      try {
        let project: Byrote;
        try {
          const id = await stored;
          await turn.begun;
          if (waits) await store.beginJob(id);
          project = await this.tenant(tenant);
        } catch (error) {
          await never().catch(() => undefined);
          throw error;
        }
        starts();
        outcome = { result: await work(project, jobSlot) };
      } catch (error) {
        outcome = { error: { code: error instanceof ByroteError ? error.code : "STATE", message: (error as Error).message } as SerializedError };
      } finally {
        turn.end();
        slot?.end();
      }
      const id = await stored;
      await store.finishJob(id, outcome).catch(() => void this.finishLater(store, id, outcome));
    };
    // Set before anything is awaited: from now on, whoever drops this job waits for what `never` puts back.
    turn.settled = run().catch(() => undefined);
    // So does close(), until the work itself starts: a slot may come in the moment the server stops.
    void this.track(Promise.race([started, turn.settled]));
    try {
      return { id: await stored, waiting: turn.waiting };
    } catch (error) {
      await turn.settled;
      throw error;
    }
  }

  /** The database was away when a job ended. Until its row says so, a client that asks is told that the job runs. */
  private async finishLater(store: Store, id: string, outcome: { result: Json } | { error: SerializedError }): Promise<void> {
    for (const pause of FINISH_AGAIN_MS) {
      await new Promise((resolve) => setTimeout(resolve, pause).unref());
      if (this.closed) return;
      try {
        return await store.finishJob(id, outcome);
      } catch {
        // Still away. After the last try the next start fails the row, as it does for a job whose server died.
      }
    }
  }

  /** Every tenant with a row in the database. */
  tenantIds(): Promise<string[]> {
    return Store.tenants(this.db);
  }

  /** Fires every tenant's triggers, resumes their runs, applies retention, delivers events. */
  async startWorkers(): Promise<void> {
    await this.syncWorkers();
    this.timers.push(setInterval(() => void this.track(this.syncWorkers()).catch(() => undefined), 5_000));
    this.timers.push(setInterval(() => void this.track(this.deliver()).catch(() => undefined), 500));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    // Jobs that run are cut off, as they always were. One that waits has done nothing yet, and is told that it will not.
    await this.dropJobs(null, "the server stopped before this job began: start it again");
    // A worker that was starting when the signal came is stopped with the others, not left running on a closed pool.
    await Promise.allSettled([...this.pending]);
    await Promise.allSettled([...this.workers.values()].map((worker) => worker.stop()));
    this.workers.clear();
    const open = [...this.tenants.values()];
    this.tenants.clear();
    await Promise.allSettled(open.map(async (project) => (await project).close()));
    await this.db.close();
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async dropJobs(tenant: string | null, why: string): Promise<void> {
    const reason = new ByroteError("STATE", why);
    await Promise.all([this.sends.drop(tenant, reason), this.jobs.drop(tenant, reason)]);
  }

  private store(tenant: string): Store {
    if (!TENANT_ID.test(tenant)) throw new ByroteError("NOT_FOUND", `there is no tenant called ${tenant}`);
    return new Store(this.db, tenant, true);
  }

  private async openTenant(id: string): Promise<Byrote> {
    const store = this.store(id);
    const settings = await this.settings(id);
    // Settings stored by a version that checked less are checked now: what is wrong fails this tenant, by name, and no other.
    checkSettings(settings, null);
    if (!(await store.getSettings())) await store.changeSettings((stored) => stored ?? {});
    if (!this.known.has(id)) await store.abandonJobs(Date.now());
    this.known.add(id);
    const config: Config = {
      ...this.base,
      tenant: id,
      policy: { ...this.base.policy, ...settings.policy, rules: settings.policy?.rules ?? this.base.policy.rules },
      // The operator's limits are the ceiling: a tenant may ask for less, and is never given more.
      limits: capLimits(this.base.limits, settings.limits),
      effects: { ...this.base.effects, ...settings.effects },
      idempotent: [...this.base.idempotent, ...(settings.idempotent ?? [])],
      retentionDays: settings.retention_days ?? this.base.retentionDays,
      onFailure: { ...this.base.onFailure, ...onFailureMap(settings.on_failure, "on_failure") },
      // A tenant's MCP servers come from its settings, by URL only. stdio servers stay the operator's.
      mcpServers: {
        ...this.base.mcpServers,
        ...Object.fromEntries(Object.entries(settings.tools?.mcp ?? {}).map(([name, spec]) => [name, { url: spec.url, tenant: true, ...(this.options.allowPrivateUrls ? {} : { publicOnly: true }) }])),
      },
    };
    const slots = this.perTenant.get(id) ?? new Slots((this.options.concurrency ?? DEFAULT_CONCURRENCY).perTenant);
    this.perTenant.set(id, slots);
    return Byrote.open({
      root: this.base.root,
      config,
      store,
      recordingLimits: this.options.recordings ?? DEFAULT_RECORDINGS,
      ...(this.options.provider ? { provider: this.options.provider } : {}),
      tools: () => this.toolsFor(id, config, settings),
      // The tenant's own slot first: a run waiting behind its tenant's limit must not hold a slot of the total.
      gate: (fn) => slots.run(() => this.total.run(fn)),
      providers: (role) => ((settings.llm ?? this.options.llm) === "callback"
        ? callbackProvider({ callback: () => this.callback(), tenant: id, purpose: role === "compile" ? "compile" : role === "agent" ? "agent" : "step" })
        : null),
      triggerFor: async (workflow) => (await this.settings(id)).triggers?.[workflow] ?? null,
    });
  }

  private async toolsFor(tenant: string, config: Config, settings: TenantSettings): Promise<ToolTransport> {
    const sources: ToolTransport[] = [];
    const callback = await this.callback();
    if (callback && settings.tools?.callback !== false) {
      sources.push(await callbackTools({ callback, tenant, effects: config.effects, idempotent: config.idempotent }));
    }
    if (Object.keys(config.mcpServers).length) sources.push(await connectServers(config));
    return combine(sources);
  }

  /** MCP servers set through the API: http(s) URLs, not private addresses unless the operator allows them. */
  private async check(settings: TenantSettings): Promise<void> {
    checkSettings(settings, this.base.limits);
    for (const [name, spec] of Object.entries(settings.tools?.mcp ?? {})) {
      let url: URL;
      try {
        url = new URL(spec.url);
      } catch {
        throw new ByroteError("CONFIG", `MCP server "${name}": "${spec.url}" is not a URL`);
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new ByroteError("CONFIG", `MCP server "${name}": only http and https URLs`);
      if (!this.options.allowPrivateUrls) await refusePrivate(name, url.hostname);
    }
  }

  private async reopen(tenant: string): Promise<void> {
    const open = this.tenants.get(tenant);
    if (!open) return;
    this.tenants.delete(tenant);
    const worker = this.workers.get(tenant);
    this.workers.delete(tenant);
    await worker?.stop();
    await (await open.catch(() => null))?.close();
    if (worker) await this.startWorker(tenant);
  }

  private async reopenAll(): Promise<void> {
    for (const tenant of [...this.tenants.keys()]) await this.reopen(tenant);
  }

  /** A tenant's triggers or active versions changed: arm them now. */
  async refreshTriggers(tenant: string): Promise<void> {
    const worker = this.workers.get(tenant);
    if (worker) await worker.refresh();
    else await this.startWorker(tenant);
  }

  private async syncWorkers(): Promise<void> {
    // A sync slower than its interval must not run beside the next one.
    if (this.syncing) return;
    this.syncing = true;
    try {
      await this.syncTenants();
    } finally {
      this.syncing = false;
    }
  }

  private async syncTenants(): Promise<void> {
    for (const tenant of await Store.tenants(this.db)) if (!this.workers.has(tenant)) await this.startWorker(tenant).catch((error: Error) => this.options.onEvent?.(tenant, { type: "error", message: error.message }));
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.catch(() => undefined).finally(() => this.pending.delete(work));
    return work;
  }

  private startWorker(tenant: string): Promise<void> {
    const already = this.starting.get(tenant);
    if (already) return already;
    const start = this.track(this.armWorker(tenant)).finally(() => this.starting.delete(tenant));
    this.starting.set(tenant, start);
    return start;
  }

  private async armWorker(tenant: string): Promise<void> {
    if (this.closed || this.workers.has(tenant)) return;
    const project = await this.tenant(tenant);
    const worker = await project.worker((event) => this.options.onEvent?.(tenant, event));
    this.workers.set(tenant, worker);
    try {
      await worker.start();
    } catch (error) {
      // In the map it counts as running, and nobody would start this tenant again.
      if (this.workers.get(tenant) === worker) this.workers.delete(tenant);
      await worker.stop();
      throw error;
    }
  }

  /** The outbox, at least once: an event stays due until the platform answers 2xx. */
  async deliver(): Promise<number> {
    if (this.delivering) return 0;
    this.delivering = true;
    let sent = 0;
    try {
      const callback = await this.callback();
      if (!callback) return 0;
      for (const tenant of await Store.tenants(this.db)) {
        const store = this.store(tenant);
        for (const due of await store.dueEvents()) {
          // An undelivered event stays due: the next process sends it.
          if (this.closed) return sent;
          const reply = await postCallback(callback, { type: "event", id: due.id, tenant, event: due.event, ...(due.body as Record<string, Json>) }, 10_000).catch(() => null);
          const ok = reply !== null && reply.status >= 200 && reply.status < 300;
          await store.settleEvent(due.id, ok, due.attempts + 1);
          if (ok) sent++;
        }
      }
      return sent;
    } finally {
      this.delivering = false;
    }
  }
}

/** Refuses loopback, private, link-local, unique-local and cloud metadata addresses, after DNS. */
async function refusePrivate(name: string, host: string): Promise<void> {
  const bare = host.replace(/^\[|\]$/g, "");
  const addresses = isIP(bare) ? [bare] : (await lookup(bare, { all: true }).catch(() => [])).map((entry) => entry.address);
  if (!addresses.length) throw new ByroteError("CONFIG", `MCP server "${name}": ${host} does not resolve`);
  for (const address of addresses) {
    if (isPrivate(address)) throw new ByroteError("CONFIG", `MCP server "${name}": ${host} is a private address. The operator can allow these with BYROTE_ALLOW_PRIVATE_URLS=1`);
  }
}

const LIMIT_KEYS = ["wallMs", "memoryMb", "maxToolCalls"] as const;

/**
 * The shape of what a tenant may set, checked before it is stored and again before it is used. Every value here is
 * the tenant's: a wrong type that is only met when the tenant is opened fails at start, for every tenant.
 * `ceiling` is the operator's limits, when asking for more should be refused rather than lowered.
 */
export function checkSettings(settings: unknown, ceiling: Limits | null): void {
  const fail = (message: string): never => {
    throw new ByroteError("CONFIG", message);
  };
  const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
  if (!object(settings)) return fail("the config must be an object");
  checkPolicy(settings.policy);
  onFailureMap(settings.on_failure, "on_failure");
  const { limits, tools, effects, idempotent, retention_days: retention, triggers, llm } = settings;
  if (limits !== undefined) {
    if (!object(limits)) return fail("limits must be an object with wallMs, memoryMb and maxToolCalls");
    for (const [key, value] of Object.entries(limits)) {
      if (!(LIMIT_KEYS as readonly string[]).includes(key)) fail(`limits: unknown key "${key}"; a tenant can set wallMs, memoryMb and maxToolCalls`);
      if (!whole(value)) fail(`limits.${key} must be a whole number, 1 or more`);
      const most = ceiling?.[key as keyof Limits];
      if (most !== undefined && (value as number) > most) fail(`limits.${key} cannot be more than ${most}, the operator's limit`);
    }
  }
  if (tools !== undefined) {
    if (!object(tools)) return fail("tools must be an object with callback and mcp");
    if (tools.callback !== undefined && typeof tools.callback !== "boolean") fail("tools.callback must be true or false");
    if (tools.mcp !== undefined && !object(tools.mcp)) fail("tools.mcp must map server names to { url }");
    for (const [name, spec] of Object.entries((tools.mcp ?? {}) as Record<string, unknown>)) {
      if (!object(spec) || typeof spec.url !== "string") return fail(`MCP server "${name}" needs a url`);
      if (Object.keys(spec).some((key) => key !== "url")) {
        fail(`MCP server "${name}": only a url can be set through the API. Commands stay in the operator's config; send credentials through the callback`);
      }
    }
  }
  if (effects !== undefined) {
    if (!object(effects)) return fail("effects must map tool names to read or write");
    for (const [tool, effect] of Object.entries(effects)) if (effect !== "read" && effect !== "write") fail(`effects.${tool} must be read or write`);
  }
  if (idempotent !== undefined && (!Array.isArray(idempotent) || idempotent.some((glob) => typeof glob !== "string"))) fail("idempotent must be a list of tool names or globs");
  if (retention !== undefined && !whole(retention)) fail("retention_days must be a whole number, 1 or more");
  if (llm !== undefined && llm !== "callback" && llm !== "byrote") fail('llm must be "callback" or "byrote"');
  if (triggers !== undefined) {
    if (!object(triggers)) return fail("triggers must map workflow names to triggers");
    for (const [workflow, trigger] of Object.entries(triggers)) {
      const problem = triggerProblem(trigger);
      if (problem) fail(`the trigger of ${workflow} ${problem}`);
    }
  }
}
