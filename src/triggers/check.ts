import { Cron } from "croner";
import { ByroteError } from "../errors.js";
import type { Trigger } from "../types.js";

/** A timer holds 2^31 - 1 ms at most. Given more, or NaN, Node sets it to 1 ms: the trigger then fires a thousand times a second. */
export const MAX_POLL_SECONDS = 2_147_483;

const TYPES = ["manual", "cron", "poll", "webhook"];

/**
 * What is wrong with a trigger, or null. One check for every way a trigger comes in: a tenant's config, the trigger
 * route, a compile, a draft that is sent, a file given to the CLI. The worker still guards its own timer and cron
 * job: a version keeps its envelope for good, and one stored before this check may hold anything.
 */
export function triggerProblem(trigger: unknown): string | null {
  if (typeof trigger !== "object" || trigger === null || Array.isArray(trigger)) return "needs a type: manual, cron, poll or webhook";
  const { type, schedule, timezone, catchUp, tool, idPath, everySeconds, skipExisting } = trigger as Record<string, unknown>;
  if (!TYPES.includes(type as string)) return "needs a type: manual, cron, poll or webhook";
  if (type === "cron") {
    if (typeof schedule !== "string") return "needs a schedule";
    if (timezone !== undefined && typeof timezone !== "string") return "needs a timezone that is a name, such as Europe/Paris";
    if (catchUp !== undefined && typeof catchUp !== "boolean") return "needs a catchUp that is true or false";
    try {
      // Read the way the worker will read it, time zone included, and scheduled for nothing.
      new Cron(schedule, timezone === undefined ? {} : { timezone }).nextRun();
    } catch (error) {
      return `has a schedule that cannot be read: ${(error as Error).message}`;
    }
  }
  if (type === "poll") {
    if (typeof tool !== "string" || typeof idPath !== "string") return "needs a tool and an idPath";
    if (typeof everySeconds !== "number" || !Number.isSafeInteger(everySeconds) || everySeconds < 1 || everySeconds > MAX_POLL_SECONDS) {
      return `needs everySeconds, a whole number of seconds from 1 to ${MAX_POLL_SECONDS}`;
    }
    if (skipExisting !== undefined && typeof skipExisting !== "boolean") return "needs a skipExisting that is true or false";
  }
  return null;
}

/** For a trigger someone hands over: refused before anything is recorded, sent or compiled with it. */
export function assertTrigger(trigger: unknown): asserts trigger is Trigger {
  const problem = triggerProblem(trigger);
  if (problem) throw new ByroteError("INPUT_INVALID", `the trigger ${problem}`);
}
