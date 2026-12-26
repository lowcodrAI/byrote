import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { CONFIG_FILE, llmConfig, loadConfig, type LlmConfig } from "../config.js";
import { Byrote } from "../byrote.js";
import { ByroteError } from "../errors.js";
import { addCost, totalInput } from "../llm/provider.js";
import { serveStdio, serveToolset } from "../mcp/serve.js";
import { installedAgents } from "../agents/index.js";
import { agentAccess, INSTRUCTIONS, toolbox, toolName } from "../mcp/toolbox.js";
import { toRecordingFile } from "../record/file.js";
import { Recorder } from "../record/recorder.js";
import { unifiedDiff } from "../repair/repair.js";
import { receipt, timeline } from "../report/report.js";
import { assertSandbox } from "../sandbox/host.js";
import { listenHost } from "../triggers/worker.js";
import type { Approval, Json, Run, Trigger, VerificationReport } from "../types.js";
import { VERSION } from "../version.js";
import { demo } from "./demo.js";
import { args as short, QUICKJS_NOTE, checkLine, clip, confirm, count, fields, highlight, ink, ms, pad, receiptLines, say, Ticker, timelineLines, title, usd, wrap } from "./ui.js";

/**
 * What a script or a CI job reads. `waiting` is not a failure: the run stopped for a person, and running the command
 * again would start a second run, not finish this one.
 */
export const EXIT = { ok: 0, failed: 1, usage: 2, waiting: 3 } as const;

type Options = NonNullable<ParseArgsConfig["options"]>;
interface Command {
  usage: string;
  about: string;
  options?: Options;
  run(positionals: string[], flags: Flags): Promise<number | void>;
}

const need = (value: string | undefined, what: string): string => {
  if (!value) throw new ByroteError("CONFIG", `missing ${what}`);
  return value;
};

/** JSON a person typed, in a flag or in a file. A slip in it is theirs to fix: a usage error that says where, not a stack trace. */
const jsonOf = (text: string, what: string): Json => {
  try {
    return JSON.parse(text) as Json;
  } catch (error) {
    throw new ByroteError("CONFIG", `${what} is not JSON: ${(error as Error).message}`);
  }
};

/** A file a person named. */
const readText = (path: string, what: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ByroteError("CONFIG", `cannot read ${what} ${path}: ${code === "ENOENT" ? "there is no such file" : code === "EISDIR" ? "it is a folder" : (error as Error).message}`);
  }
};

/** A number a person typed. `Number("abc")` is NaN, and NaN days of retention deletes nothing without saying so. */
const numberOf = (value: string | boolean | undefined, what: string, { whole = true, min = 0, max = Number.MAX_SAFE_INTEGER } = {}): number => {
  // Digits only: Number() also reads "0x10", "1e3" and " 7 ", and a person who typed one of those meant something else.
  const n = typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || (whole && !Number.isInteger(n)) || n < min || n > max) {
    throw new ByroteError("CONFIG", `${what} takes ${whole ? "a whole number" : "a number"} of ${min} or more${max === Number.MAX_SAFE_INTEGER ? "" : `, up to ${max}`}, not ${JSON.stringify(value)}`);
  }
  return n;
};
const PORT = { max: 65_535 };

/** Which agent or API does the thinking. Without it: the config, or the first agent CLI found. */
const AGENT_FLAGS: Options = { agent: { type: "string" }, model: { type: "string" } };
type Flags = Record<string, string | boolean | undefined>;
function agentOption(flags: Flags): { agent?: LlmConfig } {
  if (flags.agent) return { agent: llmConfig(flags.agent as string, (flags.model as string | undefined) ?? null) };
  if (flags.model) throw new ByroteError("CONFIG", "--model needs --agent");
  return {};
}

async function withProject<T>(fn: (project: Byrote) => Promise<T>, flags: Flags = {}): Promise<T> {
  const project = await Byrote.open(agentOption(flags));
  try {
    return await fn(project);
  } finally {
    await project.close();
  }
}

/** Approvals carry a name. `--by` sets it; otherwise it is the account at the keyboard. */
const person = (flags: Flags): string => (flags.by as string | undefined) ?? userInfo().username;

