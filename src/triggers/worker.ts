import { createServer, type Server } from "node:http";
import { Cron } from "croner";
import { canonical, getPath, sha256 } from "../canonical.js";
import type { Config } from "../config.js";
import type { Runtime } from "../engine/runtime.js";
import { ByroteError } from "../errors.js";
import type { ToolTransport } from "../mcp/transport.js";
import { authorize } from "../policy.js";
import type { Store } from "../store.js";
import type { Json, Trigger, WorkflowVersion } from "../types.js";
import { MAX_POLL_SECONDS } from "./check.js";
import { checkSignature } from "./webhook.js";

const SWEEP_MS = 1_000;
const RELOAD_MS = 5_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_BODY = 1024 * 1024;

/** What makes two triggers the same one. The version is not part of it: a new one takes over what the last one owed. */
const identity = (trigger: Trigger): string => {
  if (trigger.type === "cron") return sha256(canonical({ type: "cron", schedule: trigger.schedule, timezone: trigger.timezone ?? "UTC" }));
  if (trigger.type === "poll") return sha256(canonical({ type: "poll", tool: trigger.tool, args: trigger.args ?? {}, itemsPath: trigger.itemsPath ?? "", idPath: trigger.idPath }));
  return sha256(canonical({ type: trigger.type }));
};

/** When the schedule was last due. Its own time, not the timer's: two workers a second apart then name one slot. */
const lastSlot = (job: Cron, now: number): number | null => job.previousRuns(1, new Date(now + 1))[0]?.getTime() ?? null;

export interface WorkerEvent {
  type: "triggered" | "skipped" | "error" | "pruned";
  workflow?: string;
  runId?: string;
  message?: string;
}

/** Where `byrote serve` listens: a flag, then BYROTE_HOST, then this machine only. An empty value is unset, not "every interface". */
export const listenHost = (flag: string | undefined, env: NodeJS.ProcessEnv): string => flag?.trim() || env.BYROTE_HOST?.trim() || "127.0.0.1";

/**
 * `byrote serve`: watches active versions, fires their triggers, resumes orphaned and
 * approved runs, and applies retention. Every trigger carries a dedupe key, so several
 * workers on one Postgres start each run once.
 */
export class Worker {
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly schedules = new Map<string, { key: string; stop(): void }>();
  private http: Server | null = null;
  private stopping = false;

  constructor(
    private readonly deps: {
      store: Store; runtime: Runtime; transport: ToolTransport; config: Config; env?: NodeJS.ProcessEnv; onEvent?(event: WorkerEvent): void;
      triggerFor?(workflow: string): Promise<Trigger | null>;
    },
  ) {}

