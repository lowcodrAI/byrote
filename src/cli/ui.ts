import { createInterface } from "node:readline/promises";
import type { Receipt, TimelineEntry } from "../report/report.js";
import type { CheckResult, Json } from "../types.js";

const color = process.env.FORCE_COLOR !== undefined || (process.stdout.isTTY && process.env.NO_COLOR === undefined);
const paint = (open: string) => (text: string) => (color ? `\x1b[${open}m${text}\x1b[0m` : text);

// The sixteen colours every terminal theme defines, so it stays readable on dark and on light.
export const ink = {
  bold: paint("1"),
  dim: paint("90"),
  accent: paint("33"),
  italic: paint("3"),
  ok: paint("32"),
  fail: paint("1;31"),
};

export const say = (line = ""): void => void process.stdout.write(`${line}\n`);

const WIDTH = 58;

/** isolated-vm is an optional native module: where it does not build, the run falls back rather than fails. */
export const QUICKJS_NOTE = "isolated-vm did not load on this machine, so the sandbox is QuickJS: same limits, slower.";
const visible = (text: string): number => text.replace(/\x1b\[[\d;]*m/g, "").length;
export const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visible(text)));
export const padStart = (text: string, width: number): string => " ".repeat(Math.max(0, width - visible(text))) + text;

export const title = (command: string, subject: string): void => {
  say();
  say(`${ink.bold(`byrote ${command}`)}  ${ink.dim(subject)}`);
  say(ink.dim("─".repeat(WIDTH)));
};

/** Breaks between words at the edge of the terminal, so nothing is cut in the middle. */
export function wrap(text: string, indent = 0, columns = Math.min(process.stdout.columns ?? 100, 100)): string[] {
  const width = Math.max(20, columns - indent);
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      if (line && line.length + 1 + word.length > width) {
        lines.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    lines.push(line);
  }
  return lines.map((line) => " ".repeat(indent) + line);
}

/** Arguments for a person to read: one line per field, and one per row of a list. */
export function fields(value: Json): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [JSON.stringify(value)];
  return Object.entries(value).flatMap(([key, item]) =>
    Array.isArray(item) && item.some((row) => row !== null && typeof row === "object")
      ? [`${key}: ${item.length}`, ...item.map((row) => `  ${(Array.isArray(row) ? row : Object.values(row as object)).map((cell) => (typeof cell === "string" ? cell || "-" : JSON.stringify(cell))).join("  ")}`)]
      : [`${key}: ${typeof item === "string" ? item : JSON.stringify(item)}`]);
}

export const ms = (value: number): string =>
  value < 1000 ? `${Math.round(value)} ms` : value < 120_000 ? `${(value / 1000).toFixed(1)} s` : `${(value / 60_000).toFixed(1)} min`;