const commands: Record<string, Command> = {
  demo: {
    usage: "demo [payouts-to-sheet|invoice-matching|ticket-triage] [--live] [--agent <a>] [--yes]",
    about: "The whole loop on local data, in a new folder. Only --live and ticket-triage call a model",
    options: { live: { type: "boolean" }, yes: { type: "boolean", short: "y" }, dir: { type: "string" }, ...AGENT_FLAGS },
    run: ([name], flags) => demo({ ...agentOption(flags), name: name ?? "payouts-to-sheet", live: flags.live === true, yes: flags.yes === true, ...(flags.dir ? { dir: flags.dir as string } : {}) }),
  },

  init: {
    usage: "init",
    about: `Write ${CONFIG_FILE} for this folder`,
    async run() {
      const path = join(process.cwd(), CONFIG_FILE);
      if (existsSync(path)) throw new ByroteError("CONFIG", `${CONFIG_FILE} already exists`);
      const inherited = existsSync(join(process.cwd(), ".mcp.json"));
      writeFileSync(path, `${JSON.stringify({
        ...(inherited ? {} : { mcpServers: {} }),
        policy: { defaults: { read: "allow", write: "ask" }, rules: [] },
      }, null, 2)}\n`);
      say(`Wrote ${CONFIG_FILE}. ${inherited ? "MCP servers come from .mcp.json." : "Add your MCP servers to it, in the same format as .mcp.json."}`);
      say(ink.dim("Next: byrote record <name> \"<the task>\""));
    },
  },

  record: {
    usage: 'record <name> "<task>" [--code [--cron \'<expr>\' | --webhook /path | --trigger <file.json>]] [--agent claude|codex|opencode|pi] [--model <m>] [--allow-writes]',
    about: "Let an agent do the task once, and keep every call it makes. --code: the model writes the module, and its run is the recording",
    options: { "allow-writes": { type: "boolean" }, code: { type: "boolean" }, cron: { type: "string" }, timezone: { type: "string" }, webhook: { type: "string" }, trigger: { type: "string" }, quiet: { type: "boolean", short: "q" }, ...AGENT_FLAGS },
    run: ([name, task], flags) => withProject((project) => flags.code
      ? recordCodeCommand(project, need(name, "a name"), need(task, "a task"), flags)
      : recordCommand(project, need(name, "a name"), need(task, "a task"), flags["allow-writes"] === true), flags),
  },

  import: {
    usage: "import <file> [--name <name>] [--task <text>] [--allow-other-tools]",
    about: "Add a recording: a trace.json from byrote export, or (experimental) a Claude Code session file",
    options: { name: { type: "string" }, task: { type: "string" }, "allow-other-tools": { type: "boolean" } },
    run: ([file], flags) => withProject(async (project) => {
      const text = readText(need(file, "a file: a trace.json, or a Claude Code session (~/.claude/projects/<folder>/<session>.jsonl)"), "the file");
      const exported = await project.importRecording(text, flags.name ? { name: flags.name as string } : {});
      if (exported) return say(`Imported ${exported.name} (${exported.calls.length} calls).`);
      const { trace, dropped } = await project.importSession(text, {
        name: need(flags.name as string | undefined, "--name for the workflow"), allowOtherTools: flags["allow-other-tools"] === true, ...(flags.task ? { task: flags.task as string } : {}),
      });
      title("import", `${trace.name} · ${trace.source} · ${trace.model}`);
      say(wrap(clip(trace.task, 400)).join("\n"));
      say();
      for (const call of trace.calls) say(`${call.error ? ink.fail("✗") : ink.ok("→")} ${ink.bold(call.tool)} ${ink.dim(short(call.args, Math.max(20, (process.stdout.columns ?? 100) - call.tool.length - 12)))}${call.effect === "write" ? ink.accent("  write") : ""}`);
      if (dropped.length) say(ink.accent(`Left out, because byrote cannot replay them: ${dropped.join(", ")}`));
      say(ink.dim("─".repeat(58)));
      say(`imported ${ink.bold(String(trace.calls.length))} calls  ${ms(trace.durationMs)}  ${count(totalInput(trace.usage) + trace.usage.outputTokens || null)} tokens  cost not in the file`);
      say("Secrets were redacted. Nothing was sent anywhere. The recording is only as right as the session was: read it before you approve.");
      say(ink.dim(`Next: byrote compile ${trace.name}`));
    }),
  },

  proxy: {
    usage: "proxy <name> [--allow-writes]",
    about: "Record from your own agent: an MCP server that wraps your MCP servers",
    options: { "allow-writes": { type: "boolean" }, task: { type: "string" } },
    run: ([name], flags) => withProject(async (project) => {
      const transport = await project.tools();
      // stdout belongs to the protocol here, and the client has its own permission prompts.
      const recorder = new Recorder(transport, project.config, async () => flags["allow-writes"] === true);
      const startedAt = Date.now();
      await serveStdio(transport.tools(), recorder.call);
      if (recorder.calls.length === 0) return;
      await project.store.saveTrace(recorder.trace({ name: need(name, "a name"), task: (flags.task as string | undefined) ?? need(name, "a name"), source: "mcp-proxy", model: "unknown", startedAt }));
    }),
  },

  mcp: {
    usage: "mcp [--allow-writes]",
    about: "Serve approved, exposed workflows to your agent as MCP tools (stdio)",
    options: { "allow-writes": { type: "boolean" } },
    run: (_, flags) => withProject(async (project) => {
      // Runs a dead client left behind continue now, from their journal.
      await (await project.runtime()).sweep();
      await serveToolset(toolbox(agentAccess(project, { allowWrites: flags["allow-writes"] === true })), INSTRUCTIONS);
    }),
  },
  expose: {
    usage: "expose <workflow>",
    about: "Let agents call this workflow as one MCP tool",
    run: ([name]) => withProject(async (project) => {
      refuseAgents("expose a workflow");
      const workflow = need(name, "a workflow");
      const clash = (await project.store.listWorkflows()).find((item) => item.exposed && item.name !== workflow && toolName(item.name) === toolName(workflow));
      if (clash || toolName(workflow).startsWith("byrote_")) throw new ByroteError("STATE", `the tool name ${toolName(workflow)} is taken${clash ? ` by ${clash.name}` : ""}`);
      await project.store.setExposed(workflow, true);
      const active = await project.store.activeVersion(workflow);
      say(`${ink.ok("✓")} Agents connected through \`byrote mcp\` ${active === null ? "will see" : "now see"} ${ink.bold(toolName(workflow))}${active === null ? " once a version is approved" : ""}.`);
    }),
  },
  unexpose: {
    usage: "unexpose <workflow>",
    about: "Take it away from agents again",
    run: ([name]) => withProject(async (project) => {
      await project.store.setExposed(need(name, "a workflow"), false);
      say(`Agents no longer see ${name}.`);
    }),
  },

  compile: {
    usage: "compile <recording...> [--only] [--cron '<expr>' | --webhook /path | --trigger <file.json>] [--as <workflow>] [--agent <a>] [--model <m>]",
    about: "Turn recordings into one typed module, and check it against each",
    options: { cron: { type: "string" }, timezone: { type: "string" }, webhook: { type: "string" }, trigger: { type: "string" }, as: { type: "string" }, only: { type: "boolean" }, quiet: { type: "boolean", short: "q" }, ...AGENT_FLAGS },
    run: (refs, flags) => withProject(async (project) => {
      const name = need(refs[0], "the name of a recording");
      const trace = await project.trace(name);
      const earlier = flags.only ? [] : await project.recordings((flags.as as string | undefined) ?? trace.name);
      const count = new Set([...earlier.map((each) => each.id), ...(await Promise.all(refs.map((ref) => project.trace(ref)))).map((each) => each.id)]).size;
      title("compile", count === 1 ? `${trace.name} · ${trace.calls.length} calls → 1 module` : `${(flags.as as string | undefined) ?? trace.name} · ${count} recordings → 1 module`);
      const ticker = new Ticker();
      const started = Date.now();
      let now = "generating";
      const timer = setInterval(() => ticker.set(`${ink.accent("●")} ${ink.bold(ms(Date.now() - started))}  ${ink.dim(now)}`), 100);
      const trigger = readTrigger(flags);
      const result = await project.compile(refs, {
        ...(flags.as ? { name: flags.as as string } : {}),
        ...(flags.only ? { only: true } : {}),
        ...(trigger ? { trigger } : {}),
        onProgress: ({ try: n, stage, problems }) => {
          now = `${stage}, try ${n}`;
          if (problems?.length) ticker.print(`${ink.accent("!")} try ${n}: ${clip(problems[0]!, 100)}${problems.length > 1 ? ink.dim(` (+${problems.length - 1})`) : ""}`);
        },
      }).finally(() => {
        clearInterval(timer);
        ticker.stop();
      });
      const { version, report } = result;
      if (!flags.quiet) say(highlight(version.source));
      say(ink.dim("─".repeat(58)));
      say(`${version.workflow} ${ink.bold(`v${version.version}`)}  ${ink.dim(version.hash.slice(0, 12))}  ${ms(result.durationMs)}, ${usd(result.costUsd)}, ${result.tries} ${result.tries === 1 ? "try" : "tries"}`);
      if (report.status === "failed") {
        report.checks.filter((check) => check.status === "fail").forEach(checkLine);
        return 1;
      }
      if (report.coverage) say(ink.dim(`covers ${report.coverage.paths} ${report.coverage.paths === 1 ? "path" : "paths"} from ${report.coverage.recordings} ${report.coverage.recordings === 1 ? "recording" : "recordings"}`));
      say(ink.dim(`Next: byrote verify ${version.workflow}`));
    }, flags),
  },

  verify: {
    usage: "verify <workflow> [--version <n>] [--offline]",
    about: "Judge a version against the recording, then against live data with writes held back",
    options: { version: { type: "string" }, offline: { type: "boolean" } },
    run: ([name], flags) => withProject(async (project) => {
      const workflow = need(name, "a workflow");
      const version = await project.version(workflow, flags.version === undefined ? undefined : numberOf(flags.version, "--version", { min: 1 }));
      title("verify", `${workflow} v${version.version} · no model grades this`);
      const { report, approvalId } = await project.verify(workflow, { version: version.version, live: !flags.offline, onCheck: checkLine });
      return showVerdict(project, report, approvalId);
    }),
  },

  approve: {
    usage: "approve <approval|workflow> [--by <name>] [--note <text>] [--already-done [--output <json>]]",
    about: "Approve a version, a held write, or a paused step",
    options: { by: { type: "string" }, note: { type: "string" }, "already-done": { type: "boolean" }, output: { type: "string" }, yes: { type: "boolean", short: "y" } },
    run: ([ref], flags) => decide(need(ref, "an approval id or a workflow"), true, flags),
  },
  reject: {
    usage: "reject <approval|workflow> [--by <name>] [--note <text>]",
    about: "Say no",
    options: { by: { type: "string" }, note: { type: "string" } },
    run: ([ref], flags) => decide(need(ref, "an approval id or a workflow"), false, flags),
  },
  approvals: {
    usage: "approvals",
    about: "Everything waiting for a person",
    run: () => withProject(async (project) => {
      const pending = await project.store.listApprovals({ status: "pending" });
      if (!pending.length) return say("Nothing is waiting.");
      for (const approval of pending) showApproval(approval);
    }),
  },

  run: {
    usage: "run <workflow> [--input <json>]",
    about: "Run the active version. No model, except for explicit llm() steps",
    options: { input: { type: "string" }, json: { type: "boolean" } },
    run: ([name], flags) => withProject(async (project) => {
      const workflow = need(name, "a workflow");
      const runtime = await project.runtime();
      const started = await runtime.start(workflow, flags.input === undefined ? {} : jsonOf(flags.input as string, "--input"));
      if (!flags.json) title("run", `${workflow} v${started.version} · ${started.id}`);
      return finish(project, started.id, flags.json === true, true);
    }),
  },
  resume: {
    usage: "resume <run>",
    about: "Continue a run whose process died",
    run: ([id]) => withProject(async (project) => {
      const runId = need(id, "a run id");
      await (await project.runtime()).recover(runId);
      title("resume", runId);
      return finish(project, runId, false);
    }),
  },
  runs: {
    usage: "runs [workflow] [--json]",
    about: "Recent runs",
    options: { json: { type: "boolean" } },
    run: ([workflow], flags) => withProject(async (project) => {
      const runs = await project.store.listRuns(workflow ? { workflow } : {});
      if (flags.json) {
        const rows = runs.map(({ id, workflow, version, status, trigger, activeMs, createdAt }) =>
          ({ id, workflow, version, status, trigger, activeMs, createdAt }));
        return say(JSON.stringify(rows, null, 2));
      }
      for (const run of runs) {
        say(`${status(run)} ${run.id}  ${pad(`${run.workflow} v${run.version}`, 28)} ${pad(run.trigger, 8)} ${pad(ms(run.activeMs), 8)} ${ink.dim(new Date(run.createdAt).toISOString())}`);
      }
    }),
  },
  timeline: {
    usage: "timeline <run> [--json]",
    about: "Every step of a run, with timing and cost",
    options: { json: { type: "boolean" } },
    run: ([id], flags) => withProject(async (project) => {
      const run = await project.store.getRun(need(id, "a run id"));
      if (!run) throw new ByroteError("NOT_FOUND", `run ${id} does not exist`);
      const entries = await timeline(project.store, run);
      if (flags.json) return say(JSON.stringify({ run, steps: entries }, null, 2));
      title("timeline", `${run.workflow} v${run.version} · ${run.id}`);
      timelineLines(entries).forEach((line) => say(line));
      showRun(run);
    }),
  },
  receipt: {
    usage: "receipt <workflow> [--json|--markdown]",
    about: "Agent run vs compiled runs: time, tokens, dollars",
    options: { json: { type: "boolean" }, markdown: { type: "boolean" } },
    run: ([name], flags) => withProject(async (project) => {
      if (flags.json && flags.markdown) throw new ByroteError("CONFIG", "choose either --json or --markdown");
      const found = await receipt(project.store, need(name, "a workflow"));
      if (!found) throw new ByroteError("NOT_FOUND", `${name} has no completed run yet`);
      if (flags.json) return say(JSON.stringify(found, null, 2));
      if (flags.markdown) return say(receiptLines(found, "markdown").join("\n"));
      say();
      receiptLines(found).forEach((line) => say(line));
      say();
    }),
  },

  investigations: {
    usage: "investigations",
    about: "Failures, grouped by workflow, step and error",
    run: () => withProject(async (project) => {
      const found = await project.store.listInvestigations();
      if (!found.length) return say("No failures on record.");
      for (const item of found) {
        say(`${item.status === "resolved" ? ink.ok("✓") : ink.fail("✗")} ${item.id}  ${item.workflow} v${item.lastVersion} · ${item.step} · ${ink.bold(item.errorCode)} ×${item.count}  ${ink.dim(item.status)}`);
        say(`    ${ink.dim(clip(item.message, 160))}`);
      }
    }),
  },
  repair: {
    usage: "repair <investigation> [--keep-run-out] [--agent <a>] [--model <m>]",
    about: "Have a fix proposed, verified and shown as a diff. You approve it",
    options: { "keep-run-out": { type: "boolean" }, ...AGENT_FLAGS },
    run: ([id], flags) => withProject(async (project) => {
      title("repair", need(id, "an investigation id"));
      const ticker = new Ticker();
      const result = await project.repair(id!, (message) => ticker.set(ink.dim(`${message}…`)), flags["keep-run-out"] ? { addRun: false } : {});
      ticker.stop();
      say(result.explanation);
      say();
      for (const line of unifiedDiff(result.before.source, result.version.source).split("\n")) {
        say(line.startsWith("+") ? ink.ok(line) : line.startsWith("-") ? ink.fail(line) : ink.dim(line));
      }
      say();
      result.report.checks.forEach(checkLine);
      say();
      say(`Proposed ${ink.bold(`v${result.version.version}`)}; v${result.before.version} stays active until you run:`);
      say(`  byrote approve ${result.approvalId}`);
    }, flags),
  },
  diff: {
    usage: "diff <workflow> <from> <to>",
    about: "Compare two versions",
    run: ([name, from, to]) => withProject(async (project) => {
      const workflow = need(name, "a workflow");
      // Read both numbers before either version is fetched: a slip in the second must not leave the first fetch unwatched.
      const versions = [from, to].map((n) => numberOf(need(n, "two versions"), "a version", { min: 1 }));
      const [a, b] = await Promise.all(versions.map((n) => project.store.getVersion(workflow, n)));
      say(unifiedDiff(a!.source, b!.source) || "No difference.");
    }),
  },

  serve: {
    usage: "serve [--port 8321] [--host 127.0.0.1]",
    about: "Run triggers (cron, webhook, poll), resume runs, apply retention",
    options: { port: { type: "string" }, host: { type: "string" } },
    run: (_, flags) => withProject(async (project) => {
      const worker = await project.worker((event) => say(`${ink.dim(new Date().toISOString())} ${event.type === "error" ? ink.fail(event.type) : event.type} ${[event.workflow, event.runId, event.message].filter(Boolean).join(" · ")}`));
      // This machine only, unless told otherwise: the webhook port takes requests from whoever can reach it.
      const host = listenHost(flags.host as string | undefined, process.env);
      const port = await worker.start(flags.port === undefined ? 8321 : numberOf(flags.port, "--port", PORT), host);
      say(`byrote is serving ${ink.bold(project.config.tenant)} on ${host.includes(":") ? `[${host}]` : host}:${port} ${ink.dim(`(${project.store.db.dialect})`)}`);
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      await worker.stop();
    }),
  },
  server: {
    usage: "server [--port 8321] [--host 127.0.0.1]",
    about: "Serve the platform protocol: every tenant of an agent platform, over HTTP",
    options: { port: { type: "string" }, host: { type: "string" } },
    run: async (_, flags) => {
      const key = process.env.BYROTE_API_KEY ?? "";
      if (key.length < 16) {
        // A first run, not a fault: one line that says what to do, no usage text.
        process.stderr.write(`byrote server needs BYROTE_API_KEY${key ? " of 16 characters or more" : ""}. Make one with: export BYROTE_API_KEY=$(openssl rand -hex 32)\n`);
        return EXIT.usage;
      }
      const { startPlatformServer } = await import("../platform/start.js");
      const started = await startPlatformServer({
        env: process.env, port: flags.port !== undefined ? numberOf(flags.port, "--port", PORT) : process.env.PORT !== undefined ? numberOf(process.env.PORT, "PORT", PORT) : 8321, ...(flags.host ? { host: flags.host as string } : {}), log: say,
      });
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      // Work still in flight, a tool or model call that takes a minute, must not hold the process up: its intent is
      // journaled, and the next start resumes it or fails it. Set before close(), which waits for that work.
      // Unref'd, so a clean stop exits at once without it.
      setTimeout(() => {
        process.stderr.write("byrote server stopped with work in flight: the next start picks it up from the journal\n");
        process.exit(0);
      }, 2_000).unref();
      await started.close();
      return 0;
    },
  },
  recordings: {
    usage: "recordings <workflow> [--drop <recording>]",
    about: "The recordings a workflow compiles from, and the paths they cover",
    options: { drop: { type: "string" } },
    run: ([name], flags) => withProject(async (project) => {
      const workflow = need(name, "a workflow");
      if (flags.drop) {
        const trace = await project.trace(flags.drop as string);
        if (!(await project.store.dropRecording(workflow, trace.id))) throw new ByroteError("NOT_FOUND", `${trace.id} is not one of ${workflow}'s recordings`);
        say(`${trace.id} no longer joins ${workflow}'s compiles. The versions verified against it keep it.`);
        return 0;
      }
      const traces = await project.recordings(workflow);
      if (traces.length === 0) return void say(`${workflow} has no recording yet.`);
      for (const trace of traces) {
        const writes = trace.calls.filter((call) => call.effect === "write" && call.error === undefined).length;
        const from = trace.run ? `run ${trace.run.id}${trace.run.completedBy ? ", finished by an agent" : ", failed"}` : `${trace.source}, ${trace.model}`;
        say(`${pad(trace.id, 24)} ${new Date(trace.startedAt).toISOString().slice(0, 16).replace("T", " ")}  ${pad(`${trace.calls.length} calls, ${writes} ${writes === 1 ? "write" : "writes"}`, 22)} ${ink.dim(from)}`);
      }
      const latest = (await project.store.activeVersion(workflow)) ?? (await project.store.latestVersion(workflow));
      const report = latest === null ? null : await project.store.latestVerification(workflow, latest);
      if (report?.coverage) say(ink.dim(`v${latest} covers ${report.coverage.paths} ${report.coverage.paths === 1 ? "path" : "paths"} from ${report.coverage.recordings} ${report.coverage.recordings === 1 ? "recording" : "recordings"}`));
    }),
  },
  list: {
    usage: "list",
    about: "Workflows and their active version",
    run: () => withProject(async (project) => {
      for (const item of await project.store.listWorkflows()) {
        say(`${item.activeVersion === null ? ink.dim("○") : ink.ok("●")} ${pad(item.name, 28)} ${pad(item.activeVersion === null ? "not active" : `v${item.activeVersion}`, 11)} ${ink.dim(`latest v${item.latestVersion} · ${item.runs} runs`)}`);
      }
    }),
  },
  show: {
    usage: "show <workflow> [--version <n>]",
    about: "Print a version's source",
    options: { version: { type: "string" } },
    run: ([name], flags) => withProject(async (project) => say((await project.version(need(name, "a workflow"), flags.version === undefined ? undefined : numberOf(flags.version, "--version", { min: 1 }))).source.trimEnd())),
  },
  export: {
    usage: "export <recording>",
    about: "Print a recording as JSON",
    run: ([name]) => withProject(async (project) => say(JSON.stringify(toRecordingFile(await project.trace(need(name, "a recording"))), null, 2))),
  },
  prune: {
    usage: "prune [--days 30]",
    about: "Delete old runs and unused recordings. Versions are kept",
    options: { days: { type: "string" } },
    run: (_, flags) => withProject(async (project) => {
      const removed = await (await project.runtime()).prune(flags.days === undefined ? project.config.retentionDays : numberOf(flags.days, "--days", { whole: false }));
      say(`Deleted ${removed.runs} runs, ${removed.steps} steps, ${removed.traces} recordings.`);
    }),
  },
  doctor: {
    usage: "doctor",
    about: "Check the sandbox, the database, the tool servers and the agents",
    async run() {
      const config = loadConfig();
      const check = async (name: string, fn: () => Promise<string>) => {
        try {
          checkLine({ id: name, title: name, status: "pass", detail: await fn() });
          return true;
        } catch (error) {
          checkLine({ id: name, title: name, status: "fail", detail: (error as Error).message });
          return false;
        }
      };
      title("doctor", config.root);
      const results = [
        await check("sandbox", async () => {
          const driver = await assertSandbox(config.sandbox.driver);
          return `${driver}, empty environment, no file access${driver === "quickjs" && config.sandbox.driver === "auto" ? `. ${QUICKJS_NOTE}` : ""}`;
        }),
        await withProject(async (project) => [
          await check("database", async () => (project.store.db.dialect === "postgres" ? "postgres, DBOS Transact" : "sqlite, local engine")),
          await check("tools", async () => `${(await project.tools()).tools().length} from ${Object.keys(config.mcpServers).length} servers`),
          await check("model", async () => {
            const { provider, model } = config.llm.compile;
            return `${provider}, ${model ?? "its default model"}. Agents found: ${installedAgents().join(", ") || "none"}`;
          }),
        ].every(Boolean)),
      ];
      return results.every(Boolean) ? 0 : 1;
    },
  },
};

