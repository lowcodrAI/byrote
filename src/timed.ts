import { createContext, Script } from "node:vm";

/** The work did not finish in the time it was allowed. */
export class OutOfTime extends Error {}

// node:vm is no boundary and is not used as one here. Only its watchdog is: it can stop a regular expression in
// the middle of a match, which nothing in the language can.
const box = createContext(Object.create(null)) as { work?: () => unknown };
const call = new Script("work()");

/**
 * Runs `work` and stops it after `ms`. For code that is ours on input that is not: a pattern a tenant wrote, against
 * text its module chose, on the thread that serves every tenant.
 * `work` is cut off wherever it stands and no `finally` in it runs, so it must leave nothing half-done.
 */
export function timed<T>(ms: number, work: () => T): T {
  const outer = box.work;
  box.work = work;
  try {
    return call.runInContext(box, { timeout: ms }) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new OutOfTime(`not finished after ${ms} ms`);
    throw error;
  } finally {
    box.work = outer;
  }
}