  /** `host` is where the webhook port listens: this machine only, unless whoever starts it says otherwise. */
  async start(port?: number, host = "127.0.0.1"): Promise<number | null> {
    await this.refresh();
    // Stopped while it was loading: arm nothing, or a timer would outlive stop() and keep the process up.
    if (this.stopping) return null;
    this.every(RELOAD_MS, () => this.refresh());
    this.every(SWEEP_MS, async () => void (await this.deps.runtime.sweep()));
    const prune = async () => {
      const removed = await this.deps.runtime.prune(this.deps.config.retentionDays);
      if (removed.runs || removed.traces) this.emit({ type: "pruned", message: `${removed.runs} runs, ${removed.steps} steps, ${removed.traces} traces` });
    };
    // The triggers are armed by now. Old runs that stay a day longer are no reason to give them up.
    await prune().catch((error: Error) => this.emit({ type: "error", message: `retention could not run: ${error.message}` }));
    if (this.stopping) return null;
    this.every(DAY_MS, prune);
    if (port === undefined) return null;
    this.http = createServer((req, res) => {
      this.webhook(req).then(
        ({ status, body }) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)),
        () => res.writeHead(500).end(),
      );
    });
    await new Promise<void>((resolve, reject) => this.http!.once("error", reject).listen(port, host, resolve));
    return (this.http.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    // A reload in flight may still arm a schedule: wait for it, then stop what it armed.
    await this.reloading;
    for (const schedule of this.schedules.values()) schedule.stop();
    this.schedules.clear();
    if (this.http) await new Promise((resolve) => this.http!.close(resolve));
  }

  private emit(event: WorkerEvent): void {
    this.deps.onEvent?.(event);
  }

  /** Never overlaps with itself, and one failure does not stop the next tick. */
  private every(ms: number, task: () => Promise<void>): { stop(): void } {
    if (this.stopping) return { stop: () => undefined };
    let busy = false;
    const timer = setInterval(() => {
      if (busy || this.stopping) return;
      busy = true;
      task().catch((error: Error) => this.emit({ type: "error", message: error.message })).finally(() => (busy = false));
    }, ms);
    this.timers.add(timer);
    return { stop: () => { clearInterval(timer); this.timers.delete(timer); } };
  }

  /** Picks up activations and trigger changes now, rather than at the next tick. One reload at a time. */
  refresh(): Promise<void> {
    const next = this.reloading.then(() => this.reload());
    this.reloading = next.catch(() => undefined);
    return next;
  }

  private reloading: Promise<void> = Promise.resolve();

  private async reload(): Promise<void> {
    if (this.stopping) return;
    const active = (await this.deps.store.listWorkflows()).filter((workflow) => workflow.activeVersion !== null);
    for (const { name, activeVersion } of active) {
      if (this.stopping) return;
      try {
        const override = (await this.deps.triggerFor?.(name)) ?? null;
        const key = `v${activeVersion}:${JSON.stringify(override)}`;
        if (this.schedules.get(name)?.key === key) continue;
        const version = await this.deps.store.getVersion(name, activeVersion!);
        if (this.stopping) return;
        this.schedules.get(name)?.stop();
        this.schedules.delete(name);
        this.schedules.set(name, { key, stop: await this.arm(override ? { ...version, envelope: { ...version.envelope, trigger: override } } : version) });
      } catch (error) {
        // The others are armed all the same, and the next reload tries this one again.
        this.emit({ type: "error", workflow: name, message: `the trigger could not be armed, and will be tried again: ${(error as Error).message}` });
      }
    }
  }

  private async arm(version: WorkflowVersion): Promise<() => void> {
    const { trigger } = version.envelope;
    // A version keeps its envelope for good, and not every one came in through a door that checks its trigger.
    // One that cannot be armed leaves its workflow unarmed and says so, instead of taking the others with it.
    const unarmed = (why: string) => {
      this.emit({ type: "error", workflow: version.workflow, message: `the trigger is not armed: ${why}` });
      return () => undefined;
    };
    if (trigger.type === "cron") {
      let job: Cron;
      try {
        job = new Cron(trigger.schedule, { timezone: trigger.timezone ?? "UTC", catch: true }, (self: Cron) => {
          const slot = lastSlot(self, Date.now());
          if (slot !== null) void this.fireSlot(version.workflow, trigger, slot);
        });
      } catch (error) {
        return unarmed((error as Error).message);
      }
      try {
        // Armed first: a slot that falls in between is fired twice, which the dedupe key makes one run, and never missed.
        await this.catchUp(version.workflow, trigger, job);
      } catch (error) {
        job.stop();
        throw error;
      }
      return () => job.stop();
    }
    // 0: watched from now on, but its first list has not been read yet.
    await this.deps.store.watch(version.workflow, identity(trigger), trigger.type === "poll" && trigger.skipExisting ? 0 : Date.now());
    if (trigger.type === "poll") {
      // A timer given NaN, or more than it can hold, is set to 1 ms: the poll would run a thousand times a second.
      const ms = trigger.everySeconds * 1000;
      if (!(ms >= 1 && ms <= MAX_POLL_SECONDS * 1000)) return unarmed(`everySeconds must be a number of seconds up to ${MAX_POLL_SECONDS}, not ${JSON.stringify(trigger.everySeconds) ?? "missing"}`);
      let due = 0;
      const poll = async () => {
        const began = Date.now();
        await this.poll(version, trigger);
        // Reached only when the whole list was gone through. Not after each poll: that would be a write a second.
        if (began < due) return;
        // A day at least: with none, one answer that leaves items out would be enough to run them again.
        await this.deps.store.forgetUnlisted(version.workflow, began, Math.round(Math.max(this.deps.config.retentionDays, 1) * DAY_MS));
        due = began + HOUR_MS;
      };
      void poll().catch((error: Error) => this.emit({ type: "error", workflow: version.workflow, message: error.message }));
      const loop = this.every(ms, poll);
      return () => loop.stop();
    }
    return () => undefined;
  }

  /**
   * The last slot that passed while no worker was running, fired now. One run however many slots passed: a script is
   * given the time of its slot, and a week of them at once is what nobody asked for.
   */
  private async catchUp(workflow: string, trigger: Extract<Trigger, { type: "cron" }>, job: Cron): Promise<void> {
    const began = Date.now();
    const since = await this.deps.store.watchedUntil(workflow, identity(trigger));
    // A slot marks its time on this row. One that found no row would be owed again once retention has deleted its run, so
    // a new schedule is stored before the clock is read again, and a slot after that marks it.
    if (since === null) await this.deps.store.watch(workflow, identity(trigger), began);
    const now = Date.now();
    const slot = lastSlot(job, now);
    // A new schedule owes what fell while it was being stored. The timer fired that too, maybe before there was a row:
    // fired again here, it leaves its mark, or stays owed if it could not be started.
    const missed = trigger.catchUp !== false && slot !== null && slot > (since ?? began);
    // Not started, so still owed: the next start tries again.
    if (missed && !(await this.fireSlot(workflow, trigger, slot))) return;
    await this.deps.store.watch(workflow, identity(trigger), now);
  }

  private fireSlot(workflow: string, trigger: Trigger, at: number): Promise<string | null> {
    return this.fire(workflow, {}, "cron", `cron:${at}`, { now: at, slot: { schedule: identity(trigger), at } });
  }

  private async fire(workflow: string, input: Json, trigger: string, dedupeKey: string, timed: { now: number; slot: { schedule: string; at: number } } | null = null): Promise<string | null> {
    try {
      const run = await this.deps.runtime.start(workflow, input, { trigger, dedupeKey, ...timed });
      this.emit({ type: "triggered", workflow, runId: run.id, message: trigger });
      return run.id;
    } catch (error) {
      this.emit({ type: "error", workflow, message: (error as Error).message });
      return null;
    }
  }

  /** Polling is a tool call like any other: read-only, and through the policy. */
  private async poll(version: WorkflowVersion, trigger: Extract<Trigger, { type: "poll" }>): Promise<void> {
    const { transport, store, config } = this.deps;
    const tool = transport.tools().find((def) => def.name === trigger.tool);
    if (tool?.effect !== "read") throw new ByroteError("POLICY_DENIED", `poll trigger ${trigger.tool} must be a read-only tool`);
    const args = trigger.args ?? {};
    const decision = authorize({ tool: tool.name, args, effect: "read" }, { policy: config.policy, granted: null });
    if (decision.effect !== "allow") throw new ByroteError("POLICY_DENIED", `poll trigger ${trigger.tool}: ${decision.reason}`);
    const items = getPath(await transport.invoke(decision.permit, tool.name, args), trigger.itemsPath ?? "");
    if (!Array.isArray(items)) throw new ByroteError("OUTPUT_DRIFT", `poll trigger ${trigger.tool} did not return a list at "${trigger.itemsPath ?? ""}"`);
    const keyOf = (item: Json) => `poll:${sha256(canonical(getPath(item, trigger.idPath) ?? item))}`;
    if (trigger.skipExisting && (await store.watchedUntil(version.workflow, identity(trigger))) === 0 && (await store.firstLook(version.workflow, identity(trigger), (items as Json[]).map(keyOf)))) {
      this.emit({ type: "skipped", workflow: version.workflow, message: `${items.length} already listed` });
      return;
    }
    for (const item of items as Json[]) {
      const key = keyOf(item);
      // Mark after firing: a crash in between fires again, and the dedupe key absorbs it.
      const known = await store.hasSeen(version.workflow, key);
      if (known || (await this.fire(version.workflow, { item }, "poll", key))) await store.markSeen(version.workflow, key);
    }
  }

  private async webhook(req: import("node:http").IncomingMessage): Promise<{ status: number; body: Json }> {
    if (req.method === "GET" && req.url === "/healthz") return { status: 200, body: { ok: true } };
    if (req.method !== "POST") return { status: 405, body: { error: "method not allowed" } };
    const path = (req.url ?? "").split("?")[0]!;
    for (const { name, activeVersion } of await this.deps.store.listWorkflows()) {
      if (activeVersion === null) continue;
      const { trigger } = (await this.deps.store.getVersion(name, activeVersion)).envelope;
      if (trigger.type !== "webhook" || trigger.path !== path) continue;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY) return { status: 413, body: { error: "body too large" } };
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const header = req.headers["x-byrote-signature"];
      const check = checkSignature((this.deps.env ?? process.env)[trigger.secretEnv] ?? "", body, Array.isArray(header) ? header[0] : header);
      if (!check.ok) return { status: 401, body: { error: check.reason } };
      let input: Json;
      try {
        input = body ? (JSON.parse(body) as Json) : {};
      } catch {
        return { status: 400, body: { error: "body is not JSON" } };
      }
      const runId = await this.fire(name, input, "webhook", check.deliveryKey);
      return runId ? { status: 202, body: { run: runId } } : { status: 422, body: { error: "the workflow did not accept this input" } };
    }
    return { status: 404, body: { error: "no workflow listens here" } };
  }
}
