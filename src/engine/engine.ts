/** Runs one named piece of work durably. On replay a finished step returns its recorded result. */
export type DurableStep = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

/**
 * Executes a run from the top until it finishes or parks on an approval. Finished steps
 * come back from the journal; the rest happen now.
 */
export type Attempt = (runId: string, step: DurableStep) => Promise<string>;

/**
 * What byrote needs from a durable execution engine: get an attempt executed, at least
 * once, even if this process dies. DBOS Transact (Postgres) and the built-in SQLite engine
 * implement it; Temporal or Restate could. A parked run holds no process and no memory:
 * waking it is simply another dispatch.
 */
export interface DurableEngine {
  readonly name: string;
  launch(attempt: Attempt): Promise<void>;
  /** Returns once the attempt is durably scheduled. Idempotent per run and key. */
  dispatch(runId: string, key: string): Promise<void>;
  /** Drops the engine's own records of attempts started before this time, if it keeps any. */
  prune?(before: number): Promise<void>;
  /** Drops every record the engine keeps for this tenant, finished or not. */
  erase?(): Promise<void>;
  /** Waits for attempts running in this process. */
  close(): Promise<void>;
}
