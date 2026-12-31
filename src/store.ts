import { newId, sha256, canonical, signature } from "./canonical.js";
import { openDb, type Db, type Row, type Sql, type SqlValue } from "./db/db.js";
import { ByroteError, type SerializedError } from "./errors.js";
import type { SealedRecording } from "./platform/seal.js";
import { cleanDraft } from "./record/clean-draft.js";
import { cleanRecording, reasonWithout, UNSAID } from "./record/clean.js";
import type { CodeFirstDraft, SendEntry } from "./record/code-first.js";
import type {
  AgentCall, Approval, ApprovalKind, Attempt, Envelope, Investigation, Json, Run, RunFallback, RunStatus, Step, Trace, VerificationReport, WorkflowVersion,
} from "./types.js";

/** A code-first draft as it is kept: the draft, what happened to it, the journal of its send, and who is sending it until when. */
export interface DraftRow {
  kind: "code-first";
  draft: CodeFirstDraft;
  outcome: Json;
  journal: SendEntry[];
  /** `waiting`: the send has no slot yet, so no write of it can have left. Its sender takes that off, under the row's lock, before the first one. */
  lease: { holder: string; until: number; waiting?: boolean } | null;
}

/** Its writes are still to be sent, with the secrets they hold. */
const waits = (status: string): boolean => status === "held" || status === "sending";

/** What a platform records, as it is kept: sealed while it is open, and cleaned once it has ended. One that 0.4.0 opened is not sealed. */
export type RecordingBody = SealedRecording | Trace;

const draftRow = (body: Partial<DraftRow>): DraftRow => ({ kind: "code-first", draft: body.draft!, outcome: body.outcome ?? null, journal: body.journal ?? [], lease: body.lease ?? null });

const DAY_MS = 86_400_000;
const enc = (value: unknown): string => JSON.stringify(value ?? null);
const dec = <T>(value: SqlValue | undefined): T => (value == null ? null : JSON.parse(String(value))) as T;

/** What a version's hash covers: the code a person approved and the envelope it runs in. */
export const bundleHash = (source: string, js: string, envelope: Envelope): string =>
  sha256(canonical({ source, js, envelope }));

/**
 * All persistence. A Store is bound to one tenant at construction and every statement
 * filters on it, so there is no method that can read across tenants.
 */
export class Store {
  /** `emits`: a platform's store, which writes events to its outbox in the same transaction as the change. */
  constructor(readonly db: Db, readonly tenant: string, readonly emits = false) {}

  static async open(url: string, tenant: string): Promise<Store> {
    return new Store(await openDb(url), tenant);
  }

  close(): Promise<void> {
    return this.db.close();
  }

  // ── traces ────────────────────────────────────────────────────────────────

  async saveTrace(trace: Trace): Promise<void> {
    await this.db.exec(`INSERT INTO br_traces (tenant_id, id, name, body, created_at) VALUES ($1, $2, $3, $4, $5)`, [
      this.tenant, trace.id, trace.name, enc(cleanRecording(trace)), trace.startedAt,
    ]);
  }

