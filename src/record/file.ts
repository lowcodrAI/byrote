import { redact } from "../canonical.js";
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

/** A recording's file names this folder in `$schema`, whichever version it is. */
const RECORDING_ADDRESS = /\/protocol\/recording\/v\d+\.json$/;

/**
 * The recording in a file, or null when the text is something else: a session file is one JSON object per line.
 * A file with no version was written before files had one, and is read as version 1. Another version is refused,
 * and so is a version 1 file with a field of the wrong kind: verification builds its fixtures from this, so a
 * field read the wrong way would be a wrong fixture.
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
  const problem = validate(RECORDING_V1, { ...trace, version });
  if (problem) throw new ByroteError("IMPORT_REFUSED", `this file is not a version ${RECORDING_VERSION} recording: ${problem.slice(0, 600)}. protocol/recording in the byrote repository describes the format`);
  return trace as Trace;
}

/**
 * A recording from a file, as a recording made here would be stored: credentials taken out of what the tools
 * were sent and what they answered. The file may come from a tool that redacts differently, or not at all.
 */
export function redactRecording(trace: Trace): Trace {
  return {
    ...trace, task: redact(trace.task), finalText: redact(trace.finalText),
    calls: trace.calls.map((call) => ({
      ...call, args: redact(call.args),
      ...(call.output !== undefined ? { output: redact(call.output) } : {}),
      ...(call.error !== undefined ? { error: redact(call.error) } : {}),
    })),
    ...(trace.run ? { run: { ...trace.run, input: redact(trace.run.input) } } : {}),
  };
}
