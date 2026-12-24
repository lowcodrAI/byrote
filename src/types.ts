import type { SerializedError } from "./errors.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonSchema = { [key: string]: unknown };

/** What a tool does to the world. Anything not provably a read is a write. */
export type Effect = "read" | "write";
export type PolicyEffect = "allow" | "ask" | "deny";

export interface ArgMatcher {
  equals?: Json;
  in?: Json[];
  matches?: string;
  lt?: number;
  lte?: number;
  gt?: number;
  gte?: number;
  not?: ArgMatcher;
}

export interface PolicyRule {
  /** Glob over `server.tool`, e.g. `sheets.append_*` or `*`. */
  tool: string;
  effect: PolicyEffect;
  /** Dotted path into the arguments → literal or matcher. All must match. */
  args?: Record<string, Json | ArgMatcher>;
  reason?: string;
}

export interface Policy {
  rules: PolicyRule[];
  /** Applied when no rule matches. Reads default to allow, writes to ask. */
  defaults?: { read?: PolicyEffect; write?: PolicyEffect };
}

export interface ToolDef {
  /** `server.tool` */
  name: string;
  server: string;
  tool: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  effect: Effect;
  /** Safe to repeat with the same idempotency key after an ambiguous failure. */
  idempotent: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface TraceCall {
  seq: number;
  tool: string;
  effect: Effect;
  args: Json;
  output?: Json;
  error?: string;
  startedAt: number;
  durationMs: number;
}

/** One recorded agent run: the real inputs and outputs, with timing and cost. */
export interface Trace {
  id: string;
  name: string;
  task: string;
  source: string;
  model: string;
  startedAt: number;
  durationMs: number;
  usage: Usage;
  costUsd: number | null;
  turns: number;
  calls: TraceCall[];
  tools: ToolDef[];
  finalText: string;
  /**
   * Set on a recording made from a run, by a repair: what that run read and wrote, with its input and clock.
   * Every later version replays it. A run that failed shows only the start of the job, so its writes must be
   * made, and more may follow; a run an agent finished shows all of it.
   */
  run?: { id: string; input: Json; completedBy: "agent" | null };
}

export type Trigger =
  | { type: "manual" }
  | { type: "cron"; schedule: string; timezone?: string; /** `false`: a time that passed while no worker was running is let go. */ catchUp?: boolean }
  | { type: "webhook"; path: string; secretEnv: string }
  | { type: "poll"; tool: string; args?: Json; everySeconds: number; itemsPath?: string; idPath: string; /** What is listed when the trigger is set starts no run: only what comes after it does. */ skipExisting?: boolean };

export interface Limits {
  wallMs: number;
  memoryMb: number;
  maxToolCalls: number;
}

/** A tool as pinned into a version: the script is bound to these schemas. */
export interface PinnedTool {
  name: string;
  effect: Effect;
  idempotent: boolean;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  /** Hash of the server's input schema at compile time; a mismatch is drift. */
  schemaHash: string;
}

export interface Envelope {
  name: string;
  /** What it does, in the words of the task it was recorded from. */
  description?: string;
  trigger: Trigger;
  inputSchema: JsonSchema;
  permissions: PinnedTool[];
  policy: PolicyRule[];
  limits: Limits;
}

export interface WorkflowVersion {
  workflow: string;
  version: number;
  hash: string;
  source: string;
  js: string;
  envelope: Envelope;
  /** The first recording. */
  traceId: string | null;
  /** Every recording this version was compiled and verified against, the first one first. */
  traceIds: string[];
  parentVersion: number | null;
  generatedBy: string;
  createdAt: number;
}

export type RunStatus = "pending" | "running" | "waiting" | "completed" | "failed";

export interface Run {
  id: string;
  workflow: string;
  version: number;
  status: RunStatus;
  trigger: string;
  input: Json;
  output: Json | null;
  error: SerializedError | null;
  /** The clock the script sees. Fixed at creation so every replay agrees. */
  now: number;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  activeMs: number;
  /** From the launch of the process that started the run to its end, when that process waited for it. Null otherwise. */
  processMs: number | null;
  attempts: number;
  /** The platform's end user the run acts for. byrote passes it to the platform and never checks it. */
  actor: string | null;
  /** Set when the script failed and an agent finished the run instead (`onFailure: "agent"`). */
  fallback: RunFallback | null;
}

export interface RunFallback {
  by: "agent";
  /** Why the script stopped. An investigation is open for it. */
  failure: SerializedError;
  /** The journal step the agent ran as. */
  seq: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

/** What a run does when its script fails: fail, or let an agent finish it. */
export type OnFailure = "fail" | "agent";

/** One tool call an agent made inside a step. `n` is its place among the step's calls. */
export interface AgentCall {
  runId: string;
  seq: number;
  n: number;
  tool: string;
  sig: string;
  effect: Effect;
  status: "intent" | "done" | "error";
  input: Json;
  output: Json | null;
  error: SerializedError | null;
  startedAt: number;
  endedAt: number | null;
  /** The question a person answered about this call. */
  approvalId: string | null;
  key: string | null;
}

export type StepKind = "tool" | "llm" | "approval" | "agent";
export type StepStatus = "waiting" | "intent" | "in_doubt" | "done" | "error";

export interface Step {
  runId: string;
  seq: number;
  kind: StepKind;
  name: string;
  sig: string;
  effect: Effect;
  status: StepStatus;
  input: Json;
  output: Json | null;
  error: SerializedError | null;
  approvalId: string | null;
  /** The idempotency key this write left with. Null for a read, and for a write of 0.3.1 or earlier. */
  key: string | null;
  startedAt: number;
  endedAt: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

/** One time a run sent, or was about to send, one exact write. `n` is null for its script, else the call's place in an agent step. */
export interface Attempt {
  seq: number;
  n: number | null;
  status: StepStatus;
  error: SerializedError | null;
  /** The step it belongs to has failed. */
  stepFailed: boolean;
  /** What a person answered, when asked whether the write had happened. */
  answer: ApprovalStatus | null;
  key: string | null;
}

export type ApprovalKind = "version" | "tool" | "step" | "in_doubt";
export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface Approval {
  id: string;
  kind: ApprovalKind;
  workflow: string;
  version: number;
  runId: string | null;
  seq: number | null;
  /** Signature of the exact call (or bundle hash) that was shown to the person. */
  sig: string;
  title: string;
  details: Json;
  status: ApprovalStatus;
  decidedBy: string | null;
  note: string | null;
  response: Json | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface Investigation {
  id: string;
  workflow: string;
  step: string;
  errorCode: string;
  status: "open" | "proposed" | "resolved" | "dismissed";
  count: number;
  firstRunId: string;
  lastRunId: string;
  lastVersion: number;
  message: string;
  proposedVersion: number | null;
  firstSeen: number;
  lastSeen: number;
}

export interface CheckResult {
  id: string;
  title: string;
  status: "pass" | "fail" | "warn" | "skip";
  detail?: string;
}

export interface VerificationReport {
  status: "passed" | "failed";
  hash: string;
  driver: string;
  checks: CheckResult[];
  /** Writes the workflow would perform, as simulated. Shown to the approver. */
  writes: { tool: string; args: Json; decision: PolicyEffect }[];
  llmCostUsd: number;
  durationMs: number;
  /**
   * How much of the workflow the recordings exercise. A path is the order of tools a replay called, with
   * repeats of one tool in a row counted once: two recordings that loop over 3 and 40 items share a path.
   */
  coverage?: { recordings: number; paths: number };
}
