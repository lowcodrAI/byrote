import { canonical, letters, MARK, mapText } from "../canonical.js";
import { ByroteError } from "../errors.js";
import type { Json, Trace, TraceCall } from "../types.js";

export interface SimulatedWrite {
  tool: string;
  args: Json;
}

/**
 * The recording as a tool server. Reads return what the real tool returned; writes are
 * kept in a list and go nowhere. Built by this code from the trace, never by a model.
 */
export class Tape {
  readonly writes: SimulatedWrite[] = [];
  readonly sequence: string[] = [];
  private readonly queues = new Map<string, TraceCall[]>();

  constructor(private readonly calls: TraceCall[]) {
    for (const call of calls) {
      if (call.error !== undefined) continue;
      const key = `${call.tool}\n${canonical(call.args)}`;
      this.queues.set(key, [...(this.queues.get(key) ?? []), call]);
    }
  }

  play(tool: string, args: Json, effect: "read" | "write"): Json {
    const key = `${tool}\n${canonical(args)}`;
    this.sequence.push(key);
    if (effect === "write") this.writes.push({ tool, args });
    const queue = this.queues.get(key);
    // The last matching answer stays available: a script may legitimately read twice.
    const match = queue && queue.length > 1 ? queue.shift() : queue?.[0];
    if (match) return match.output ?? null;
    const sameTool = this.calls.filter((call) => call.tool === tool && call.error === undefined);
    if (effect === "write") return sameTool.at(-1)?.output ?? null;
    throw new ByroteError(
      "UNRECORDED_CALL",
      `${tool} was called with ${canonical(args)}, which is not in the recording. Recorded: ${sameTool.map((call) => canonical(call.args)).join(" ; ") || "no calls"}`,
    );
  }
}

const STAND_IN = /byrote-secret(?:-([A-Z]+))?-in-[A-Z]+/g;

/**
 * The recording with a made-up secret at each mark. A script that carries a secret from a read to a write carries this
 * one too, and a script that has the mark in its own text is found out. Two recordings may use one letter for
 * different secrets, so the made-up ones say which recording they are from.
 */
export function withStandIns(trace: Trace, index: number): Trace {
  const swap = <T>(value: T): T => mapText(value, (text) => text.replace(MARK, (_, letter?: string) => `byrote-secret${letter ? `-${letter}` : ""}-in-${letters(index)}`));
  return { ...trace, calls: swap(trace.calls), ...(trace.run ? { run: { ...trace.run, input: swap(trace.run.input) } } : {}) };
}

/** A tool's schema may ask for more of a secret than a made-up one has: a prefix, a length. The tool took the real one. */
export const isStandIn = (value: unknown): boolean => typeof value === "string" && value.search(STAND_IN) >= 0;

/** Back to the marks, for what a person or a model reads. */
export const withMarks = <T>(value: T): T => mapText(value, (text) => text.replace(STAND_IN, (_, letter?: string) => (letter ? `[redacted ${letter}]` : "[redacted]")));

/** Every successful write the agent made: the expected result, straight from the trace. */
export const recordedWrites = (trace: Trace): SimulatedWrite[] =>
  trace.calls.filter((call) => call.effect === "write" && call.error === undefined).map(({ tool, args }) => ({ tool, args }));

export interface Leaf {
  path: string;
  value: string | number | boolean | null;
}

export function leaves(value: Json, path = ""): Leaf[] {
  if (value !== null && typeof value === "object") {
    const entries = Array.isArray(value) ? value.map((item, i) => [String(i), item] as const) : Object.entries(value);
    return entries.flatMap(([key, item]) => leaves(item, path ? `${path}.${key}` : key));
  }
  return [{ path, value }];
}

/** A sentence, as opposed to an id, a date, a label or a code. */
export const isProse = (value: unknown): value is string => typeof value === "string" && value.trim().split(/\s+/).length >= 6;

export interface WriteDiff {
  /** Differences that fail verification. */
  mismatches: string[];
  /** Prose that differs but states the same facts: shown to the approver. */
  reworded: string[];
}

/**
 * Compares simulated writes with recorded ones. Structure and values must be identical.
 * Free prose may be worded differently, but must carry the same numbers.
 */