export const usd = (value: number | null): string => (value === null ? "not reported" : value === 0 ? "$0.00" : value < 0.1 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);
export const count = (value: number | null): string => value === null ? "not reported" : Math.round(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

const cost = (value: number | null): string => (value === null ? "cost not reported" : usd(value));

export const clip = (text: string, width: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
};
export const args = (value: Json, width = 60): string => clip(JSON.stringify(value), width);

const MARK: Record<CheckResult["status"], () => string> = {
  pass: () => ink.ok("✓"),
  fail: () => ink.fail("✗"),
  warn: () => ink.accent("!"),
  skip: () => ink.dim("–"),
};

export function checkLine(check: CheckResult): void {
  const [first = "", ...rest] = (check.detail ?? "").split("\n");
  const inline = check.status === "pass" || check.status === "skip";
  say(`${MARK[check.status]()} ${pad(check.title, 42)} ${inline ? ink.dim(first) : ""}`);
  if (!inline) for (const line of [first, ...rest]) say(`    ${ink.dim(line)}`);
}

/**
 * A name from a recording, as Markdown code. The receipt is pasted into pull requests, and the name of a workflow
 * or a model can come from someone else's recording file: inside a code span Markdown reads nothing, so the name
 * cannot become a link, an image, a mention or a line of its own. Characters that reorder or hide text are dropped.
 */
export function codeSpan(value: string): string {
  const flat = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, 200);
  const longest = (flat.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  const fence = "`".repeat(longest + 1);
  // A span that starts or ends with a backtick needs a space there, and an empty one needs something inside.
  const inner = flat === "" || flat.startsWith("`") || flat.endsWith("`") ? ` ${flat} ` : flat;
  return `${fence}${inner}${fence}`;
}

/** The itemised receipt. Every figure is a stored measurement; a missing side is left out, not estimated. */
export function receiptLines(r: Receipt, format: "text" | "markdown" = "text"): string[] {
  const markdown = format === "markdown";
  const name = (value: string) => markdown ? codeSpan(value) : value;
  const note = (text: string) => markdown ? `- ${text}` : ink.dim(text);
  const row = (label: string, agent: string, compiled: string) => markdown
    ? `| ${label} | ${agent} | ${compiled} |`
    : `${pad(label, 18)}${padStart(agent, 20)}${padStart(compiled, 20)}`;
  const lines = markdown ? [
    `**byrote receipt** · ${name(r.workflow)} · v${r.version}`,
    "",
    row("metric", "agent run", "compiled run"),
    "| --- | ---: | ---: |",
  ] : [
    `${ink.bold("byrote")} ${ink.italic("receipt")}`,
    ink.dim(`${r.workflow} · v${r.version}`),
    ink.dim("=".repeat(WIDTH)),
    ink.dim(row("", "agent run", "compiled run")),
  ];
  lines.push(
    row("time", r.agent ? ms(r.agent.durationMs) : "n/a", ms(r.compiled.medianMs)),
    row("tokens", r.agent ? count(r.agent.tokens) : "n/a", count(r.compiled.tokens)),
    row("tool calls", r.agent ? String(r.agent.toolCalls) : "n/a", String(r.compiled.toolCalls)),
    row("llm steps", r.agent ? `${count(Number(r.agent.turns))} turns` : "n/a", String(r.compiled.llmSteps)),
  );
  const total = row("TOTAL", r.agent ? usd(r.agent.costUsd) : "n/a", usd(r.compiled.costUsd));
  if (markdown) lines.push(total, "");
  else lines.push(ink.dim("-".repeat(WIDTH)), ink.bold(total), ink.dim("=".repeat(WIDTH)));

  lines.push(note(r.compiled.runs === 1 ? "compiled: workflow time of its one run" : `compiled: median workflow time of ${r.compiled.runs} runs`));
  if (r.compiled.processMs !== null) {
    const of = r.compiled.timedFromLaunch === 1 ? "the run" : `the ${r.compiled.timedFromLaunch} runs`;
    lines.push(note(`with process start: ${ms(r.compiled.processMs)}, ${r.compiled.timedFromLaunch === 1 ? "" : "median of "}${of} started by \`byrote run\``));
  }
  if (r.agent) {
    lines.push(note(`agent: one recorded run, ${name(r.agent.model)}`));
    const whole = r.compiled.processMs === null ? "" : ` (${ms(r.compiled.processMs)} with process start)`;
    const before = `agent run: ${ms(r.agent.durationMs)}, ${cost(r.agent.costUsd)}`;
    const figures = `${ms(r.compiled.medianMs)}${whole}, ${cost(r.compiled.costUsd)}`;
    if (markdown) return [...lines, "", `${before} → compiled run: ${figures}`];
    const after = `compiled run: ${ink.bold(figures)}`;
    // One line if it fits, else break before the arrow rather than in the middle of a figure.
    const fits = `${before} → ${after}`.replace(/\x1b\[[0-9;]*m/g, "").length <= (process.stdout.columns ?? 100);
    lines.push("", ...(fits ? [`${before} ${ink.accent("→")} ${after}`] : [before, `${ink.accent("→")} ${after}`]));
  }
  return lines;
}

export function timelineLines(entries: TimelineEntry[]): string[] {
  return entries.map((entry) => {
    const state = entry.status === "done" ? ink.ok("✓") : entry.status === "error" ? ink.fail("✗") : ink.accent("…");
    const cost = entry.costUsd !== 0 || entry.tokens ? `${count(entry.tokens)} tok ${usd(entry.costUsd)}` : "";
    return `${state} ${padStart(`+${ms(entry.offsetMs)}`, 9)}  ${pad(entry.kind === "tool" ? entry.name : `${entry.kind}(${entry.name})`, 32)} ${pad(entry.effect, 6)}${padStart(entry.durationMs === null ? entry.status : ms(entry.durationMs), 9)}  ${ink.dim(cost)}${entry.error ? `\n    ${ink.fail(entry.error)}` : ""}`;
  });
}

/** Reads a yes or no. Without a terminal there is nobody to ask, so the answer is no. */
export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} ${ink.dim("[y/N]")} `)).trim());
  } finally {
    prompt.close();
  }
}

/** A single status line that rewrites itself on a terminal and stays silent in a pipe. */
export class Ticker {
  private text = "";
  private readonly live = Boolean(process.stdout.isTTY);

  set(text: string): void {
    this.text = text;
    this.draw();
  }
  /** Prints a permanent line above the ticker. */
  print(line: string): void {
    if (this.live) process.stdout.write("\r\x1b[2K");
    say(line);
    this.draw();
  }
  stop(): void {
    if (this.live) process.stdout.write("\r\x1b[2K");
    this.text = "";
  }
  private draw(): void {
    if (this.live && this.text) process.stdout.write(`\r\x1b[2K${this.text}`);
  }
}

/** Just enough highlighting to make generated code readable: comments, strings, keywords. */
export function highlight(source: string): string {
  return source.replace(
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|\b(export|default|async|function|await|const|let|return|if|else|for|of|throw|new|as|type|while)\b|\b(tools|llm|approval|agent)(?=[.(])/g,
    (all, comment, string, keyword, ctx) => (comment ? ink.dim(all) : string ? ink.ok(all) : keyword ? ink.bold(all) : ctx ? ink.accent(all) : all),
  );
}
