import { afterEach, describe, expect, it } from "vitest";
import { Worker, type WorkerEvent } from "../src/triggers/worker.js";
import type { Trigger } from "../src/types.js";
import { activate, DATABASES, open, SOURCE, until, type Bench } from "./helpers.js";

// Due once a year, so a test never meets a slot of its own: the last one was on the first of January.
const YEARLY: Trigger = { type: "cron", schedule: "0 0 1 1 *" };
const NEW_YEAR = Date.UTC(new Date().getUTCFullYear(), 0, 1);

describe.each(DATABASES)("a cron time that passed while no worker was running, on %s", (database) => {
  let bench: Bench;
  let trigger: Trigger;
  const workers: Worker[] = [];
  let events: WorkerEvent[] = [];
  afterEach(async () => {
    await down();
    await bench.project.close();
  });

  const up = async () => {
    const { store, config } = bench.project;
    // A run that starts as the worker stops is reported after stop(): to this test, not to the next one.
    const heard = events;
    const worker = new Worker({ store, config, runtime: await bench.project.runtime(), transport: await bench.project.tools(), triggerFor: async () => trigger, onEvent: (event) => heard.push(event) });
    workers.push(worker);
    await worker.start();
  };
  const down = async () => { for (const worker of workers.splice(0)) await worker.stop(); };
  /** As if the last worker had stopped then. */
  const since = (at: number) => bench.project.store.db.exec(`UPDATE br_trigger_seen SET seen_at = $2 WHERE tenant_id = $1 AND item_key LIKE 'armed:%'`, [bench.project.config.tenant, at]);
  /** The time up to which nothing is owed. */
  const armed = async () => Number((await bench.project.store.db.query(`SELECT seen_at FROM br_trigger_seen WHERE tenant_id = $1 AND item_key LIKE 'armed:%'`, [bench.project.config.tenant]))[0]!.seen_at);
  /** Holds that call of the store until a second has turned, so a slot of an every-second schedule falls inside it. Gives that slot. */
  const stretch = (step: "watchedUntil" | "watch", nth: number): (() => number) => {
    const { store } = bench.project;
    const inner = store[step].bind(store) as (...args: unknown[]) => Promise<never>;
    let calls = 0;
    let slot = 0;
    store[step] = (async (...args: unknown[]) => {
      if (++calls === nth) {
        slot = Math.floor(Date.now() / 1_000) * 1_000 + 1_000;
        await new Promise((resolve) => setTimeout(resolve, slot + 50 - Date.now()));
      }
      return inner(...args);
    }) as never;
    return () => slot;
  };
  const runs = () => bench.project.store.listRuns({});
  const served = async (first: Trigger = YEARLY) => {
    bench = await open({ database });
    events = [];
    trigger = first;
    await activate(bench);
    await up();
    await down();
  };

  it("is run once, for that time, by whichever worker comes back first", async () => {
    await served();
    expect(await runs(), "a new schedule owes nothing").toEqual([]);
    // Three of them passed.
    await since(NEW_YEAR - 2.5 * 365 * 86_400_000);
    await Promise.all([up(), up()]);
    await until(async () => (await runs())[0]?.status === "completed", "the missed run");
    expect((await runs()).map(({ trigger: by, now }) => ({ by, now }))).toEqual([{ by: "cron", now: NEW_YEAR }]);
    await down();
    // Its run is deleted by retention, and with it the key that would have stopped a second one.
    // Not in the millisecond it ended in: retention deletes what ended before now.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await bench.project.store.prune(0);
    expect(await runs()).toEqual([]);
    await up();
    expect(await runs()).toEqual([]);
  });

  it("is still owed after retention, and by the version that took over", async () => {
    await served();
    await since(NEW_YEAR - 86_400_000);
    await bench.project.store.prune(1);
    const next = await activate(bench, `${SOURCE}\n// the next version\n`);
    await up();
    expect((await runs()).map(({ version, now }) => ({ version, now }))).toEqual([{ version: next.version, now: NEW_YEAR }]);
  });

  it("is never owed once its run exists: both are stored, or neither", async () => {
    await served();
    const { store } = bench.project;
    const [{ item_key: key }] = (await store.db.query(`SELECT item_key FROM br_trigger_seen WHERE tenant_id = $1`, [bench.project.config.tenant])) as [{ item_key: string }];
    await since(1_000);
    const run = { workflow: bench.trace.name, version: 1, trigger: "cron", input: {}, dedupeKey: "cron:2000", now: 2_000, slot: { schedule: key.slice("armed:".length), at: 2_000 } };
    await expect(store.createRun({ ...run, trigger: null as never })).rejects.toThrow();
    expect(await armed()).toBe(1_000);
    await store.createRun(run);
    expect(await armed()).toBe(2_000);
    // A worker that still fires a schedule the workflow no longer has: its run is made, and brings nothing back.
    await store.createRun({ ...run, dedupeKey: "cron:3000", slot: { schedule: "another", at: 3_000 } });
    expect(await armed()).toBe(2_000);

    trigger = { type: "cron", schedule: "* * * * * *" };
    await up();
    await until(async () => (await runs()).some((made) => made.now > 3_000), "a slot of its own");
    // The runs first: a slot may fall between the two.
    const last = Math.max(...(await runs()).map((made) => made.now));
    expect(await armed()).toBeGreaterThanOrEqual(last);
  });

  // The slot falls inside one step of arming the schedule: reading what is owed, storing the schedule, or bringing it up to date.
  it.each([["watchedUntil", 1, true], ["watch", 1, true], ["watch", 2, true], ["watch", 1, false]] as const)("is not owed when it falls while a new schedule is being armed: %s, call %i, catchUp %s", async (step, nth, catchUp) => {
    await served();
    stretch(step, nth);
    trigger = { type: "cron", schedule: "* * * * * *", catchUp };
    await up();
    const made = await until(async () => (await runs())[0], "the run of that slot");
    // Behind the slot of a run, the schedule would owe that slot again once retention has deleted the run.
    expect(await armed()).toBeGreaterThanOrEqual(made.now);
  });

  it("is not owed either when the worker is lost before it has armed the schedule", async () => {
    await served();
    const { store } = bench.project;
    stretch("watch", 1);
    const stretched = store.watch;
    let calls = 0;
    store.watch = async (...args) => {
      if (++calls === 2) throw new Error("the database went away");
      return stretched(...args);
    };
    trigger = { type: "cron", schedule: "* * * * * *" };
    await up();
    await down();
    expect(events.map((event) => event.message)).toContainEqual(expect.stringContaining("the database went away"));
    // The runs first: one that was under way when the worker stopped may land between the two.
    const [made] = await runs();
    expect(await armed()).toBeGreaterThanOrEqual(made!.now);
  });

  it("stays owed when it fell while a new schedule was being armed, and its run could not be started", async () => {
    await served();
    const { store } = bench.project;
    const slot = stretch("watch", 1);
    const createRun = store.createRun;
    store.createRun = async () => { throw new Error("the database went away"); };
    trigger = { type: "cron", schedule: "* * * * * *" };
    await up();
    await down();
    expect(await runs()).toEqual([]);
    expect(await armed()).toBeLessThan(slot());
    store.createRun = createRun;
    await up();
    expect((await runs()).length).toBeGreaterThan(0);
  });

  it("is let go when the trigger says so, or when the schedule was changed or paused in between", async () => {
    await served({ ...YEARLY, catchUp: false } as Trigger);
    await since(NEW_YEAR - 86_400_000);
    await up();
    await down();
    for (const between of [{ type: "manual" }, { type: "cron", schedule: "0 0 2 1 *" }] as Trigger[]) {
      trigger = YEARLY;
      await up();
      await down();
      await since(NEW_YEAR - 86_400_000);
      trigger = between;
      await up();
      await down();
      trigger = YEARLY;
      await up();
      await down();
    }
    expect(await runs()).toEqual([]);
    expect(events).toEqual([]);
  });

  it("is run late when it was the schedule's only one", async () => {
    await served({ type: "cron", schedule: "2026-01-01T07:00:00", timezone: "Europe/Paris" });
    await since(Date.UTC(2025, 11, 31));
    await up();
    expect((await runs()).map((run) => run.now)).toEqual([Date.UTC(2026, 0, 1, 6)]);
  });

  it("names one slot, however late a worker's timer is", async () => {
    await served({ type: "cron", schedule: "*/2 * * * * *" });
    await up();
    const next = Math.ceil((Date.now() + 200) / 2_000) * 2_000;
    await new Promise((resolve) => setTimeout(resolve, next - 100 - Date.now()));
    // A machine too busy to look at its clock until more than a second after the slot.
    while (Date.now() < next + 1_200);
    await until(async () => (await runs()).some((run) => run.now >= next), "the late slot");
    await down();
    expect((await runs()).map((run) => run.now % 2_000)).toEqual((await runs()).map(() => 0));
  });

  it("is not made up for a slot that was fired", async () => {
    await served({ type: "cron", schedule: "* * * * * *" });
    await up();
    await until(async () => (await runs()).length >= 2, "two slots");
    await down();
    await up();
    await down();
    const slots = (await runs()).map((run) => run.now);
    expect(new Set(slots).size).toBe(slots.length);
  });
});
