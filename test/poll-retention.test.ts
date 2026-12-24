import { afterEach, describe, expect, it } from "vitest";
import { Worker } from "../src/triggers/worker.js";
import type { Trigger } from "../src/types.js";
import { activate, DATABASES, open, SOURCE, until, type Bench } from "./helpers.js";

const WITH_ITEM = SOURCE.replace("properties: {}", 'properties: { item: { type: "object" } }');
const POLL: Trigger = { type: "poll", tool: "shop.list", everySeconds: 0.1, itemsPath: "items", idPath: "id" };
const DAY = 86_400_000;

describe.each(DATABASES)("what a poll has seen, on %s", (database) => {
  let bench: Bench;
  let worker: Worker | null = null;
  let polling: Promise<void> = Promise.resolve();
  afterEach(async () => {
    await down();
    await bench.project.close();
  });

  const up = async () => {
    const { store, config } = bench.project;
    worker = new Worker({ store, config, runtime: await bench.project.runtime(), transport: await bench.project.tools() });
    const poll = worker["poll"].bind(worker);
    worker["poll"] = (...args) => (polling = poll(...args));
    await worker.start();
    // By the second poll, whatever the first one started is there.
    const before = polls();
    await until(async () => polls() >= before + 2, "two polls");
  };
  /** A poll under way outlives stop(). It must not mark half of the list after a month has passed. */
  const down = async () => { await worker?.stop(); worker = null; await polling.catch(() => undefined); };
  const polls = () => bench.world.sent.filter((call) => call.tool === "shop.list").length;
  const runs = async () => (await bench.project.store.listRuns({})).map((run) => (run.input as { item: { id: string } }).item.id).sort();
  const seen = async () => (await bench.project.store.db.query(`SELECT item_key FROM br_trigger_seen WHERE tenant_id = $1 AND item_key LIKE 'poll:%'`, [bench.project.config.tenant])).length;
  const sql = (statement: string, ...params: (string | number)[]) => bench.project.store.db.exec(statement, [bench.project.config.tenant, ...params]);
  /** As if all of it had happened this much earlier. */
  const daysPass = async (days: number) => {
    await sql(`UPDATE br_trigger_seen SET seen_at = seen_at - $2 WHERE tenant_id = $1`, days * DAY);
    await sql(`UPDATE br_runs SET ended_at = ended_at - $2 WHERE tenant_id = $1`, days * DAY);
  };
  const begin = async () => {
    bench = await open({ database });
    await activate(bench, WITH_ITEM, { trigger: POLL });
    await up();
    await until(async () => (await bench.project.store.listRuns({ status: "completed" })).length === 2, "the first two");
    await down();
  };

  it("is not run again after a month away, though the runs themselves are gone", async () => {
    await begin();
    await daysPass(40);
    // Also what happens between two polls that are further apart than retention.
    await (await bench.project.runtime()).prune(bench.project.config.retentionDays);
    expect(await runs()).toEqual([]);
    const listed = bench.world.items;
    // One empty answer is no reason to forget either.
    bench.world.items = [];
    await up();
    await down();
    bench.world.items = listed;
    await up();
    expect(await runs()).toEqual([]);
  });

  it("is forgotten once it has been off the list for as long as runs are kept", async () => {
    await begin();
    const [a, b] = bench.world.items;
    bench.world.items = [a!];
    await daysPass(29);
    await up();
    await down();
    await up();
    await down();
    expect(await seen(), "29 days are not enough").toBe(2);
    await daysPass(2);
    await up();
    await down();
    bench.world.items = [a!, b!];
    await up();
    // The runs of the first time are gone by now: this one is new.
    await until(async () => (await runs()).length > 0, "the one that came back");
    expect(await runs()).toEqual(["b"]);
  });
});
