import { ByroteError } from "../errors.js";
import type { Trace } from "../types.js";

/** The version of the file `byrote export` writes. Within a version fields are only added; a change that would break a reader gets a new number. */
export const RECORDING_VERSION = 1;
export const RECORDING_SCHEMA = "https://raw.githubusercontent.com/lowcodrAI/byrote/main/protocol/recording/v1.json";

export type RecordingFile = { $schema: string; version: number } & Trace;

export function toRecordingFile(trace: Trace): RecordingFile {
  return { $schema: RECORDING_SCHEMA, version: RECORDING_VERSION, ...trace };
}

/**
 * The recording in a file, or null when the text is something else: a session file is one JSON object per line.
 * A file with no version was written before files had one, and is read as version 1. Another version is refused:
 * verification builds its fixtures from this, so a field read the wrong way would be a wrong fixture.
 */
export function readRecordingFile(text: string): Trace | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { $schema: _schema, version = RECORDING_VERSION, ...trace } = value as Partial<RecordingFile>;
  if (!Array.isArray(trace.calls) || typeof trace.name !== "string") return null;
  if (version !== RECORDING_VERSION) {
    throw new ByroteError("IMPORT_REFUSED", `this recording is version ${JSON.stringify(version)}, and this byrote reads version ${RECORDING_VERSION}. Export it again with a byrote that writes version ${RECORDING_VERSION}, or update this one.`);
  }
  return trace as Trace;
}