  /** Several at once keep their order. One already there keeps its place. */
  async addRecordings(workflow: string, traceIds: string[]): Promise<void> {
    const now = Date.now();
    await this.db.tx(async (sql) => {
      for (const [i, traceId] of traceIds.entries()) {
        await sql.exec(`INSERT INTO br_workflow_traces (tenant_id, workflow, trace_id, added_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [
          this.tenant, workflow, traceId, now + i,
        ]);
      }
    });
  }

  /** The recording stays, and so do the versions verified against it. Only later compiles leave it out. */
  async dropRecording(workflow: string, traceId: string): Promise<boolean> {
    return (await this.db.exec(`DELETE FROM br_workflow_traces WHERE tenant_id = $1 AND workflow = $2 AND trace_id = $3`, [this.tenant, workflow, traceId])) === 1;
  }

  /**
   * A workflow's recordings, in the order they joined it. A recording joins when a version compiled from it
   * passes verification, so a bad recording never weighs on the next compile.
   */
  async recordings(workflow: string): Promise<Trace[]> {
    return this.readTraces((await this.recordingSizes(workflow)).map(({ id }) => id));
  }

  /** Which recordings those are, and how large, without reading one. */
  async recordingSizes(workflow: string): Promise<{ id: string; bytes: number }[]> {
    const rows = await this.db.query(
      `SELECT t.id, octet_length(t.body) AS bytes FROM br_workflow_traces r JOIN br_traces t ON t.tenant_id = r.tenant_id AND t.id = r.trace_id
       WHERE r.tenant_id = $1 AND r.workflow = $2 ORDER BY r.added_at, t.created_at, t.id`,
      [this.tenant, workflow],
    );
    if (rows.length) return rows.map((row) => ({ id: String(row.id), bytes: Number(row.bytes) }));
    // Nothing joined yet: the active version's recordings, or else the first recording of the latest version.
    const active = await this.activeVersion(workflow);
    const latest = active ?? (await this.latestVersion(workflow));
    if (latest === null) return [];
    const version = await this.getVersion(workflow, latest);
    const ids = active !== null ? version.traceIds : version.traceIds.slice(0, 1);
    const sizes = await this.traceSizes(ids);
    return ids.flatMap((id) => sizes.get(id) ?? []);
  }

  /** The recording each ref names, by its id or else the latest of that name, and how large it is, without reading one. */
  async traceSizes(refs: string[]): Promise<Map<string, { id: string; name: string; bytes: number }>> {
    const found = new Map<string, { id: string; name: string; bytes: number }>();
    // Names have no index, so they are looked for once, for all refs together, and only when no id matches.
    for (const column of ["id", "name"] as const) {
      const wanted = [...new Set(refs)].filter((ref) => !found.has(ref));
      if (wanted.length === 0) break;
      const rows = await this.db.query(
        `SELECT id, name, octet_length(body) AS bytes FROM br_traces
         WHERE tenant_id = $1 AND ${column} IN (${wanted.map((_, i) => `$${i + 2}`).join(", ")})${column === "name" ? " ORDER BY created_at DESC" : ""}`,
        [this.tenant, ...wanted],
      );
      for (const row of rows) if (!found.has(String(row[column]))) found.set(String(row[column]), { id: String(row.id), name: String(row.name), bytes: Number(row.bytes) });
    }
    return found;
  }

  /**
   * One after the other: each is parsed and cleaned on the thread that every tenant of a platform shares, so whoever
   * else has work gets a turn in between. `keep` says what to hold on to of each. One that was erased meanwhile is left out.
   */
  async readTraces<T = Trace>(ids: string[], keep: (trace: Trace) => T = (trace) => trace as T): Promise<T[]> {
    const kept: T[] = [];
    for (const id of ids) {
      if (kept.length) await new Promise((resolve) => setImmediate(resolve));
      const trace = await this.getTrace(id);
      if (trace) kept.push(keep(trace));
    }
    return kept;
  }

  /** By id, or the latest trace recorded under a name. */
  async getTrace(ref: string): Promise<Trace | null> {
    const found = (await this.traceSizes([ref])).get(ref);
    if (!found) return null;
    const [row] = await this.db.query(`SELECT body FROM br_traces WHERE tenant_id = $1 AND id = $2`, [this.tenant, found.id]);
    return row ? cleanRecording(dec<Trace>(row.body)) : null;
  }

  // ── workflows & versions ──────────────────────────────────────────────────

  async createVersion(given: Omit<WorkflowVersion, "version" | "hash" | "createdAt" | "traceIds"> & { traceIds?: string[] }): Promise<WorkflowVersion> {
    const input = { ...given, traceIds: given.traceIds ?? (given.traceId ? [given.traceId] : []) };
    const hash = bundleHash(input.source, input.js, input.envelope);
    const createdAt = Date.now();
    const version = await this.db.tx(async (sql) => {
      await sql.exec(
        `INSERT INTO br_workflows (tenant_id, name, created_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, name) DO NOTHING`,
        [this.tenant, input.workflow, createdAt],
      );
      // Lock the parent row so two compilers cannot pick the same number.
      await sql.exec(`UPDATE br_workflows SET created_at = created_at WHERE tenant_id = $1 AND name = $2`, [this.tenant, input.workflow]);
      const [row] = await sql.query(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next FROM br_versions WHERE tenant_id = $1 AND workflow = $2`,
        [this.tenant, input.workflow],
      );
      const next = Number(row!.next);
      await sql.exec(
        `INSERT INTO br_versions (tenant_id, workflow, version, hash, source, js, envelope, trace_id, trace_ids, parent_version, generated_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [this.tenant, input.workflow, next, hash, input.source, input.js, enc(input.envelope), input.traceId, enc(input.traceIds), input.parentVersion, input.generatedBy, createdAt],
      );
      return next;
    });
    return { ...input, version, hash, createdAt };
  }

  /** Loads a bundle and re-hashes it. Tampered code never reaches the sandbox. */
  async getVersion(workflow: string, version: number): Promise<WorkflowVersion> {
    const [row] = await this.db.query(`SELECT * FROM br_versions WHERE tenant_id = $1 AND workflow = $2 AND version = $3`, [
      this.tenant, workflow, version,
    ]);
    if (!row) throw new ByroteError("NOT_FOUND", `${workflow} v${version} does not exist`);
    const found: WorkflowVersion = {
      workflow: String(row.workflow),
      version: Number(row.version),
      hash: String(row.hash),
      source: String(row.source),
      js: String(row.js),
      envelope: dec<Envelope>(row.envelope),
      traceId: row.trace_id as string | null,
      traceIds: dec<string[] | null>(row.trace_ids ?? null) ?? (row.trace_id ? [String(row.trace_id)] : []),
      parentVersion: row.parent_version as number | null,
      generatedBy: String(row.generated_by),
      createdAt: Number(row.created_at),
    };
    const actual = bundleHash(found.source, found.js, found.envelope);
    if (actual !== found.hash) {
      throw new ByroteError("INTEGRITY", `${workflow} v${version} does not match its content hash`, { expected: found.hash, actual });
    }
    return found;
  }

  async latestVersion(workflow: string): Promise<number | null> {
    const [row] = await this.db.query(`SELECT MAX(version) AS v FROM br_versions WHERE tenant_id = $1 AND workflow = $2`, [this.tenant, workflow]);
    return row?.v == null ? null : Number(row.v);
  }

  async activeVersion(workflow: string): Promise<number | null> {
    const [row] = await this.db.query(`SELECT active_version AS v FROM br_workflows WHERE tenant_id = $1 AND name = $2`, [this.tenant, workflow]);
    return row?.v == null ? null : Number(row.v);
  }

  async listWorkflows(): Promise<{ name: string; activeVersion: number | null; latestVersion: number | null; exposed: boolean; runs: number }[]> {
    const rows = await this.db.query(
      `SELECT w.name, w.active_version, w.exposed,
         (SELECT MAX(version) FROM br_versions v WHERE v.tenant_id = w.tenant_id AND v.workflow = w.name) AS latest,
         (SELECT COUNT(*) FROM br_runs r WHERE r.tenant_id = w.tenant_id AND r.workflow = w.name) AS runs
       FROM br_workflows w WHERE w.tenant_id = $1 ORDER BY w.name`,
      [this.tenant],
    );
    return rows.map((row) => ({
      name: String(row.name),
      activeVersion: row.active_version as number | null,
      latestVersion: row.latest as number | null,
      exposed: Number(row.exposed) === 1,
      runs: Number(row.runs),
    }));
  }

  /** Whether agents may call this workflow as an MCP tool. A person's choice, off by default. */
  async setExposed(workflow: string, exposed: boolean): Promise<void> {
    const changed = await this.db.exec(`UPDATE br_workflows SET exposed = $3 WHERE tenant_id = $1 AND name = $2`, [this.tenant, workflow, exposed ? 1 : 0]);
    if (changed === 0) throw new ByroteError("NOT_FOUND", `there is no workflow called ${workflow}`);
  }

  async saveVerification(workflow: string, version: number, report: VerificationReport): Promise<void> {
    await this.db.exec(
      `INSERT INTO br_verifications (tenant_id, id, workflow, version, hash, status, report, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [this.tenant, newId("vrf"), workflow, version, report.hash, report.status, enc(report), Date.now()],
    );
  }

  async latestVerification(workflow: string, version: number): Promise<VerificationReport | null> {
    const [row] = await this.db.query(
      `SELECT report FROM br_verifications WHERE tenant_id = $1 AND workflow = $2 AND version = $3 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [this.tenant, workflow, version],
    );
    return row ? dec<VerificationReport>(row.report) : null;
  }

  /**
   * The only way a version becomes active. Both locks are checked inside one transaction:
   * the latest verification of this exact hash passed, and a person approved this exact hash.
   */
  async activate(workflow: string, version: number): Promise<void> {
    const bundle = await this.getVersion(workflow, version);
    await this.db.tx(async (sql) => {
      const [verification] = await sql.query(
        `SELECT status, hash FROM br_verifications WHERE tenant_id = $1 AND workflow = $2 AND version = $3 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [this.tenant, workflow, version],
      );
      if (verification?.status !== "passed" || verification.hash !== bundle.hash) {
        throw new ByroteError("STATE", `${workflow} v${version} has not passed verification`);
      }
      const [approval] = await sql.query(
        `SELECT decided_by FROM br_approvals WHERE tenant_id = $1 AND kind = 'version' AND workflow = $2 AND version = $3 AND sig = $4 AND status = 'approved' LIMIT 1`,
        [this.tenant, workflow, version, bundle.hash],
      );
      if (!approval?.decided_by) throw new ByroteError("STATE", `${workflow} v${version} has not been approved by a person`);
      await sql.exec(`UPDATE br_workflows SET active_version = $3 WHERE tenant_id = $1 AND name = $2`, [this.tenant, workflow, version]);
    });
  }

  // ── approvals ─────────────────────────────────────────────────────────────

  async createApproval(
    input: { kind: ApprovalKind; workflow: string; version: number; runId?: string; seq?: number; sig: string; title: string; details: Json },
    sql: Sql = this.db,
  ): Promise<string> {
    const id = newId("apr");
    await sql.exec(
      `INSERT INTO br_approvals (tenant_id, id, kind, workflow, version, run_id, seq, sig, title, details, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11)`,
      [this.tenant, id, input.kind, input.workflow, input.version, input.runId ?? null, input.seq ?? null, input.sig, input.title, enc(input.details), Date.now()],
    );
    if (this.emits) {
      const [run] = input.runId ? await sql.query(`SELECT actor FROM br_runs WHERE tenant_id = $1 AND id = $2`, [this.tenant, input.runId]) : [];
      await this.emit(sql, "approval.requested", {
        approval_id: id, kind: input.kind === "version" ? "version" : "step", reason: input.kind, workflow: input.workflow, version: input.version,
        run_id: input.runId ?? null, title: input.title, actor: run?.actor == null ? null : String(run.actor),
      });
    }
    return id;
  }

  async getApproval(id: string): Promise<Approval | null> {
    const [row] = await this.db.query(`SELECT * FROM br_approvals WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
    return row ? toApproval(row) : null;
  }

  async listApprovals(filter: { status?: Approval["status"]; workflow?: string; version?: number; kind?: ApprovalKind } = {}): Promise<Approval[]> {
    const { where, params } = this.where({ status: filter.status, workflow: filter.workflow, version: filter.version, kind: filter.kind });
    return (await this.db.query(`SELECT * FROM br_approvals ${where} ORDER BY created_at`, params)).map(toApproval);
  }

  /** First decision wins; a decided approval cannot be changed. */
  async decide(id: string, decision: { approved: boolean; by: string; note?: string; response?: Json }): Promise<Approval> {
    if (!decision.by.trim()) throw new ByroteError("STATE", "an approval needs the name of the person deciding");
    const changed = await this.db.exec(
      `UPDATE br_approvals SET status = $3, decided_by = $4, note = $5, response = $6, decided_at = $7 WHERE tenant_id = $1 AND id = $2 AND status = 'pending'`,
      [this.tenant, id, decision.approved ? "approved" : "rejected", decision.by, decision.note ?? null, enc(decision.response), Date.now()],
    );
    const approval = await this.getApproval(id);
    if (!approval) throw new ByroteError("NOT_FOUND", `approval ${id} does not exist`);
    if (changed === 0) throw new ByroteError("STATE", `approval ${id} was already ${approval.status} by ${approval.decidedBy}`);
    return approval;
  }

  // ── runs ──────────────────────────────────────────────────────────────────

  /** Pins the run to a version for life. A repeated dedupe key returns the original run. */
  /** `slot`: the schedule this run is for, and which of its times. Both are stored or neither, so a time that has its run is never owed. */
  async createRun(input: {
    workflow: string; version: number; trigger: string; input: Json; dedupeKey?: string; now?: number; actor?: string | null; slot?: { schedule: string; at: number };
  }): Promise<{ run: Run; created: boolean }> {
    const id = newId("run");
    const createdAt = Date.now();
    const insert = (sql: Sql) => sql.exec(
      `INSERT INTO br_runs (tenant_id, id, workflow, version, status, trigger_kind, dedupe_key, input, script_now, created_at, actor)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9, $10) ON CONFLICT DO NOTHING`,
      [this.tenant, id, input.workflow, input.version, input.trigger, input.dedupeKey ?? null, enc(input.input), input.now ?? createdAt, createdAt, input.actor ?? null],
    );
    const { slot } = input;
    const inserted = !slot ? await insert(this.db) : await this.db.tx(async (sql) => {
      // Only for the trigger the workflow still has: a worker that has not heard of a change brings nothing back.
      await sql.exec(`UPDATE br_trigger_seen SET seen_at = $4 WHERE tenant_id = $1 AND workflow = $2 AND item_key = $3 AND seen_at < $4`, [this.tenant, input.workflow, `armed:${slot.schedule}`, slot.at]);
      return insert(sql);
    });
    if (inserted === 1) return { run: (await this.getRun(id))!, created: true };
    const [row] = await this.db.query(`SELECT * FROM br_runs WHERE tenant_id = $1 AND workflow = $2 AND dedupe_key = $3`, [
      this.tenant, input.workflow, input.dedupeKey ?? null,
    ]);
    return { run: toRun(row!), created: false };
  }

  async getRun(id: string): Promise<Run | null> {
    const [row] = await this.db.query(`SELECT * FROM br_runs WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
    return row ? toRun(row) : null;
  }

  async listRuns(filter: { workflow?: string; status?: RunStatus; limit?: number } = {}): Promise<Run[]> {
    const { where, params } = this.where({ workflow: filter.workflow, status: filter.status });
    return (await this.db.query(`SELECT * FROM br_runs ${where} ORDER BY created_at DESC, id LIMIT ${Math.trunc(filter.limit ?? 50)}`, params)).map(toRun);
  }

  /** Compare-and-set lease: one process executes a run at a time. */
  async acquireLease(runId: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const changed = await this.db.exec(
      `UPDATE br_runs SET lease_owner = $3, lease_until = $4, status = 'running', started_at = COALESCE(started_at, $5), attempts = attempts + 1
       WHERE tenant_id = $1 AND id = $2 AND status IN ('pending', 'running', 'waiting') AND (lease_owner IS NULL OR lease_until < $5)`,
      [this.tenant, runId, owner, now + ttlMs, now],
    );
    return changed === 1;
  }

  async renewLease(runId: string, owner: string, ttlMs: number): Promise<boolean> {
    return (await this.db.exec(`UPDATE br_runs SET lease_until = $4 WHERE tenant_id = $1 AND id = $2 AND lease_owner = $3`, [
      this.tenant, runId, owner, Date.now() + ttlMs,
    ])) === 1;
  }

  async leaseOwner(runId: string): Promise<string | null> {
    const [row] = await this.db.query(`SELECT lease_owner FROM br_runs WHERE tenant_id = $1 AND id = $2`, [this.tenant, runId]);
    return (row?.lease_owner as string | null) ?? null;
  }

  async breakLease(runId: string, owner: string): Promise<void> {
    await this.db.exec(`UPDATE br_runs SET lease_owner = NULL, lease_until = NULL WHERE tenant_id = $1 AND id = $2 AND lease_owner = $3`, [this.tenant, runId, owner]);
  }

  async settleRun(
    runId: string, owner: string, result: { status: RunStatus; output?: Json; error?: SerializedError; activeMs: number; fallback?: RunFallback },
  ): Promise<boolean> {
    const ended = result.status === "completed" || result.status === "failed" ? Date.now() : null;
    const settle = async (sql: Sql) => (await sql.exec(
      `UPDATE br_runs SET status = $4, output = $5, error = $6, ended_at = $7, active_ms = active_ms + $8, lease_owner = NULL, lease_until = NULL,
         fallback = $9
       WHERE tenant_id = $1 AND id = $2 AND lease_owner = $3`,
      [this.tenant, runId, owner, result.status, result.output === undefined ? null : enc(result.output), result.error ? enc(result.error) : null, ended, Math.round(result.activeMs),
        result.fallback ? enc(result.fallback as unknown as Json) : null],
    )) === 1;
    if (!this.emits || ended === null) return settle(this.db);
    return this.db.tx(async (sql) => {
      if (!(await settle(sql))) return false;
      const [row] = await sql.query(`SELECT workflow, version, actor FROM br_runs WHERE tenant_id = $1 AND id = $2`, [this.tenant, runId]);
      await this.emit(sql, result.status === "completed" ? "run.completed" : "run.failed", {
        run_id: runId, workflow: String(row!.workflow), version: Number(row!.version), actor: row!.actor == null ? null : String(row!.actor),
        ...(result.status === "completed" ? { output: result.output ?? null, completed_by: result.fallback ? "agent" : "script" } : { error: (result.error ?? null) as Json }),
        ...(result.fallback ? { fallback: { failure: result.fallback.failure as unknown as Json, step: result.fallback.seq, cost_usd: result.fallback.costUsd } } : {}),
      });
      return true;
    });
  }

  /**
   * A run that failed for TOOL_AUTH goes back to pending, without the failed call, which had no effect. What failed
   * before it for another reason stays: made again, a write that had been made would go out twice.
   */
  async reopenAfterAuth(runId: string): Promise<boolean> {
    return this.db.tx(async (sql) => {
      const [row] = await sql.query(`SELECT status, error FROM br_runs WHERE tenant_id = $1 AND id = $2`, [this.tenant, runId]);
      if (!row) throw new ByroteError("NOT_FOUND", `run ${runId} does not exist`);
      if (row.status !== "failed") return false;
      if (dec<SerializedError>(row.error)?.code !== "TOOL_AUTH") throw new ByroteError("STATE", `run ${runId} failed for another reason than a lost connection: it cannot be resumed`);
      for (const step of await sql.query(`SELECT seq, error FROM br_steps WHERE tenant_id = $1 AND run_id = $2 AND status = 'error'`, [this.tenant, runId])) {
        if (dec<SerializedError>(step.error)?.code === "TOOL_AUTH") await sql.exec(`DELETE FROM br_steps WHERE tenant_id = $1 AND run_id = $2 AND seq = $3`, [this.tenant, runId, Number(step.seq)]);
      }
      await sql.exec(`UPDATE br_runs SET status = 'pending', error = NULL, ended_at = NULL WHERE tenant_id = $1 AND id = $2`, [this.tenant, runId]);
      return true;
    });
  }

  /** What a person waited for: set by a command that launched, ran and waited for this run in one process. */
  async noteProcessTime(runId: string, processMs: number): Promise<void> {
    await this.db.exec(`UPDATE br_runs SET process_ms = $3 WHERE tenant_id = $1 AND id = $2 AND status = 'completed'`, [this.tenant, runId, Math.round(processMs)]);
  }

  /** Whether a person is being asked something for this run: a waiting run with no pending approval is about to go on. */
  async isAsking(runId: string): Promise<boolean> {
    const rows = await this.db.query(`SELECT 1 AS asking FROM br_approvals WHERE tenant_id = $1 AND run_id = $2 AND status = 'pending' LIMIT 1`, [this.tenant, runId]);
    return rows.length > 0;
  }

  /** Runs whose executor died, and runs whose approval has been decided since. */
  async runnable(): Promise<{ id: string; reason: "pending" | "orphaned" | "decided" }[]> {
    const rows = await this.db.query(
      `SELECT r.id, r.status FROM br_runs r WHERE r.tenant_id = $1 AND (
         r.status = 'pending'
         OR (r.status = 'running' AND (r.lease_owner IS NULL OR r.lease_until < $2))
         OR (r.status = 'waiting' AND NOT EXISTS (
           SELECT 1 FROM br_approvals a WHERE a.tenant_id = r.tenant_id AND a.run_id = r.id AND a.status = 'pending')))
       ORDER BY r.created_at LIMIT 100`,
      [this.tenant, Date.now()],
    );
    return rows.map((row) => ({
      id: String(row.id),
      reason: row.status === "pending" ? "pending" : row.status === "running" ? "orphaned" : "decided",
    }));
  }

  // ── journal ───────────────────────────────────────────────────────────────

  async getStep(runId: string, seq: number): Promise<Step | null> {
    const [row] = await this.db.query(`SELECT * FROM br_steps WHERE tenant_id = $1 AND run_id = $2 AND seq = $3`, [this.tenant, runId, seq]);
    return row ? toStep(row) : null;
  }

  async listSteps(runId: string): Promise<Step[]> {
    return (await this.db.query(`SELECT * FROM br_steps WHERE tenant_id = $1 AND run_id = $2 ORDER BY seq`, [this.tenant, runId])).map(toStep);
  }

  /** Inserting is the fence: two executors cannot both open the same step. */
  async openStep(
    step: Pick<Step, "runId" | "seq" | "kind" | "name" | "sig" | "effect" | "status" | "input"> & { approvalId?: string | null; error?: SerializedError; key?: string },
    sql: Sql = this.db,
  ): Promise<void> {
    const now = Date.now();
    await sql.exec(
      `INSERT INTO br_steps (tenant_id, run_id, seq, kind, name, sig, effect, status, input, approval_id, error, started_at, ended_at, sent_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [this.tenant, step.runId, step.seq, step.kind, step.name, step.sig, step.effect, step.status, enc(step.input), step.approvalId ?? null,
        step.error ? enc(step.error) : null, now, step.status === "error" ? now : null, step.key ?? null],
    );
  }

  async moveStep(
    runId: string, seq: number, from: Step["status"],
    to: { status: Step["status"]; output?: Json; error?: SerializedError; approvalId?: string; key?: string; usage?: { inputTokens: number; outputTokens: number; costUsd: number | null } },
    sql: Sql = this.db,
  ): Promise<void> {
    const ended = to.status === "done" || to.status === "error" ? Date.now() : null;
    const changed = await sql.exec(
      `UPDATE br_steps SET status = $5, output = $6, error = $7, approval_id = COALESCE($8, approval_id), ended_at = $9,
         started_at = CASE WHEN $5 = 'intent' THEN $13 ELSE started_at END, sent_key = COALESCE($14, sent_key),
         input_tokens = input_tokens + $10, output_tokens = output_tokens + $11, cost_usd = cost_usd + $12
       WHERE tenant_id = $1 AND run_id = $2 AND seq = $3 AND status = $4`,
      [this.tenant, runId, seq, from, to.status, to.output === undefined ? null : enc(to.output), to.error ? enc(to.error) : null, to.approvalId ?? null,
        ended, to.usage?.inputTokens ?? 0, to.usage?.outputTokens ?? 0, to.usage ? to.usage.costUsd : 0, Date.now(), to.key ?? null],
    );
    if (changed !== 1) throw new ByroteError("STATE", `step ${runId}#${seq} is no longer ${from}: another executor holds this run`);
  }

  /** The calls of one agent step. */
  async agentCalls(runId: string, seq: number): Promise<AgentCall[]> {
    return (await this.db.query(`SELECT * FROM br_agent_calls WHERE tenant_id = $1 AND run_id = $2 AND seq = $3 ORDER BY n`, [this.tenant, runId, seq])).map(toAgentCall);
  }

  /** The calls of every agent step before this one. */
  async agentCallsBefore(runId: string, seq: number): Promise<AgentCall[]> {
    return (await this.db.query(`SELECT * FROM br_agent_calls WHERE tenant_id = $1 AND run_id = $2 AND seq < $3 ORDER BY seq, n`, [this.tenant, runId, seq])).map(toAgentCall);
  }

  /** Each time this run tried one exact call, oldest first: by its script, or by an agent in one of its steps. */
  async attempts(runId: string, tool: string, args: Json): Promise<Attempt[]> {
    const rows = await this.db.query(
      `SELECT s.seq AS seq, -1 AS n, s.status AS status, s.error AS error, s.status AS step_status, a.status AS answer, s.sent_key AS sent_key
         FROM br_steps s LEFT JOIN br_approvals a ON a.tenant_id = s.tenant_id AND a.id = s.approval_id AND a.kind = 'in_doubt'
         WHERE s.tenant_id = $1 AND s.run_id = $2 AND s.sig = $3
       UNION ALL
       SELECT c.seq AS seq, c.n AS n, c.status AS status, c.error AS error, s.status AS step_status, a.status AS answer, c.sent_key AS sent_key
         FROM br_agent_calls c JOIN br_steps s ON s.tenant_id = c.tenant_id AND s.run_id = c.run_id AND s.seq = c.seq
         LEFT JOIN br_approvals a ON a.tenant_id = c.tenant_id AND a.id = c.approval_id
         WHERE c.tenant_id = $1 AND c.run_id = $2 AND c.sig = $4
       ORDER BY seq, n`,
      [this.tenant, runId, signature(`tool:${tool}`, args), signature(tool, args)],
    );
    return rows.map((row) => ({
      seq: Number(row.seq), n: Number(row.n) < 0 ? null : Number(row.n), status: row.status as Attempt["status"], error: dec<SerializedError>(row.error),
      stepFailed: row.step_status === "error", answer: (row.answer as Attempt["answer"]) ?? null, key: (row.sent_key as string | null) ?? null,
    }));
  }

  /** The intent of one agent call, on disk before the call leaves. Inserting is the fence, as for steps. */
  async openAgentCall(call: Pick<AgentCall, "runId" | "seq" | "n" | "tool" | "sig" | "effect" | "input"> & { status?: "intent" | "error"; error?: SerializedError; key?: string }): Promise<void> {
    const now = Date.now();
    await this.db.exec(
      `INSERT INTO br_agent_calls (tenant_id, run_id, seq, n, tool, sig, effect, status, input, error, started_at, ended_at, sent_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [this.tenant, call.runId, call.seq, call.n, call.tool, call.sig, call.effect, call.status ?? "intent", enc(call.input), call.error ? enc(call.error) : null,
        now, call.status === "error" ? now : null, call.key ?? null],
    );
  }

  /** `approvalId`: a person answered for it. */
  async settleAgentCall(runId: string, seq: number, n: number, to: { status: "done"; output: Json } | { status: "error"; error: SerializedError }, approvalId?: string): Promise<void> {
    const changed = await this.db.exec(
      `UPDATE br_agent_calls SET status = $5, output = $6, error = $7, ended_at = $8, approval_id = $9 WHERE tenant_id = $1 AND run_id = $2 AND seq = $3 AND n = $4 AND status = 'intent'`,
      [this.tenant, runId, seq, n, to.status, to.status === "done" ? enc(to.output) : null, to.status === "error" ? enc(to.error) : null, Date.now(), approvalId ?? null],
    );
    if (changed !== 1) throw new ByroteError("STATE", `agent call ${runId}#${seq}.${n} is no longer pending: another executor holds this run`);
  }

  // ── investigations ────────────────────────────────────────────────────────

  /** One open investigation per workflow + step + error class, however many runs hit it. */
  async recordFailure(run: Run, step: string, error: SerializedError): Promise<Investigation> {
    const now = Date.now();
    const message = await this.reasonOf(run, error.message);
    return this.db.tx(async (sql) => {
      await sql.exec(
        `INSERT INTO br_investigations (tenant_id, id, workflow, step, error_code, status, occurrences, first_run_id, last_run_id, last_version, message, first_seen, last_seen)
         VALUES ($1, $2, $3, $4, $5, 'open', 1, $6, $6, $7, $8, $9, $9)
         ON CONFLICT (tenant_id, workflow, step, error_code) WHERE status IN ('open', 'proposed')
         DO UPDATE SET occurrences = br_investigations.occurrences + 1, last_run_id = excluded.last_run_id,
           last_version = excluded.last_version, message = excluded.message, last_seen = excluded.last_seen`,
        [this.tenant, newId("inv"), run.workflow, step, error.code, run.id, run.version, message, now],
      );
      const [row] = await sql.query(
        `SELECT * FROM br_investigations WHERE tenant_id = $1 AND workflow = $2 AND step = $3 AND error_code = $4 AND status IN ('open', 'proposed')`,
        [this.tenant, run.workflow, step, error.code],
      );
      const investigation = toInvestigation(row!);
      if (this.emits && investigation.count === 1) {
        await this.emit(sql, "investigation.opened", { investigation_id: investigation.id, workflow: run.workflow, step, error_code: error.code, run_id: run.id, actor: run.actor });
      }
      return investigation;
    });
  }

  /** What an error says, without the secrets it quotes from the run's journal: the journal is pruned, and an investigation is not. */
  private async reasonOf(run: Run, message: string): Promise<string> {
    try {
      const journal = [...(await this.listSteps(run.id)), ...(await this.agentCallsBefore(run.id, 2 ** 31 - 1))];
      return reasonWithout(message, run.input, journal.map(({ input, output, error }) => [input, output, error])).slice(0, 2000);
    } catch {
      // The failure is recorded all the same, or nobody would look at it.
      return UNSAID;
    }
  }

  async getInvestigation(id: string): Promise<Investigation | null> {
    const [row] = await this.db.query(`SELECT * FROM br_investigations WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
    return row ? toInvestigation(row) : null;
  }

  async listInvestigations(filter: { workflow?: string; status?: Investigation["status"] } = {}): Promise<Investigation[]> {
    const { where, params } = this.where({ workflow: filter.workflow, status: filter.status });
    return (await this.db.query(`SELECT * FROM br_investigations ${where} ORDER BY last_seen DESC`, params)).map(toInvestigation);
  }

  async updateInvestigation(id: string, change: { status: Investigation["status"]; proposedVersion?: number }): Promise<void> {
    await this.db.exec(`UPDATE br_investigations SET status = $3, proposed_version = COALESCE($4, proposed_version) WHERE tenant_id = $1 AND id = $2`, [
      this.tenant, id, change.status, change.proposedVersion ?? null,
    ]);
  }

  async resolveInvestigationsFor(workflow: string, version: number): Promise<void> {
    await this.db.exec(
      `UPDATE br_investigations SET status = 'resolved' WHERE tenant_id = $1 AND workflow = $2 AND proposed_version = $3 AND status = 'proposed'`,
      [this.tenant, workflow, version],
    );
  }

  // ── triggers & retention ──────────────────────────────────────────────────

  /**
   * Until when this trigger was watched for this workflow, or null when it was not the one it had. Kept beside the
   * seen items: what a trigger has seen of the clock is its last moment, not each one.
   */
  async watchedUntil(workflow: string, trigger: string): Promise<number | null> {
    const [row] = await this.db.query(`SELECT seen_at FROM br_trigger_seen WHERE tenant_id = $1 AND workflow = $2 AND item_key = $3`, [this.tenant, workflow, `armed:${trigger}`]);
    return row ? Number(row.seen_at) : null;
  }

  /**
   * The trigger a workflow has now. The one before it is forgotten: set again after a pause, it owes nothing for the
   * time between. Retention leaves the row alone, for a yearly schedule outlives a month of it.
   */
  async watch(workflow: string, trigger: string, until: number): Promise<void> {
    const key = `armed:${trigger}`;
    await this.db.tx(async (sql) => {
      await sql.exec(`DELETE FROM br_trigger_seen WHERE tenant_id = $1 AND workflow = $2 AND item_key LIKE 'armed:%' AND item_key <> $3`, [this.tenant, workflow, key]);
      await sql.exec(
        `INSERT INTO br_trigger_seen (tenant_id, workflow, item_key, seen_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, workflow, item_key) DO UPDATE SET seen_at = excluded.seen_at WHERE br_trigger_seen.seen_at < excluded.seen_at`,
        [this.tenant, workflow, key, until],
      );
    });
  }

  async hasSeen(workflow: string, key: string): Promise<boolean> {
    return (await this.db.query(`SELECT 1 AS yes FROM br_trigger_seen WHERE tenant_id = $1 AND workflow = $2 AND item_key = $3`, [this.tenant, workflow, key])).length > 0;
  }

  /**
   * The first list a poll that skips what is already there gets to see: all of it is marked, in one step with the
   * trigger itself. False when another worker was first, whose list may be the shorter one.
   */
  async firstLook(workflow: string, trigger: string, items: string[]): Promise<boolean> {
    return this.db.tx(async (sql) => {
      const now = Date.now();
      const first = await sql.exec(`UPDATE br_trigger_seen SET seen_at = $4 WHERE tenant_id = $1 AND workflow = $2 AND item_key = $3 AND seen_at = 0`, [this.tenant, workflow, `armed:${trigger}`, now]);
      if (!first) return false;
      for (const item of new Set(items)) {
        await sql.exec(
          `INSERT INTO br_trigger_seen (tenant_id, workflow, item_key, seen_at) VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, workflow, item_key) DO UPDATE SET seen_at = excluded.seen_at`,
          [this.tenant, workflow, item, now],
        );
      }
      return true;
    });
  }

  /** Seeing an item again refreshes it: what is still listed is never forgotten. */
  async markSeen(workflow: string, key: string): Promise<void> {
    await this.db.exec(
      `INSERT INTO br_trigger_seen (tenant_id, workflow, item_key, seen_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, workflow, item_key) DO UPDATE SET seen_at = excluded.seen_at`,
      [this.tenant, workflow, key, Date.now()],
    );
  }

  /**
   * After a poll that went through its whole list: forgets the items that have been off the list for this long. The
   * time since the last such poll counts for a day at most. The rest is taken out of every item's age, because nobody
   * was looking: an item forgotten while it is still listed would run a second time, writes included.
   */
  async forgetUnlisted(workflow: string, began: number, olderThanMs: number): Promise<void> {
    const items = `tenant_id = $1 AND workflow = $2 AND item_key LIKE 'poll:%'`;
    const last = `tenant_id = $1 AND workflow = $2 AND item_key = 'polled'`;
    await this.db.tx(async (sql) => {
      const [polled] = await sql.query(`SELECT seen_at FROM br_trigger_seen WHERE ${last}`, [this.tenant, workflow]);
      // One worker at a time takes the gap out. The other finds that it is not the one to do it.
      const first = polled
        ? await sql.exec(`UPDATE br_trigger_seen SET seen_at = $3 WHERE ${last} AND seen_at = $4`, [this.tenant, workflow, began, polled.seen_at!])
        : await sql.exec(`INSERT INTO br_trigger_seen (tenant_id, workflow, item_key, seen_at) VALUES ($1, $2, 'polled', $3) ON CONFLICT DO NOTHING`, [this.tenant, workflow, began]);
      if (!first) return;
      // Written by a version that did not keep the time of a poll: the last item it saw stands in for it.
      const [seen] = polled ? [polled] : await sql.query(`SELECT MAX(seen_at) AS seen_at FROM br_trigger_seen WHERE ${items} AND seen_at < $3`, [this.tenant, workflow, began]);
      // Never more than half of the time an item has, or the first answer after a long gap would use it all up.
      const counted = Math.min(DAY_MS, Math.floor(olderThanMs / 2));
      const gap = seen?.seen_at == null ? 0 : began - Number(seen.seen_at) - counted;
      if (gap > 0) await sql.exec(`UPDATE br_trigger_seen SET seen_at = seen_at + $4 WHERE ${items} AND seen_at < $3`, [this.tenant, workflow, began, gap]);
      await sql.exec(`DELETE FROM br_trigger_seen WHERE ${items} AND seen_at < $3`, [this.tenant, workflow, began - olderThanMs]);
    });
  }

  /**
   * Deletes finished runs, their journal and decided run approvals, and traces no version
   * refers to. Versions, verifications and version approvals are the audit trail: kept. So is what a poll has seen:
   * see `forgetUnlisted`.
   */
  async prune(olderThanDays: number): Promise<{ runs: number; steps: number; traces: number }> {
    const cutoff = Date.now() - olderThanDays * 86_400_000;
    const old = `SELECT id FROM br_runs WHERE tenant_id = $1 AND status IN ('completed', 'failed') AND ended_at < $2`;
    return this.db.tx(async (sql) => {
      const args = [this.tenant, cutoff];
      const steps = await sql.exec(`DELETE FROM br_steps WHERE tenant_id = $1 AND run_id IN (${old})`, args);
      await sql.exec(`DELETE FROM br_agent_calls WHERE tenant_id = $1 AND run_id IN (${old})`, args);
      await sql.exec(`DELETE FROM br_approvals WHERE tenant_id = $1 AND run_id IN (${old})`, args);
      const runs = await sql.exec(`DELETE FROM br_runs WHERE tenant_id = $1 AND status IN ('completed', 'failed') AND ended_at < $2`, args);
      const traces = await sql.exec(
        `DELETE FROM br_traces WHERE tenant_id = $1 AND created_at < $2
           AND id NOT IN (SELECT trace_id FROM br_versions WHERE tenant_id = $1 AND trace_id IS NOT NULL)
           AND id NOT IN (SELECT trace_id FROM br_workflow_traces WHERE tenant_id = $1)
           AND NOT EXISTS (SELECT 1 FROM br_versions v WHERE v.tenant_id = $1 AND v.trace_ids LIKE '%"' || br_traces.id || '"%')`, args);
      return { runs, steps, traces };
    });
  }

  /**
   * Erasure, for a platform's tenant who leaves: every row of this tenant, in every table, versions included.
   * Versions refuse deletes except inside this transaction, and only for this tenant.
   */
  async erase(): Promise<Record<string, number>> {
    const { SCHEMA } = await import("./db/schema.js");
    const tables = SCHEMA.flatMap((statement) => /^CREATE TABLE IF NOT EXISTS (br_\w+)/.exec(statement)?.[1] ?? []).filter((table) => table !== "br_schema" && table !== "br_erasing");
    return this.db.tx(async (sql) => {
      if (this.db.dialect === "postgres") await sql.query(`SELECT set_config('byrote.erase_tenant', $1, true)`, [this.tenant]);
      else await sql.exec(`INSERT INTO br_erasing (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING`, [this.tenant]);
      const removed: Record<string, number> = {};
      for (const table of tables) removed[table] = await sql.exec(`DELETE FROM ${table} WHERE tenant_id = $1`, [this.tenant]);
      if (this.db.dialect === "sqlite") await sql.exec(`DELETE FROM br_erasing WHERE tenant_id = $1`, [this.tenant]);
      return removed;
    });
  }

  // ── platform: tenant settings, recordings, jobs, events ───────────────────

  async getSettings<T = Json>(): Promise<T | null> {
    const [row] = await this.db.query(`SELECT config FROM br_tenants WHERE tenant_id = $1`, [this.tenant]);
    return row ? dec<T>(row.config) : null;
  }

  async putSettings(config: Json): Promise<void> {
    const now = Date.now();
    await this.db.exec(
      `INSERT INTO br_tenants (tenant_id, config, created_at, updated_at) VALUES ($1, $2, $3, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`,
      [this.tenant, enc(config), now],
    );
  }

  /** Compare and set: of two changes at once, the second starts again from what the first stored, so neither is lost. */
  async changeSettings<T = Json>(change: (stored: T | null) => T | Promise<T>): Promise<void> {
    for (;;) {
      const [row] = await this.db.query(`SELECT config FROM br_tenants WHERE tenant_id = $1`, [this.tenant]);
      const args = [this.tenant, enc(await change(row ? dec<T>(row.config) : null)), Date.now()];
      const changed = row
        ? await this.db.exec(`UPDATE br_tenants SET config = $2, updated_at = $3 WHERE tenant_id = $1 AND config = $4`, [...args, row.config!])
        : await this.db.exec(`INSERT INTO br_tenants (tenant_id, config, created_at, updated_at) VALUES ($1, $2, $3, $3) ON CONFLICT (tenant_id) DO NOTHING`, args);
      if (changed) return;
    }
  }

  async openRecording(draft: RecordingBody): Promise<void> {
    await this.db.exec(`INSERT INTO br_recordings (tenant_id, id, name, status, body, created_at) VALUES ($1, $2, $3, 'open', $4, $5)`, [
      this.tenant, draft.id, draft.name, enc(draft), draft.startedAt,
    ]);
  }

  async getRecording(id: string): Promise<{ status: string; draft: RecordingBody } | null> {
    const [row] = await this.db.query(`SELECT status, body FROM br_recordings WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
    return row ? { status: String(row.status), draft: dec<RecordingBody>(row.body) } : null;
  }

  /** Changes an open recording under a row lock, so calls posted at once all land. */
  async updateRecording(id: string, change: (draft: RecordingBody) => { status: "open" | "stopped" | "refused"; draft: RecordingBody }): Promise<{ status: string; draft: RecordingBody } | null> {
    return this.db.tx(async (sql) => {
      await sql.exec(`UPDATE br_recordings SET status = status WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
      const [row] = await sql.query(`SELECT status, body FROM br_recordings WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
      if (!row) return null;
      if (row.status !== "open") return { status: String(row.status), draft: dec<RecordingBody>(row.body) };
      const next = change(dec<RecordingBody>(row.body));
      await sql.exec(`UPDATE br_recordings SET status = $3, body = $4 WHERE tenant_id = $1 AND id = $2`, [this.tenant, id, next.status, enc(next.draft)]);
      return next;
    });
  }

  // A code-first draft waits in the same table as a platform's open recordings, under statuses of its own
  // (held, sending, sent, failed, refused), so the recording routes never take one for theirs.
  async holdDraft(id: string, draft: CodeFirstDraft): Promise<void> {
    const body: DraftRow = { kind: "code-first", draft, outcome: null, journal: [], lease: null };
    await this.db.exec(`INSERT INTO br_recordings (tenant_id, id, name, status, body, created_at) VALUES ($1, $2, $3, 'held', $4, $5)`, [
      this.tenant, id, draft.name, enc(body), Date.now(),
    ]);
  }

  async getDraft(id: string): Promise<({ status: string } & DraftRow) | null> {
    const [row] = await this.db.query(`SELECT status, body FROM br_recordings WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
    const body = row ? dec<Partial<DraftRow>>(row.body) : null;
    if (body?.kind !== "code-first") return null;
    const status = String(row!.status);
    return { status, ...(waits(status) ? draftRow(body) : cleanDraft(draftRow(body))) };
  }

  /**
   * Changes a draft under a row lock, only from status `from` (or one of them) and, while it is sending, only for the
   * sender that holds its lease. False when the draft was not there in that state: two callers cannot both act on it.
   */
  async changeDraft(id: string, from: string | string[], change: (row: DraftRow, status: string) => { status: string; row: DraftRow } | null, holder?: string): Promise<boolean> {
    return this.db.tx(async (sql) => {
      await sql.exec(`UPDATE br_recordings SET status = status WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
      const [row] = await sql.query(`SELECT status, body FROM br_recordings WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
      if (!row || ![from].flat().includes(String(row.status))) return false;
      const body = dec<Partial<DraftRow>>(row.body);
      if (body.kind !== "code-first") return false;
      const current = draftRow(body);
      if (holder !== undefined && current.lease?.holder !== holder) return false;
      const next = change(current, String(row.status));
      if (!next) return false;
      await sql.exec(`UPDATE br_recordings SET status = $3, body = $4 WHERE tenant_id = $1 AND id = $2`, [this.tenant, id, next.status, enc(waits(next.status) ? next.row : cleanDraft(next.row))]);
      return true;
    });
  }

  /**
   * A draft still sending after its sender's lease ran out has no live sender: it becomes failed, never sent again.
   * One that was still waiting for its slot has sent nothing, so it is held again. If that sender lives after all, it
   * no longer holds the draft, and finds that out before its first write.
   */
  async expireSending(now: number, outcome: (row: DraftRow) => Json): Promise<string[]> {
    const rows = await this.db.query(`SELECT id, body FROM br_recordings WHERE tenant_id = $1 AND status = 'sending'`, [this.tenant]);
    const expired: string[] = [];
    for (const row of rows) {
      const body = draftRow(dec<Partial<DraftRow>>(row.body));
      if (body.kind !== "code-first" || !body.lease || body.lease.until >= now) continue;
      const holder = body.lease.holder;
      const changed = await this.changeDraft(String(row.id), "sending", (current) => {
        if (!current.lease || current.lease.until >= now) return null;
        if (current.lease.waiting) return { status: "held", row: { ...current, outcome: null, lease: null } };
        return { status: "failed", row: { ...current, outcome: outcome(current), lease: null } };
      }, holder);
      if (changed) expired.push(String(row.id));
    }
    return expired;
  }

  /** `waiting`: the job is in line for a slot, and `beginJob` says when it has one. */
  async createJob(kind: string, request: Json, waiting = false): Promise<string> {
    const id = newId("job");
    await this.db.exec(`INSERT INTO br_jobs (tenant_id, id, kind, status, request, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
      this.tenant, id, kind, waiting ? "waiting" : "running", enc(request), Date.now(),
    ]);
    return id;
  }

  async beginJob(id: string): Promise<void> {
    await this.db.exec(`UPDATE br_jobs SET status = 'running' WHERE tenant_id = $1 AND id = $2 AND status = 'waiting'`, [this.tenant, id]);
  }

  async finishJob(id: string, outcome: { result: Json } | { error: SerializedError }): Promise<void> {
    const ok = "result" in outcome;
    await this.db.exec(`UPDATE br_jobs SET status = $3, result = $4, error = $5, ended_at = $6 WHERE tenant_id = $1 AND id = $2`, [
      this.tenant, id, ok ? "succeeded" : "failed", ok ? enc(outcome.result) : null, ok ? null : enc(outcome.error), Date.now(),
    ]);
  }

  async getJob(id: string): Promise<{ id: string; kind: string; status: string; result: Json; error: SerializedError | null; createdAt: number; endedAt: number | null } | null> {
    const [row] = await this.db.query(`SELECT * FROM br_jobs WHERE tenant_id = $1 AND id = $2`, [this.tenant, id]);
    return row ? {
      id: String(row.id), kind: String(row.kind), status: String(row.status), result: dec(row.result), error: dec(row.error),
      createdAt: Number(row.created_at), endedAt: row.ended_at == null ? null : Number(row.ended_at),
    } : null;
  }

  /** Jobs run, and wait, in the process that took them. One that had not ended when its process died never will. */
  async abandonJobs(before: number): Promise<number> {
    return this.db.exec(`UPDATE br_jobs SET status = 'failed', error = $3, ended_at = $2 WHERE tenant_id = $1 AND status IN ('running', 'waiting') AND created_at < $2`, [
      this.tenant, before, enc({ code: "STATE", message: "the server restarted before this job had ended: start it again" }),
    ]);
  }

  private async emit(sql: Sql, event: string, body: Json): Promise<void> {
    const now = Date.now();
    await sql.exec(`INSERT INTO br_outbox (tenant_id, id, event, body, next_at, created_at) VALUES ($1, $2, $3, $4, $5, $5)`, [
      this.tenant, newId("evt"), event, enc(body), now,
    ]);
  }

  async enqueueEvent(event: string, body: Json): Promise<string> {
    const id = newId("evt");
    const now = Date.now();
    await this.db.exec(`INSERT INTO br_outbox (tenant_id, id, event, body, next_at, created_at) VALUES ($1, $2, $3, $4, $5, $5)`, [
      this.tenant, id, event, enc(body), now,
    ]);
    return id;
  }

  async dueEvents(limit = 20): Promise<{ id: string; event: string; body: Json; attempts: number }[]> {
    const rows = await this.db.query(
      `SELECT id, event, body, attempts FROM br_outbox WHERE tenant_id = $1 AND delivered_at IS NULL AND next_at <= $2 ORDER BY created_at, id LIMIT ${Math.trunc(limit)}`,
      [this.tenant, Date.now()],
    );
    return rows.map((row) => ({ id: String(row.id), event: String(row.event), body: dec<Json>(row.body), attempts: Number(row.attempts) }));
  }

  async settleEvent(id: string, delivered: boolean, attempts: number): Promise<void> {
    if (delivered) await this.db.exec(`UPDATE br_outbox SET delivered_at = $3, attempts = $4 WHERE tenant_id = $1 AND id = $2`, [this.tenant, id, Date.now(), attempts]);
    // Backs off to an hour between tries, and keeps trying: an event is only dropped by retention.
    else await this.db.exec(`UPDATE br_outbox SET attempts = $3, next_at = $4 WHERE tenant_id = $1 AND id = $2`, [this.tenant, id, attempts, Date.now() + Math.min(2 ** attempts * 1000, 3_600_000)]);
  }

  /**
   * The platform's tenants. The one statement that does not filter on one tenant: it reads tenant ids and
   * nothing else, so a process serving many tenants knows whose triggers to fire after a restart.
   */
  static async tenants(db: Db): Promise<string[]> {
    return (await db.query(`SELECT tenant_id FROM br_tenants WHERE tenant_id <> '*' ORDER BY tenant_id`)).map((row) => String(row.tenant_id));
  }

  private where(filter: Record<string, SqlValue | undefined>): { where: string; params: SqlValue[] } {
    const params: SqlValue[] = [this.tenant];
    const clauses = ["tenant_id = $1"];
    for (const [column, value] of Object.entries(filter)) {
      if (value === undefined) continue;
      params.push(value);
      clauses.push(`${column} = $${params.length}`);
    }
    return { where: `WHERE ${clauses.join(" AND ")}`, params };
  }
}

const toRun = (row: Row): Run => ({
  id: String(row.id),
  workflow: String(row.workflow),
  version: Number(row.version),
  status: row.status as RunStatus,
  trigger: String(row.trigger_kind),
  input: dec(row.input),
  output: dec(row.output),
  error: dec(row.error),
  now: Number(row.script_now),
  createdAt: Number(row.created_at),
  startedAt: row.started_at as number | null,
  endedAt: row.ended_at as number | null,
  activeMs: Number(row.active_ms),
  processMs: row.process_ms === null || row.process_ms === undefined ? null : Number(row.process_ms),
  actor: row.actor == null ? null : String(row.actor),
  attempts: Number(row.attempts),
  fallback: dec(row.fallback ?? null),
});

const toAgentCall = (row: Row): AgentCall => ({
  runId: String(row.run_id),
  seq: Number(row.seq),
  n: Number(row.n),
  tool: String(row.tool),
  sig: String(row.sig),
  effect: row.effect as AgentCall["effect"],
  status: row.status as AgentCall["status"],
  input: dec(row.input),
  output: dec(row.output),
  error: dec(row.error),
  startedAt: Number(row.started_at),
  endedAt: row.ended_at as number | null,
  approvalId: (row.approval_id as string | null) ?? null,
  key: (row.sent_key as string | null) ?? null,
});

const toStep = (row: Row): Step => ({
  runId: String(row.run_id),
  seq: Number(row.seq),
  kind: row.kind as Step["kind"],
  name: String(row.name),
  sig: String(row.sig),
  effect: row.effect as Step["effect"],
  status: row.status as Step["status"],
  input: dec(row.input),
  output: dec(row.output),
  error: dec(row.error),
  approvalId: row.approval_id as string | null,
  startedAt: Number(row.started_at),
  endedAt: row.ended_at as number | null,
  inputTokens: Number(row.input_tokens),
  outputTokens: Number(row.output_tokens),
  costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
  key: (row.sent_key as string | null) ?? null,
});

const toApproval = (row: Row): Approval => ({
  id: String(row.id),
  kind: row.kind as ApprovalKind,
  workflow: String(row.workflow),
  version: Number(row.version),
  runId: row.run_id as string | null,
  seq: row.seq as number | null,
  sig: String(row.sig),
  title: String(row.title),
  details: dec(row.details),
  status: row.status as Approval["status"],
  decidedBy: row.decided_by as string | null,
  note: row.note as string | null,
  response: dec(row.response),
  createdAt: Number(row.created_at),
  decidedAt: row.decided_at as number | null,
});

const toInvestigation = (row: Row): Investigation => ({
  id: String(row.id),
  workflow: String(row.workflow),
  step: String(row.step),
  errorCode: String(row.error_code),
  status: row.status as Investigation["status"],
  count: Number(row.occurrences),
  firstRunId: String(row.first_run_id),
  lastRunId: String(row.last_run_id),
  lastVersion: Number(row.last_version),
  message: String(row.message),
  proposedVersion: row.proposed_version as number | null,
  firstSeen: Number(row.first_seen),
  lastSeen: Number(row.last_seen),
});
