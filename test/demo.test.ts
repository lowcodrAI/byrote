import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { bankDay, payoutsOn, readState } from "../src/demo/world.js";
import type { Trace } from "../src/types.js";

const bin = join(import.meta.dirname, "../bin/byrote.js");

/** The demo as a stranger runs it: no key, no Postgres, an empty folder. */
function demo(name: string) {
  const cwd = mkdtempSync(join(tmpdir(), "byrote-demo-"));
  const { ANTHROPIC_API_KEY: _key, BYROTE_DATABASE_URL: _url, FORCE_COLOR: _color, ...env } = process.env;
  const result = spawnSync(process.execPath, [bin, "demo", name, "--yes"], { cwd, env: { ...env, PATH: "/nonexistent", NO_COLOR: "1" }, encoding: "utf8" });
  const dir = join(cwd, "byrote-demo", name);
  return { ...result, dir, world: readState(join(dir, "world")) };
}
const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

it("payouts-to-sheet writes yesterday's payouts, flagged, and prints a measured receipt", () => {
  const day = yesterday();
  const { status, stdout, stderr, world } = demo("payouts-to-sheet");
  expect(stderr).toBe("");
  expect(status).toBe(0);
  const payouts = payoutsOn(day);
  const sorted = payouts.map((p) => p.amount).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  expect(world.sheets["Finance/Payouts"]!.slice(1)).toEqual(payouts.map((p) =>
    [day, p.id, p.destination, p.amount / 100, p.status, p.status === "failed" ? "failed" : p.amount > 3 * median ? "unusually large" : ""]));
  const trace = JSON.parse(readFileSync(join(import.meta.dirname, "../examples/payouts-to-sheet/trace.json"), "utf8")) as Trace;
  expect(stdout).toContain(`$${trace.costUsd!.toFixed(4)}`);
  expect(stdout).toMatch(/compiled run: \d+ ms, \$0\.00/);
});

it("runs --json lists the same runs as the table and respects the workflow filter", () => {
  const { dir } = demo("payouts-to-sheet");
  const runs = (...args: string[]) => {
    const result = spawnSync(process.execPath, [bin, "runs", ...args], {
      cwd: dir, env: { FORCE_COLOR: "1" }, encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const rows = JSON.parse(runs("--json"));
  expect(rows).toEqual([{
    id: expect.any(String), workflow: "payouts-to-sheet", version: 1, status: "completed",
    trigger: expect.any(String), activeMs: expect.any(Number), createdAt: expect.any(Number),
  }]);
  expect(runs()).toContain(rows[0].id);
  expect(JSON.parse(runs("payouts-to-sheet", "--json"))).toEqual(rows);
  expect(JSON.parse(runs("other", "--json"))).toEqual([]);
});

it("receipt --markdown prints the same figures in a table, with the notes below", () => {
  const { dir, stdout } = demo("payouts-to-sheet");
  const receipt = (...flags: string[]) => spawnSync(process.execPath, [bin, "receipt", "payouts-to-sheet", ...flags], {
    cwd: dir, env: { FORCE_COLOR: "1" }, encoding: "utf8",
  });
  const result = receipt("--markdown");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain("\x1b");
  const table = result.stdout.split("\n").filter((line) => line.startsWith("|"));
  expect(table.slice(0, 2)).toEqual(["| metric | agent run | compiled run |", "| --- | ---: | ---: |"]);
  const rows = table.slice(2).map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
  expect(rows.map(([label]) => label)).toEqual(["time", "tokens", "tool calls", "llm steps", "TOTAL"]);
  const text = stdout.split("\n").map((line) => line.trim().replace(/\s+/g, " "));
  for (const row of rows) {
    expect(row).toHaveLength(3);
    expect(text).toContain(row.join(" "));
  }
  expect(result.stdout).toContain("|\n\n- compiled: workflow time of its one run\n- agent: one recorded run, ");

  const conflict = receipt("--json", "--markdown");
  expect(conflict.status).toBe(2);
  expect(conflict.stderr).toContain("choose either --json or --markdown");
});

it("invoice-matching marks exactly the invoices that were paid in full", () => {
  const day = yesterday();
  const { status, world } = demo("invoice-matching");
  expect(status).toBe(0);
  const { invoices, transactions } = bankDay(day);
  const paid = invoices.filter((invoice) => transactions.some((t) => t.label.includes(invoice.number) && t.amount === invoice.amount_due));
  expect(world.paid.map((entry) => entry.invoice_id)).toEqual(paid.map((invoice) => invoice.id));
  expect(world.messages).toHaveLength(1);
  expect(world.messages[0]!.text).toContain(`Reconciliation ${day}: ${paid.length} matched`);
});
