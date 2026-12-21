// Writes the measured tables into README.md and docs, from the JSON the benchmarks left behind.
// Usage: npm run tables. With --check it only fails if a page is out of date.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const json = (name) => JSON.parse(readFileSync(join(root, "bench", name), "utf8"));
const bench = json("results.json");
const mcp = json("mcp.json");
const study = json("agents.json");
// Every row, both ways of recording. The code-first table below compares them for the models tried both ways.
const agents = study;
const modeOf = (entry) => entry.mode ?? "record-then-compile";
const optional = (name) => (existsSync(join(root, "bench", name)) ? json(name) : []);
const fallback = optional("fallback.json");
const skills = optional("skills.json");
const real = json("real.json");

const time = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const usd = (value) => (value === null ? "not reported" : value === 0 ? "$0.00" : `$${value.toFixed(value < 0.01 ? 4 : 3)}`);
const count = (value) => (value === null ? "not reported" : Math.round(value).toLocaleString("en-US"));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const table = (head, rows) => [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");

const receipt = table(
  ["Task", "", "Time", "Tokens", "Cost", "Correct"],
  bench.tasks.flatMap(({ title, agent, compiled }) => [
    [`**${title}**`, "agent", time(agent.medianMs), count(agent.medianTokens), usd(agent.medianCostUsd), `${agent.correct} of ${agent.runs}`],
    ["", "**compiled**", `**${time(compiled.medianMs)}**<br><sub>${time(compiled.medianProcessMs)} with process start</sub>`, `**${count(compiled.medianTokens)}**`, `**${usd(compiled.medianCostUsd)}**`, `${compiled.correct} of ${compiled.runs}`],
  ]),
);
const receiptNote = `Medians, ${bench.model}, ${bench.date}. The compiled time is the workflow inside a running process, as under \`byrote serve\`; "with process start" adds launching \`byrote run\` from a shell. Reproduce: \`${bench.command}\``;

const once = table(
  ["Task", "Compile, once", "Pays back after", "With process start"],
  bench.tasks.map(({ title, compile, compiled, breakEvenRuns }) => [title, `${time(compile.ms)}, ${usd(compile.costUsd)}`, `${breakEvenRuns} runs`, time(compiled.medianProcessMs)]),
);

const NAMES = { claude: "Claude Code", codex: "Codex CLI", opencode: "OpenCode", pi: "Pi" };
// An adapter works if it carried one attempt all the way, with any model. A model that fails the task does not make it broken.
const works = (agent) => agents.some((entry) => entry.agent === agent && entry.passed > 0);
// The model's pair first, then hosted before local, then by model, the recorded row before the code-first one.
const order = (a, b) => Number(Boolean(b.featured)) - Number(Boolean(a.featured)) || Number(a.local) - Number(b.local)
  || String(a.modelLabel ?? a.model).localeCompare(String(b.modelLabel ?? b.model)) || NAMES[a.agent].localeCompare(NAMES[b.agent])
  || Number(modeOf(a) === "code-first") - Number(modeOf(b) === "code-first");
const recordedOf = (entry) => entry.attempts.filter((item) => item.ms !== null);
/** Median time from the start of the recording to a verified module, over the attempts that got there. Null if none did. */
const verifiedMs = (entry) => {
  const verified = entry.attempts.filter((item) => item.ms !== null && item.verified);
  return verified.length ? median(verified.map((item) => item.ms + (item.compileMs ?? 0))) : null;
};
const cells = (entry) => {
  const recorded = recordedOf(entry);
  const tokens = recorded.map((item) => item.tokens).filter((value) => value !== null);
  const costs = recorded.map((item) => item.costUsd).filter((value) => value !== null);
  return {
    agent: NAMES[entry.agent], version: entry.version.replace(/[^\d.]/g, ""), works: works(entry.agent) ? "yes" : "not shown yet", model: entry.modelLabel ?? entry.model,
    mode: modeOf(entry) === "code-first" ? "code-first" : "recorded", passed: `**${entry.passed} of ${entry.attempted}**`,
    recording: recorded.length ? time(median(recorded.map((item) => item.ms))) : "none",
    verified: verifiedMs(entry) === null ? "none" : time(verifiedMs(entry)),
    tokens: tokens.length ? count(median(tokens)) : "not reported",
    cost: entry.local ? "local, no API cost" : costs.length ? usd(median(costs)) : "not reported",
  };
};
const score = table(
  ["Agent", "Version", "Adapter works", "Model", "Mode", "Passed the task", "Recording, median", "To a verified module, median", "Tokens", "Cost"],
  [...agents].sort(order).map(cells).map((row) => [row.agent, row.version, row.works, row.model, row.mode, row.passed, row.recording, row.verified, row.tokens, row.cost]),
);
// The README's short form: for each agent, the recorded pairing that passed most often, and among equals the one that
// reached a verified module soonest. The rule is fixed here so that nobody picks the rows by hand.
const best = Object.keys(NAMES)
  .map((agent) => agents.filter((entry) => entry.agent === agent && modeOf(entry) !== "code-first")
    .sort((a, b) => b.passed - a.passed || (verifiedMs(a) ?? Infinity) - (verifiedMs(b) ?? Infinity))[0])
  .filter(Boolean)
  .sort((a, b) => Number(a.local) - Number(b.local) || NAMES[a.agent].localeCompare(NAMES[b.agent]));
const bestTable = table(
  ["Agent", "Version", "Model", "Passed the task", "Recording, median", "To a verified module, median"],
  best.map(cells).map((row) => [row.agent, row.version, row.model, row.passed, row.recording, row.verified]),
);
// Where the local rows ran. Hosted models run on their provider's machines, so no hardware is named for them.
const hardwareOf = (entries) => [...new Set(entries.filter((entry) => entry.local).map((entry) => entry.hardware ?? "hardware not recorded"))].join("; ");
const hardwareNote = (entries) => (entries.some((entry) => entry.local)
  ? ` Local models ran on ${hardwareOf(entries)}, and their times depend on it. Claude Code's rows run on Anthropic's API${entries.some((entry) => !entry.local && entry.agent === "codex") ? ", and Codex's default model on OpenAI's" : ""}, where the hardware does not apply.`
  : "");
const scoreNote = `Measured ${[...new Set(agents.map((entry) => entry.date))].sort().join(" and ")} on the payouts task, three attempts per row, none repeated. An attempt passes only if the agent's own result, the compile, the verification and a cold run were all correct. "Recorded": an agent does the task, then a model compiles it. "Code-first": the model writes the module and its run is the recording. "To a verified module" counts the recording and the compile, for the attempts that got there; model load is left out. Code-first tokens include writing the module; recorded tokens are the recording's only. "Adapter works" means at least one attempt with that agent, with any model, passed: a model that gets the task wrong does not make the agent unsupported.${hardwareNote(agents)} Every attempt is listed in [bench/agents.json](https://github.com/lowcodrAI/byrote/blob/main/bench/agents.json).`;

const bestNote = `Each agent with the model it passed most often with, recorded and then compiled: ${best.length} of the ${agents.length} rows measured. Measured ${[...new Set(best.map((entry) => entry.date))].sort().join(" and ")} on the payouts task, three attempts per row, none repeated. An attempt passes only if the agent's own result, the compile, the verification and a cold run were all correct. "To a verified module" counts the recording and the compile; model load is left out.${hardwareNote(best)} Reproduce a row: \`node bench/agent.mjs --agent <name> --runs 3\`, with the model and endpoint that [bench/agents.json](bench/agents.json) gives for it. [All ${agents.length} rows](docs/agents.md#tested), with the pairings that failed and why.`;

const MODES = { "record-then-compile": "record, then compile", "code-first": "code-first" };
const loaded = (entry) => (entry.modelLoadMs == null ? "" : `<br><sub>model load ${time(entry.modelLoadMs)}, not counted</sub>`);
const codeFirst = table(
  ["Agent", "Model", "How", "Passed the task", "Time to a verified module, median", "Tokens", "Cost"],
  study.filter((entry) => entry.study === "code-first").sort((a, b) => Number(b.local) - Number(a.local) || String(a.modelLabel).localeCompare(String(b.modelLabel)) || (a.mode === "code-first") - (b.mode === "code-first")).map((entry) => {
    const done = entry.attempts.filter((item) => item.ms !== null);
    // Record-then-compile spends its time in two places; code-first's recording already includes the module.
    const total = done.map((item) => item.ms + (entry.mode === "code-first" ? 0 : item.compileMs ?? 0));
    const tokens = done.map((item) => item.tokens).filter((value) => value !== null);
    const costs = done.map((item) => item.costUsd).filter((value) => value !== null);
    return [
      NAMES[entry.agent], `${entry.modelLabel ?? entry.model}${loaded(entry)}`, MODES[entry.mode ?? "record-then-compile"], `**${entry.passed} of ${entry.attempted}**`,
      total.length ? time(median(total)) : "none", tokens.length ? count(median(tokens)) : "not reported", entry.local ? "local, no API cost" : costs.length ? usd(median(costs)) : "not reported",
    ];
  }),
);
const codeFirstNote = `Measured ${study.find((entry) => entry.study === "code-first")?.date ?? ""} on the payouts task, three attempts per row, none repeated, same pass criteria as above: the recording, the verification and a cold run all correct. Time is from the start of the recording to a verified module, compile included. For record-then-compile the tokens are the recording's only: these runs did not keep the compile's. The model's load time is measured once, before the first attempt, and left out.${hardwareNote(study.filter((entry) => entry.study === "code-first"))} Every attempt, with what had to be fixed, is in [bench/agents.json](https://github.com/lowcodrAI/byrote/blob/main/bench/agents.json).`;

const fell = table(
  ["Agent", "Model", "The script stopped", "Finished the run, right rows, none twice", "Fallback time, median", "Tokens", "Cost", "Repeated writes"],
  [...fallback].sort((a, b) => Number(a.local) - Number(b.local) || Number(a.scenario === "partial") - Number(b.scenario === "partial")).map((entry) => {
    // The appends a correct run makes: one for yesterday, or one per day of the backfill.
    const appends = entry.scenario === "partial" ? 3 : 1;
    const ran = entry.attempts.filter((item) => item.fallbackMs !== null);
    const costs = ran.map((item) => item.costUsd).filter((value) => value !== null);
    return [
      NAMES[entry.agent], `${entry.modelLabel ?? entry.model}${loaded(entry)}`, entry.scenario === "partial" ? "after 1 of 3 appends" : "before its write", `**${entry.passed} of ${entry.attempted}**`,
      ran.length ? time(median(ran.map((item) => item.fallbackMs))) : "none", ran.length ? count(median(ran.map((item) => item.tokens))) : "none",
      entry.local ? "local, no API cost" : costs.length ? usd(median(costs)) : "not reported",
      String(entry.attempts.reduce((sum, item) => sum + item.duplicateRows + Math.max(0, item.appends - appends), 0)),
    ];
  }),
);
const fellNote = `Measured ${[...new Set(fallback.map((entry) => entry.date))].sort().join(" and ")}, three attempts per row, none repeated. A compiled, verified payouts workflow runs against a payments server whose \`list_payouts\` answers \`amount_cents\` instead of \`amount\`; the script stops with \`OUTPUT_DRIFT\` and the agent finishes the run. "Before its write": the daily job, drifting on its only read of payouts. "After 1 of 3 appends": a backfill of three days, one append per day, whose first day reads as before and whose second has drifted, so the agent must add two days without repeating the first. Repeated writes counts duplicate rows and append calls beyond the ones a correct run makes, over every attempt.${hardwareNote(fallback)} Reproduce: \`node bench/fallback.mjs --agent <agent> --model <model> --runs 3 [--scenario partial]\`; every attempt is in [bench/fallback.json](https://github.com/lowcodrAI/byrote/blob/main/bench/fallback.json).`;

const triggers = table(
  ["Prompt about", "Prompts", "Loaded the right skill, or none", "Loaded a wrong byrote skill"],
  skills.groups?.map((group) => [group.about, String(group.cases), `${group.right} of ${group.runs}`, `${group.wrong} of ${group.runs}`]) ?? [],
);
const triggersNote = skills.date ? `Measured ${skills.date} with ${skills.model}, ${skills.runsPerCase} runs per prompt. Reproduce: \`${skills.command}\`; the prompts are in [evals/](https://github.com/lowcodrAI/byrote/tree/main/plugins/byrote/evals).` : "";

const viaMcp = table(
  ["", "Time", "Tokens", "Cost", "Correct"],
  [
    ["Claude Code does the task", time(bench.tasks[0].agent.medianMs), count(bench.tasks[0].agent.medianTokens), usd(bench.tasks[0].agent.medianCostUsd), `${bench.tasks[0].agent.correct} of ${bench.tasks[0].agent.runs}`],
    ["Claude Code calls the workflow", time(mcp.oneToolCall.medianMs), count(mcp.oneToolCall.medianTokens), usd(mcp.oneToolCall.medianCostUsd), `${mcp.oneToolCall.correct} of ${mcp.oneToolCall.runs}`],
  ],
);
const mcpNote = `Whole sessions, medians, ${mcp.model}, ${mcp.date}. Reproduce: \`${mcp.command}\``;

const range = ({ medianMs, minMs, maxMs }, bold = false) => `${bold ? `**${time(medianMs)}**` : time(medianMs)}<br><sub>${time(minMs)} to ${time(maxMs)}</sub>`;
const onNetwork = table(
  ["Task", "", "Time, median<br><sub>fastest to slowest</sub>", "Tokens", "Cost", "Correct"],
  [
    [`**${real.task.title}**<br><sub>real API, network included</sub>`, "agent", range(real.agent), count(real.agent.medianTokens), usd(real.agent.medianCostUsd), `${real.agent.correct} of ${real.agent.runs}`],
    ["", "**compiled**", `${range(real.compiled, true)}<br><sub>${time(real.compiled.medianProcessMs)} with process start</sub>`, `**${count(real.compiled.medianTokens)}**`, `**${usd(real.compiled.medianCostUsd)}**`, `${real.compiled.correct} of ${real.compiled.runs}`],
  ],
);
const realNote = `GitHub's own MCP server, read-only, over the public API, and the reference filesystem server. ${real.model}, ${real.date}. Compiling cost ${usd(real.compile.costUsd)}. Reproduce: \`${real.command}\``;

const blocks = { codefirst: `${codeFirst}\n\n<sub>${codeFirstNote}</sub>`, fallback: `${fell}\n\n<sub>${fellNote}</sub>`, skills: `${triggers}\n\n<sub>${triggersNote}</sub>`, real: `${onNetwork}\n\n<sub>${realNote}</sub>`, receipt: `${receipt}\n\n<sub>${receiptNote}</sub>`, once, agents: `${score}\n\n<sub>${scoreNote}</sub>`, agentsbest: `${bestTable}\n\n<sub>${bestNote}</sub>`, mcp: `${viaMcp}\n\n<sub>${mcpNote}</sub>` };
// Prose cannot be generated, so it is checked: every time or price written in these pages must be one the benchmarks measured.
const measured = new Set(["$0", "$0.00"]);
const say = (ms, usdValue) => {
  if (ms != null) for (const text of [time(ms), `${(ms / 60000).toFixed(1)} min`, `${Math.round(ms / 60000)} minutes`, `${Math.round(ms)} ms`, `${Math.round(ms / 1000)} seconds`, `${Math.round(ms / 1000)} secondes`, `${Math.round(ms)} milliseconds`, `${Math.round(ms)} millisecondes`, `${time(ms).replace(".", ",")}`]) measured.add(text);
  if (usdValue != null && usdValue > 0) for (const text of [usd(usdValue), `$${usdValue.toFixed(2)}`, `${Math.round(usdValue * 100)} cents`, `${Math.round(usdValue * 100)} centimes`]) measured.add(text);
};
for (const { agent, compile, compiled } of bench.tasks) {
  say(agent.medianMs, agent.medianCostUsd); say(compile.ms, compile.costUsd); say(compiled.medianMs, compiled.medianCostUsd); say(compiled.medianProcessMs, null);
}
say(mcp.oneToolCall.medianMs, mcp.oneToolCall.medianCostUsd);
say(real.agent.medianMs, real.agent.medianCostUsd); say(real.compile.ms, real.compile.costUsd); say(real.compiled.medianMs, null); say(real.compiled.medianProcessMs, null);
for (const ms of [real.agent.minMs, real.agent.maxMs, real.compiled.minMs, real.compiled.maxMs]) say(ms, null);
// The agents study and the fallback, as their tables give them: medians per row, and each attempt.
const tokensSaid = (value) => value != null && measured.add(`${count(value)} tokens`);
for (const entry of study) {
  const done = entry.attempts.filter((item) => item.ms !== null);
  const verified = done.filter((item) => item.verified);
  if (done.length) say(median(done.map((item) => item.ms)), null), tokensSaid(median(done.map((item) => item.tokens).filter((value) => value !== null)));
  if (verified.length) say(median(verified.map((item) => item.ms + (modeOf(entry) === "code-first" ? 0 : item.compileMs ?? 0))), null), say(median(verified.map((item) => item.ms + (item.compileMs ?? 0))), null);
  const costs = done.map((item) => item.costUsd).filter((value) => value !== null);
  if (costs.length) say(null, median(costs));
  say(entry.modelLoadMs, null);
  for (const item of done) say(item.ms, item.costUsd), tokensSaid(item.tokens);
}
for (const entry of fallback) {
  const ran = entry.attempts.filter((item) => item.fallbackMs !== null);
  if (!ran.length) continue;
  say(median(ran.map((item) => item.fallbackMs)), null); tokensSaid(median(ran.map((item) => item.tokens)));
  const costs = ran.map((item) => item.costUsd).filter((value) => value !== null);
  if (costs.length) say(null, median(costs));
  for (const item of ran) say(item.fallbackMs, item.costUsd), tokensSaid(item.tokens);
}
const FIGURE = /\$\d+(?:\.\d+)?|\b\d+(?:[.,]\d+)? (?:ms|s|min|minutes|seconds|secondes|milliseconds|millisecondes|cents|centimes)\b|\b\d{1,3}(?:,\d{3})+ tokens\b/g;
// The launch drafts live in .harness/, which git ignores: checked here when present, skipped in a clone or CI.
let stale = 0;
for (const page of ["README.md", ".harness/launch.md"].filter((page) => existsSync(join(root, page)))) {
  const prose = readFileSync(join(root, page), "utf8").replace(/<!-- table:\w+ -->[\s\S]*?<!-- \/table -->/g, "");
  for (const match of prose.matchAll(FIGURE)) {
    if (measured.has(match[0].replace(/\.$/, ""))) continue;
    const line = prose.slice(0, match.index).split("\n").length;
    process.stderr.write(`${page}:${line}: "${match[0]}" is not a measured figure\n`);
    stale++;
  }
}
for (const page of ["README.md", "docs/benchmarks.md", "docs/agents.md", "docs/mcp.md", "docs/repair.md"]) {
  const path = join(root, page);
  const before = readFileSync(path, "utf8");
  const after = before.replace(/(<!-- table:(\w+) -->\n)[\s\S]*?(<!-- \/table -->)/g, (_, open, name, close) => `${open}\n${blocks[name]}\n\n${close}`);
  if (before === after) continue;
  if (process.argv.includes("--check")) stale++, console.error(`${page} does not match the measurements: run npm run tables`);
  else writeFileSync(path, after);
}
process.exit(stale ? 1 : 0);
