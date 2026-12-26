import { redactor, redactText } from "../canonical.js";
import { ByroteError } from "../errors.js";
import { validate } from "../schema.js";
import type { Trace } from "../types.js";
import { RECORDING_V1 } from "./schema.js";

/** The version of the file `byrote export` writes. Within a version fields are only added; a change that would break a reader gets a new number. */
export const RECORDING_VERSION = 1;
export const RECORDING_SCHEMA = "https://raw.githubusercontent.com/lowcodrAI/byrote/main/protocol/recording/v1.json";

export type RecordingFile = { $schema: string; version: number } & Trace;

export function toRecordingFile(trace: Trace): RecordingFile {
  // The writer says which version it writes. A field of that name inside a stored recording does not.
  const { $schema: _schema, version: _version, ...rest } = trace as Trace & Partial<RecordingFile>;
  return { $schema: RECORDING_SCHEMA, version: RECORDING_VERSION, ...rest };
}

/** Deeper than any tool answers, and far from where reading a value runs out of stack. */
export const DEEPEST = 200;

export function deeperThan(value: unknown, limit: number): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > limit) return true;
    level = level.flatMap((node) => (node !== null && typeof node === "object" ? Object.values(node) : []));
  }
  return false;
}

/** Characters that move the cursor, break the line or reorder the text. A terminal prints a name as it is. */
const NOT_A_LABEL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

/** The first name in the file that a terminal would not print as written, or null. */
function unprintable(trace: Trace): string | null {
  const labels: [string, unknown][] = [
    ["name", trace.name], ["model", trace.model], ["source", trace.source], ["run.id", trace.run?.id],
    ...trace.tools.flatMap((tool, i): [string, unknown][] => [[`tools.${i}.name`, tool.name], [`tools.${i}.server`, tool.server], [`tools.${i}.tool`, tool.tool]]),
    ...trace.calls.map((call, i): [string, unknown] => [`calls.${i}.tool`, call.tool]),
  ];
  return labels.find(([, label]) => typeof label === "string" && NOT_A_LABEL.test(label))?.[0] ?? null;
}

/** A recording's file names this folder in `$schema`, whichever version it is. */
const RECORDING_ADDRESS = /\/protocol\/recording\/v\d+\.json$/;

/**
 * The recording in a file, or null when the text is something else: a session file is one JSON object per line.
 * A file with no version was written before files had one, and is read as version 1. Another version is refused,
 * and so is a version 1 file with a field of the wrong kind: verification builds its fixtures from this, so a
 * field read the wrong way would be a wrong fixture. A name with a control character in it is refused too: the
 * command line prints names as they are, to the person who approves.
 */
export function readRecordingFile(text: string): Trace | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { $schema, version = RECORDING_VERSION, ...trace } = value as Partial<RecordingFile>;
  const addressed = typeof $schema === "string" && RECORDING_ADDRESS.test($schema);
  // A later version may name its calls differently, so a name with a version number is a recording too.
  const shaped = typeof trace.name === "string" && (Array.isArray(trace.calls) || typeof (value as { version?: unknown }).version === "number");
  if (!addressed && !shaped) return null;
  if (version !== RECORDING_VERSION) {
    throw new ByroteError("IMPORT_REFUSED", `this recording is version ${JSON.stringify(version)}, and this byrote reads version ${RECORDING_VERSION}. Export it again with a byrote that writes version ${RECORDING_VERSION}, or update this one`);
  }
  if (deeperThan(trace, DEEPEST)) throw new ByroteError("IMPORT_REFUSED", `this file nests values more than ${DEEPEST} deep, and is not read`);
  const problem = validate(RECORDING_V1, { ...trace, version });
  if (problem) throw new ByroteError("IMPORT_REFUSED", `this file is not a version ${RECORDING_VERSION} recording: ${problem.slice(0, 600)}. protocol/recording in the byrote repository describes the format`);
  const label = unprintable(trace as Trace);
  if (label) throw new ByroteError("IMPORT_REFUSED", `this file has a control character, or one that reorders text, in ${label}. A name is printed as it is, so the file is not read`);
  return trace as Trace;
}

/**
 * A recording with its credentials taken out. The store does this to every one it takes and every one it gives, so
 * nobody has to remember to. The tools stay as their server sent them: a workflow is pinned to their schemas.
 */
export function cleanRecording(trace: Trace): Trace {
  const { tools, ...rest } = trace;
  return { ...redactor().stored(rest), tools };
}

/**
 * The same for a recording from a file, tools included: the file may come from a tool that redacts differently, or
 * not at all. The tools keep their keys: a schema may name a property `password`.
 */
export const redactRecording = (trace: Trace): Trace => ({ ...cleanRecording(trace), tools: redactText(trace.tools) });