// ── pieces shared by commands ────────────────────────────────────────────────

export async function recordCommand(project: Byrote, name: string, task: string, allowWrites: boolean): Promise<void> {
  const provider = await project.provider("agent");
  title("record", `${name} · ${provider.id} · ${provider.model}`);
  say(wrap(clip(task, 400)).join("\n"));
  say();
  const ticker = new Ticker();
  const started = Date.now();
  let usage = "";
  const tick = () => ticker.set(`${ink.accent("●")} ${ink.bold(ms(Date.now() - started))}${usage}`);
  const timer = setInterval(tick, 100);
  try {
    const trace = await project.record({
      name, task,
      confirm: async (tool, args, reason) => {
        if (allowWrites) return true;
        clearInterval(timer);
        ticker.stop();
        return confirm(`${ink.accent("write")} ${tool} ${short(args)} ${ink.dim(`(${reason})`)}`);
      },
      onEvent: (event) => {
        if (event.type === "usage") usage = ink.dim(`  ${count(totalInput(event.usage) + event.usage.outputTokens)} tokens${event.costUsd === null ? "" : `  ${usd(event.costUsd)}`}`);
        else for (const line of event.text.split("\n").filter((text) => text.trim())) ticker.print(ink.dim(`  ${clip(line, Math.min(110, (process.stdout.columns ?? 110) - 4))}`));
        tick();
      },
      onCall: (call) => ticker.print(`${call.error ? ink.fail("✗") : ink.ok("→")} ${ink.bold(call.tool)} ${ink.dim(short(call.args, Math.max(20, (process.stdout.columns ?? 100) - call.tool.length - 12)))}${call.effect === "write" ? ink.accent("  write") : ""}${call.error ? `\n    ${ink.fail(clip(call.error, 120))}` : ""}`),
    });
    clearInterval(timer);
    ticker.stop();
    say(ink.dim("─".repeat(58)));
    say(`recorded ${ink.bold(String(trace.calls.length))} calls  ${ms(trace.durationMs)}  ${count(totalInput(trace.usage) + trace.usage.outputTokens || null)} tokens  ${ink.bold(trace.costUsd === null ? "cost not reported" : usd(trace.costUsd))}`);
    say(ink.dim(`Next: byrote compile ${name}`));
  } finally {
    clearInterval(timer);
    ticker.stop();
  }
}

