import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ByroteError } from "../errors.js";
import { childEnv, permissionFlags } from "../sandbox/host.js";
import type { JsonSchema } from "../types.js";
import type { buildModule } from "./bundle.js";

/** check-child.ts exits with this when the type-checker passes its heap limit. Not imported from there: that file starts a process. */
const OUT_OF_MEMORY = 3;

type Built = ReturnType<typeof buildModule>;

export interface CheckLimits {
  wallMs: number;
  memoryMb: number;
  sourceBytes: number;
}

/** A module a person would review is a few kB and checks in a fraction of a second. These leave room, and no more. */
export const CHECK_LIMITS: CheckLimits = { wallMs: 20_000, memoryMb: 512, sourceBytes: 256 * 1024 };

// However many compiles are asked for at once, this many type-checkers run, so their memory has a ceiling too.
const AT_ONCE = 4;
let running = 0;
const waiting: (() => void)[] = [];

/**
 * `buildModule`, in a process of its own. A model writes the module, and a tenant chooses the model: forty type
 * aliases in 1 kB are enough to make the type-checker take every byte of the heap, and a process that runs out of
 * heap is killed, not told. Here it is the child that stops; the module is reported as one that does not compile.
 */
export async function buildIsolated(source: string, declarations: string, limits: CheckLimits = CHECK_LIMITS): Promise<Built> {
  if (Buffer.byteLength(source) > limits.sourceBytes) {
    return { module: null, problems: [`workflow.ts is larger than ${limits.sourceBytes} bytes; a workflow is one small file`] };
  }
  if (running >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  else running++;
  try {
    return await check(source, declarations, limits);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

async function check(source: string, declarations: string, limits: CheckLimits): Promise<Built> {
  // The sandbox child's environment and flags: it may read installed packages, and nothing of the project or the host.
  // "quickjs" stands for "no native addon": the type-checker needs none. It does need a thread, for the heap limit.
  const child = fork(childEntry(), [], {
    env: childEnv(),
    execArgv: [...permissionFlags(limits.memoryMb, "quickjs"), "--allow-worker"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "json",
  });
  let wall: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Built>((resolve, reject) => {
      const refused = (why: string) => resolve({ module: null, problems: [`workflow.ts could not be type-checked: ${why}. Write plain types, with no computation in them`] });
      wall = setTimeout(() => refused(`it took longer than ${limits.wallMs} ms`), limits.wallMs);
      child.on("message", (raw: unknown) => {
        const built = read(raw);
        if (built) resolve(built);
        else refused("the type-checker sent a malformed answer");
      });
      child.on("error", (error) => reject(new ByroteError("STATE", `the type-checker could not be started: ${error.message}`)));
      // The child answers and waits to be stopped, so an exit before an answer is always a death.
      child.on("exit", (code, signal) => refused(code === OUT_OF_MEMORY ? `it needed more than ${limits.memoryMb} MB` : `the type-checker stopped (${signal ?? `exit ${code}`})`));
      child.send({ source, declarations, memoryMb: limits.memoryMb }, () => undefined);
    });
  } finally {
    clearTimeout(wall);
    child.removeAllListeners();
    child.on("error", () => undefined);
    child.kill("SIGKILL");
  }
}

/** The child's answer, checked before it is believed: the type-checker ran on a stranger's text. */
function read(raw: unknown): Built | null {
  let parsed: unknown;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { module, problems } = parsed as { module?: unknown; problems?: unknown };
  if (!Array.isArray(problems) || !problems.every((problem): problem is string => typeof problem === "string")) return null;
  if (module === null) return problems.length ? { module: null, problems } : null;
  const { js, inputSchema } = (module ?? {}) as { js?: unknown; inputSchema?: unknown };
  if (problems.length || typeof js !== "string" || typeof inputSchema !== "object" || inputSchema === null || Array.isArray(inputSchema)) return null;
  return { module: { js, inputSchema: inputSchema as JsonSchema }, problems: [] };
}

const here = dirname(fileURLToPath(import.meta.url));

function childEntry(): string {
  const built = join(here, "check-child.js");
  // Under vitest this file is TypeScript; the child always runs the compiled build.
  return existsSync(built) ? built : join(here, "../../dist/compile/check-child.js");
}