export function diffWrites(expected: SimulatedWrite[], actual: SimulatedWrite[]): WriteDiff {
  const mismatches: string[] = [];
  const reworded: string[] = [];
  const tools = new Set([...expected, ...actual].map((write) => write.tool));
  for (const tool of tools) {
    const want = expected.filter((write) => write.tool === tool);
    const got = actual.filter((write) => write.tool === tool);
    if (want.length !== got.length) {
      mismatches.push(`${tool}: the agent made ${want.length} write(s), the script made ${got.length}`);
      continue;
    }
    // Exact matches first, so a different order of independent writes is not a difference.
    const left = [...got];
    const unmatched = want.filter((write) => {
      const index = left.findIndex((candidate) => canonical(candidate.args) === canonical(write.args));
      if (index === -1) return true;
      left.splice(index, 1);
      return false;
    });
    unmatched.forEach((write, i) => compare(tool, write.args, left[i]!.args, mismatches, reworded));
  }
  return { mismatches, reworded };
}

/**
 * For a recording made from a run: every write the run made must be made again, in substance.
 * More writes may follow, since a failed run shows only the start of the job.
 */
export function coverWrites(expected: SimulatedWrite[], actual: SimulatedWrite[]): WriteDiff {
  const mismatches: string[] = [];
  const reworded: string[] = [];
  const left = [...actual];
  const unmatched = expected.filter((write) => {
    const index = left.findIndex((candidate) => candidate.tool === write.tool && canonical(candidate.args) === canonical(write.args));
    if (index === -1) return true;
    left.splice(index, 1);
    return false;
  });
  for (const write of unmatched) {
    const index = left.findIndex((candidate) => candidate.tool === write.tool);
    if (index === -1) {
      mismatches.push(`${write.tool}: the run wrote ${canonical(write.args).slice(0, 300)}, and the script makes no such write`);
      continue;
    }
    compare(write.tool, write.args, left[index]!.args, mismatches, reworded);
    left.splice(index, 1);
  }
  return { mismatches, reworded };
}

/** The order of tools a replay called, repeats in a row counted once. */
export function pathOf(sequence: string[]): string {
  const tools = sequence.map((key) => key.slice(0, key.indexOf("\n")));
  return tools.filter((tool, i) => tool !== tools[i - 1]).join(" > ");
}

function compare(tool: string, want: Json, got: Json, mismatches: string[], reworded: string[]): void {
  const a = new Map(leaves(want).map((leaf) => [leaf.path, leaf.value]));
  const b = new Map(leaves(got).map((leaf) => [leaf.path, leaf.value]));
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(path);
    const y = b.get(path);
    if (x === y) continue;
    if (isProse(x) && isProse(y)) {
      const missing = numbersIn(x).filter((n) => !numbersIn(y).includes(n));
      if (missing.length === 0) reworded.push(`${tool} ${path}: ${JSON.stringify(x)} → ${JSON.stringify(y)}`);
      else mismatches.push(`${tool} ${path}: the recorded text states ${missing.join(", ")}; the script's text does not: ${JSON.stringify(y)}. Recorded: ${JSON.stringify(x)}`);
      continue;
    }
    mismatches.push(`${tool} ${path || "(args)"}: recorded ${JSON.stringify(x) ?? "nothing"}, script wrote ${JSON.stringify(y) ?? "nothing"}`);
  }
}

const numbersIn = (text: string): string[] => (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, ""));

export interface Mutation {
  calls: TraceCall[];
  /** Numbers that travel from a read into a write, as they are or between cents and units. A real computation must move them. */
  flowing: { tool: string; path: string; before: number }[];
}

/**
 * Re-records history with different numbers. If a script still writes the old ones, it
 * copied them from the recording. Numbers used as read arguments stay, so the tape still matches.
 */
export function mutate(trace: Trace): Mutation | null {
  const ok = trace.calls.filter((call) => call.error === undefined);
  const keys = new Set(ok.filter((call) => call.effect === "read").flatMap((call) => leaves(call.args).map((leaf) => leaf.value)));
  const mutable = (value: unknown): value is number => typeof value === "number" && Math.abs(value) >= 10 && !keys.has(value);
  const seen = new Set<number>();
  const shift = (value: Json): Json => {
    if (mutable(value)) {
      seen.add(value);
      return value + 7;
    }
    if (Array.isArray(value)) return value.map(shift);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shift(v)]));
    return value;
  };
  const calls = trace.calls.map((call) => (call.effect === "read" && call.error === undefined ? { ...call, output: shift(call.output ?? null) } : call));
  if (seen.size === 0) return null;
  // The same figure may arrive as cents and leave as euros, so a factor of 100 still counts as travelling.
  const came = (value: number) => seen.has(value) || seen.has(Math.round(value * 100)) || seen.has(value / 100);
  const flowing = recordedWrites(trace).flatMap((write) =>
    leaves(write.args).flatMap((leaf) => (typeof leaf.value === "number" && came(leaf.value) ? [{ tool: write.tool, path: leaf.path, before: leaf.value }] : [])),
  );
  return { calls, flowing };
}