export async function recordCodeCommand(project: Byrote, name: string, task: string, flags: Flags): Promise<number | void> {
  const provider = await project.provider("agent");
  title("record --code", `${name} · ${provider.id} · ${provider.model}`);
  say(wrap(clip(task, 400)).join("\n"));
  say();
  const ticker = new Ticker();
  const started = Date.now();
  let now = "writing, try 1";
  const tick = () => ticker.set(`${ink.accent("●")} ${ink.bold(ms(Date.now() - started))}  ${ink.dim(now)}`);
  const timer = setInterval(tick, 100);
  const pause = () => {
    clearInterval(timer);
    ticker.stop();
  };
  const trigger = readTrigger(flags);
  const allow = flags["allow-writes"] === true;
  try {
    const { recording, compiled } = await project.recordCode({
      name, task, ...(trigger ? { trigger } : {}),
      confirm: async (tool, args, reason) => {
        if (allow) return true;
        pause();
        return confirm(`${ink.accent("read")} ${tool} ${short(args)} ${ink.dim(`(${reason})`)}`);
      },
      confirmWrites: async (writes) => {
        pause();
        say(`The module ran. It would make ${writes.length} ${writes.length === 1 ? "write" : "writes"}:`);
        for (const write of writes) say(`  ${ink.accent("write")} ${ink.bold(write.tool)} ${ink.dim(short(write.args, Math.max(20, (process.stdout.columns ?? 100) - write.tool.length - 12)))}`);
        if (allow) return true;
        return confirm("Send these writes now, once, and keep this run as the recording?");
      },
      onProgress: ({ try: n, stage, detail }) => {
        now = `${stage}, try ${n}`;
        if (stage === "failed" || stage === "ran") ticker.print(`${stage === "failed" ? ink.accent("!") : ink.ok("→")} try ${n}: ${stage === "ran" ? "ran to the end" : "stopped"}${detail ? `, ${clip(detail, 100)}` : ""}`);
        tick();
      },
      onCompile: ({ try: n, stage, problems }) => {
        if (problems?.length) say(`${ink.accent("!")} verify, try ${n}: ${clip(problems[0]!, 100)}`);
        else if (stage === "generating") say(ink.dim(`The module failed verification. Asking the model to fix it from the recording, try ${n}.`));
      },
    });
    pause();
    const { trace } = recording;
    const { version, report } = compiled;
    const tokens = totalInput(recording.usage) + recording.usage.outputTokens + totalInput(compiled.usage) + compiled.usage.outputTokens;
    const cost = recording.costUsd === null || compiled.costUsd === null ? null : recording.costUsd + compiled.costUsd;
    if (!flags.quiet) say(highlight(version.source));
    say(ink.dim("─".repeat(58)));
    say(`recorded ${ink.bold(String(trace.calls.length))} calls from ${recording.tries} ${recording.tries === 1 ? "module" : "modules"}  ${ms(Date.now() - started)}  ${count(tokens || null)} tokens  ${ink.bold(cost === null ? "cost not reported" : usd(cost))}`);
    say(`${version.workflow} ${ink.bold(`v${version.version}`)}  ${ink.dim(version.hash.slice(0, 12))}  ${compiled.tries === 1 ? "as the model wrote it" : `fixed from the recording in ${compiled.tries - 1} ${compiled.tries === 2 ? "try" : "tries"}`}`);
    if (report.status === "failed") {
      report.checks.filter((check) => check.status === "fail").forEach(checkLine);
      return 1;
    }
    say(ink.dim(`Next: byrote verify ${version.workflow}`));
  } finally {
    pause();
  }
}

