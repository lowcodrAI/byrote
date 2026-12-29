import { createContext, Script } from "node:vm";

/** The work did not finish in the time it was allowed. */
export class OutOfTime extends Error {
  /** `starved`: the time passed, but other programs had the processor for most of it. Says nothing about the work. */
  constructor(message: string, readonly starved: boolean) {
    super(message);
  }
}

// node:vm is no boundary and is not used as one here. Only its watchdog is: it can stop a regular expression in
// the middle of a match, which nothing in the language can.
const box = createContext(Object.create(null)) as { work?: () => unknown };
const call = new Script("work()");

/**
 * The watchdog reads a clock on the wall, and on a busy machine that clock runs while this thread waits for its
 * turn: a check that needs 3 ms was stopped at 250. So a cut at the clock is a verdict only when the work had the
 * processor for that long. When it had not, it starts over with twice the time, this many times in all.
 * It bounds the thread too: whatever the work and the machine, the turns together ask for 15 times the limit.
 */
const TURNS = 4;
/**
 * The part of the limit that counts as having had it. Not all of it: work that fills memory waits for the garbage
 * collector, a fifth of the time on a machine with nothing else to do, and would be started over for that.
 */
const ENOUGH = 0.6;

type Usage = () => NodeJS.CpuUsage;
/** Processor time of this thread. Node before 22.19 only knows that of the process, which is never less: it can stop work early, not late. */
const usage: Usage = (() => {
  try {
    process.threadCpuUsage();
    return () => process.threadCpuUsage();
  } catch {
    return () => process.cpuUsage();
  }
})();
const processorMs = (): number => {
  const { user, system } = usage();
  return (user + system) / 1000;
};

/**
 * Runs `work` and stops it once it has had the processor for `ms`. For code that is ours on input that is not: a
 * pattern a tenant wrote, against text its module chose, on the thread that serves every tenant.
 * `work` is cut off wherever it stands and no `finally` in it runs, so it must leave nothing half-done. It may then
 * be run again from its start, so it must not see what a run that was cut off did.
 */
export function timed<T>(ms: number, work: () => T): T {
  const outer = box.work;
  box.work = work;
  try {
    let used = 0;
    for (let turn = 0; turn < TURNS; turn++) {
      const before = processorMs();
      try {
        return call.runInContext(box, { timeout: ms * 2 ** turn }) as T;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
      }
      used += processorMs() - before;
      if (used >= ms * ENOUGH) throw new OutOfTime(`not finished after ${ms} ms`, false);
    }
    throw new OutOfTime(`the machine was too busy to give it ${ms} ms`, true);
  } finally {
    box.work = outer;
  }
}
