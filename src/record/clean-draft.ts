import { mapText, UNNAMED } from "../canonical.js";
import type { DraftRow } from "../store.js";
import type { Json } from "../types.js";
import { Cleaner, fields, orElse } from "./clean.js";

/**
 * A code-first draft that is over, without its secrets: its writes needed them until they were sent, and nothing sends
 * them after that. Its module stays as it was, since a person reads there what ran, and so do the names of the tools.
 * If its secrets cannot be told from the rest, none of its values stay: a draft must be able to end.
 */
export const cleanDraft = (row: DraftRow): DraftRow => orElse(() => {
  const clean = new Cleaner(row.draft.task, row.draft.steps, row.draft.output, row.outcome, row.journal);
  return ended(row, (value, key) => clean.clean(value, { all: key === "error" }, key));
}, () => ended(row, (value) => mapText(value, () => UNNAMED)));

function ended(row: DraftRow, change: (value: unknown, key: string) => unknown): DraftRow {
  const call = <T extends object>(of: T): T => fields(of, ["tool", "effect", "status"], change);
  const draft = fields(row.draft, ["name", "model", "source", "declarations", "module", "steps"], change);
  const outcome = row.outcome as Record<string, Json> | null;
  return {
    ...row,
    draft: { ...draft, steps: row.draft.steps.map((step) => (step.kind === "read" ? { kind: "read", call: call(step.call) } : { kind: "write", write: call(step.write) })) },
    outcome: outcome && fields(outcome, ["by", "trace_id"], (value, key) => (Array.isArray(value) ? value.map((write: object) => call(write)) : change(value, key))),
    journal: row.journal.map(call),
  };
}