export async function showVerdict(project: Byrote, report: VerificationReport, approvalId: string | null): Promise<number> {
  say();
  if (report.status === "failed") {
    say(ink.fail("Not verified. This version cannot be activated."));
    return 1;
  }
  for (const write of report.writes.slice(0, 6)) {
    say(`${ink.dim("would write")} ${ink.bold(write.tool)} ${ink.dim(short(write.args, Math.max(20, Math.min(90, (process.stdout.columns ?? 100) - write.tool.length - 28))))}  ${write.decision === "allow" ? "" : ink.accent(write.decision === "ask" ? "asks each time" : "denied")}`);
  }
  if (report.writes.length > 6) say(ink.dim(`…and ${report.writes.length - 6} more`));
  const approval = approvalId ? await project.store.getApproval(approvalId) : null;
  if (approval?.status === "approved") say(`Verified. Already approved by ${approval.decidedBy}.`);
  else say(`Verified. A person activates it: ${ink.bold(`byrote approve ${approval?.workflow}`)}`);
  return 0;
}

/**
 * Agents with a shell can type commands too. This catches the ones that say who they are. It is a
 * speed bump, not a boundary: see docs/threat-model.md for the setup that is one.
 */
const AGENT_MARKS = ["CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID", "OPENCODE", "PI_CODING_AGENT"];
function refuseAgents(what: string): void {
  const mark = AGENT_MARKS.find((name) => process.env[name]);
  if (mark) throw new ByroteError("POLICY_DENIED", `an agent started this command (${mark} is set), and only a person can ${what}. Run it in your own terminal.`);
}

/** An approval id, or a workflow name meaning "its version that is waiting". */
async function decide(ref: string, approved: boolean, flags: Flags): Promise<number> {
  refuseAgents(approved ? "approve" : "reject");
  return withProject(async (project) => {
    let approval = ref.startsWith("apr_") ? await project.store.getApproval(ref) : null;
    if (!approval) approval = (await project.store.listApprovals({ kind: "version", workflow: ref, status: "pending" })).at(-1) ?? null;
    if (!approval) throw new ByroteError("NOT_FOUND", `nothing called ${ref} is waiting for approval`);
    if (approved && approval.kind === "version") {
      await showEvidence(project, approval.workflow, approval.version);
      if (process.stdin.isTTY && !flags.yes && !(await confirm(`Activate ${approval.workflow} v${approval.version}?`))) return 1;
    }
    const response: Json | undefined = flags["already-done"]
      ? { alreadyDone: true, ...(flags.output === undefined ? {} : { output: jsonOf(flags.output as string, "--output") }) }
      : undefined;
    const decided = await project.decide(approval.id, {
      approved, by: person(flags), ...(flags.note ? { note: flags.note as string } : {}), ...(response ? { response } : {}),
    });
    if (decided.kind === "version") {
      say(approved ? `${ink.ok("✓")} ${decided.workflow} ${ink.bold(`v${decided.version}`)} is active. Approved by ${decided.decidedBy}.` : `Rejected ${decided.workflow} v${decided.version}.`);
      return 0;
    }
    say(`${approved ? "Approved" : "Rejected"} by ${decided.decidedBy}. Continuing ${decided.runId}.`);
    return finish(project, decided.runId!, false);
  });
}

/**
 * What the agent did, next to the question. Checks prove the module repeats the recording. Only
 * the person reading this can tell whether the recording was right.
 */
async function showEvidence(project: Byrote, workflow: string, version: number): Promise<void> {
  const { traceId } = await project.store.getVersion(workflow, version);
  const trace = traceId ? await project.store.getTrace(traceId) : null;
  if (!trace) return;
  // Tool output ends up here: control characters could rewrite what the approver sees.
  const plain = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  const block = (lines: string[], most = 40) => {
    for (const line of lines.slice(0, most)) say(wrap(plain(line), 4).join("\n"));
    if (lines.length > most) say(ink.dim(`    and ${lines.length - most} more lines: byrote export ${trace.name}`));
  };
  title("approve", `${workflow} v${version} · repeats what was recorded`);
  say(`task, recorded ${new Date(trace.startedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  block(trace.task.split("\n"));
  for (const call of trace.calls.filter((item) => item.error === undefined)) {
    say(`${call.effect === "write" ? ink.accent("wrote") : "read "} ${ink.bold(call.tool)}`);
    block(fields(call.args));
  }
  if (trace.finalText) {
    say("the agent's summary");
    block(trace.finalText.split("\n"));
  }
  say();
  say(`Read the dates, amounts and names above. If the recording is wrong, every run will be wrong in the same way.`);
  say();
}

/** `launched`: this process started the run, so its age at the end is what a person waited for. */
export async function finish(project: Byrote, runId: string, json: boolean, launched = false): Promise<number> {
  const runtime = await project.runtime();
  let run = await runtime.wait(runId);
  let asked = false;
  while (run.status === "waiting" && process.stdin.isTTY && !json) {
    asked = true;
    const approval = (await project.store.listApprovals({ status: "pending" })).find((item) => item.runId === run.id);
    if (!approval || approval.kind === "in_doubt") break;
    showApproval(approval);
    const yes = await confirm("Approve?");
    await runtime.decide(approval.id, { approved: yes, by: userInfo().username });
    run = await runtime.wait(runId);
  }
  // Time spent waiting for a person is not the workflow's.
  if (launched && !asked && run.status === "completed") {
    run = { ...run, processMs: Math.round(process.uptime() * 1000) };
    await project.store.noteProcessTime(run.id, run.processMs!);
  }
  if (json) {
    say(JSON.stringify(run, null, 2));
  } else {
    timelineLines(await timeline(project.store, run)).forEach((line) => say(line));
    showRun(run);
    if (run.status === "waiting") {
      for (const approval of (await project.store.listApprovals({ status: "pending" })).filter((item) => item.runId === run.id)) showApproval(approval);
    }
    const steps = await project.store.listSteps(run.id);
    const cost = steps.reduce<number | null>((total, step) => addCost(total, step.costUsd), 0);
    const whole = run.processMs === null ? "" : ` (${ms(run.processMs)} with process start)`;
    if (run.status === "completed") say(`${ink.bold(`done in ${ms(run.activeMs)}${whole}, ${usd(cost)}`)}  ${ink.dim(`byrote receipt ${run.workflow}`)}`);
  }
  return run.status === "failed" ? EXIT.failed : run.status === "waiting" ? EXIT.waiting : EXIT.ok;
}

const status = (run: Run): string => (run.status === "completed" ? ink.ok("✓") : run.status === "failed" ? ink.fail("✗") : ink.accent("…"));

function showRun(run: Run): void {
  say(ink.dim("─".repeat(58)));
  if (run.output !== null) say(clip(JSON.stringify(run.output), 240));
  if (run.error) say(`${ink.fail(run.error.code)} at ${run.error.step}${run.error.step === "script" ? `: ${run.error.message}` : ""}`);
  if (run.fallback) {
    say(`${ink.accent("!")} the script stopped at ${run.fallback.failure.step} (${run.fallback.failure.code}), and an agent finished the run for ${usd(run.fallback.costUsd)}. An investigation is open: byrote investigations`);
  }
  if (run.status !== "completed") say(`${status(run)} ${run.status}`);
}

function showApproval(approval: Approval): void {
  say(`${ink.accent("?")} ${ink.bold(approval.title)}  ${ink.dim(`${approval.kind.replace("_", " ")} · ${approval.workflow} v${approval.version}`)}`);
  // A question about a write holds the write and why it is asked about: a person needs both to answer it.
  if (approval.kind !== "version") say(`    ${ink.dim(short(approval.details, approval.kind === "in_doubt" ? 600 : 200))}`);
  say(`    byrote approve ${approval.id}${approval.kind === "in_doubt" ? ink.dim("   send it again (or --already-done)") : ""}`);
}

function readTrigger(flags: Flags): Trigger | null {
  if (flags.cron) return { type: "cron", schedule: flags.cron as string, ...(flags.timezone ? { timezone: flags.timezone as string } : {}) };
  if (flags.webhook) return { type: "webhook", path: flags.webhook as string, secretEnv: "BYROTE_WEBHOOK_SECRET" };
  if (flags.trigger) return jsonOf(readText(flags.trigger as string, "the trigger file"), flags.trigger as string) as unknown as Trigger;
  return null;
}

function help(): void {
  say();
  say(`${ink.bold("byrote")}  ${ink.dim("Code Mode writes code every run. byrote writes it once.")}`);
  say();
  const groups: [string, string[]][] = [
    ["start here", ["demo", "init", "doctor"]],
    ["the loop", ["record", "import", "proxy", "compile", "verify", "approve", "reject", "run"]],
    ["for agents", ["mcp", "expose", "unexpose"]],
    ["operate", ["serve", "server", "approvals", "runs", "timeline", "receipt", "resume", "prune"]],
    ["repair", ["investigations", "repair", "recordings", "diff"]],
    ["inspect", ["list", "show", "export", "import"]],
  ];
  for (const [name, members] of groups) {
    say(ink.accent(name));
    for (const member of members) say(`  ${pad(member, 16)}${ink.dim(commands[member]!.about)}`);
  }
  say();
  say(ink.dim("byrote <command> --help for its options."));
}

export async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === "help" || name === "--help" || name === "-h") {
    help();
    return 0;
  }
  if (name === "--version" || name === "-v") {
    say(VERSION);
    return 0;
  }
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!command) {
    say(`Unknown command "${name}". Try byrote --help.`);
    return EXIT.usage;
  }
  try {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...command.options, help: { type: "boolean", short: "h" } } });
    if (values.help) {
      say(`byrote ${command.usage}\n${ink.dim(command.about)}`);
      return 0;
    }
    return (await command.run(positionals, values as Record<string, string | boolean | undefined>)) ?? 0;
  } catch (error) {
    const code = error instanceof ByroteError ? error.code : (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") ? "USAGE" : null;
    if (!code) throw error;
    process.stderr.write(`${ink.fail(code)} ${(error as Error).message}\n`);
    if (code !== "USAGE" && code !== "CONFIG") return EXIT.failed;
    process.stderr.write(`${ink.dim(`usage: byrote ${command.usage}`)}\n`);
    return EXIT.usage;
  }
}
