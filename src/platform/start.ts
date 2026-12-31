import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { ByroteError } from "../errors.js";
import { assertSandbox } from "../sandbox/host.js";
import { DEFAULT_JOBS } from "./jobs.js";
import { DEFAULT_RECORDINGS, Platform } from "./platform.js";
import { createPlatformServer, expireSends } from "./server.js";

/** `byrote server`, from the environment: only BYROTE_API_KEY is required. */
export async function startPlatformServer(options: { env: NodeJS.ProcessEnv; port: number; host?: string; root?: string; log?: (line: string) => void }): Promise<{ port: number; host: string; platform: Platform; close(): Promise<void> }> {
  const { env } = options;
  const apiKey = env.BYROTE_API_KEY ?? "";
  if (apiKey.length < 16) throw new ByroteError("CONFIG", "set BYROTE_API_KEY to a secret of 16 characters or more: the platform sends it as a bearer token");
  // A limit that does not parse would turn into NaN, and NaN compares false: the limit would be off. Refuse instead.
  const limits = {
    perTenant: whole(env, "BYROTE_RUNS_PER_TENANT", 4, 1), total: whole(env, "BYROTE_RUNS_TOTAL", 32, 1),
    jobsPerTenant: whole(env, "BYROTE_JOBS_PER_TENANT", DEFAULT_JOBS.perTenant, 1), jobsTotal: whole(env, "BYROTE_JOBS_TOTAL", DEFAULT_JOBS.total, 1),
    jobsWaiting: whole(env, "BYROTE_JOBS_WAITING", DEFAULT_JOBS.waiting, 1),
    maxBodyBytes: whole(env, "BYROTE_MAX_BODY_BYTES", undefined, 1), maxOutputBytes: whole(env, "BYROTE_MAX_OUTPUT_BYTES", undefined, 1),
    sendLeaseMs: whole(env, "BYROTE_SEND_LEASE_MS", undefined, 1),
    recordings: whole(env, "BYROTE_MAX_RECORDINGS", DEFAULT_RECORDINGS.count, 1), recordingBytes: whole(env, "BYROTE_MAX_RECORDINGS_BYTES", DEFAULT_RECORDINGS.bytes, 1),
  };
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65_535) throw new ByroteError("CONFIG", `the port must be a number from 0 to 65535, not ${options.port}`);
  // This machine only, unless the operator says otherwise: the image sets 0.0.0.0, where the container is the boundary.
  // An empty value is unset, not "every interface", which is what Node would make of "".
  const host = options.host || env.BYROTE_HOST?.trim() || "127.0.0.1";
  // Refuse to start, rather than fail the first run, when no isolate loads.
  const sandbox = await assertSandbox(env.BYROTE_SANDBOX === "isolated-vm" || env.BYROTE_SANDBOX === "quickjs" ? env.BYROTE_SANDBOX : "auto");
  const root = options.root ?? process.cwd();
  const database = env.BYROTE_DATABASE_URL ?? resolve(root, join(".byrote", "platform.db"));
  const secrets = (env.BYROTE_CALLBACK_SECRETS ?? env.BYROTE_CALLBACK_SECRET ?? "").split(",").map((secret) => secret.trim()).filter(Boolean);
  const platform = await Platform.open({
    database, root,
    callback: env.BYROTE_CALLBACK_URL ? { url: env.BYROTE_CALLBACK_URL, secrets } : null,
    allowPrivateUrls: env.BYROTE_ALLOW_PRIVATE_URLS === "1",
    ...(env.BYROTE_LLM === "callback" || env.BYROTE_LLM === "byrote" ? { llm: env.BYROTE_LLM } : {}),
    concurrency: { perTenant: limits.perTenant!, total: limits.total! },
    jobs: { perTenant: limits.jobsPerTenant!, total: limits.jobsTotal!, waiting: limits.jobsWaiting! },
    recordings: { count: limits.recordings!, bytes: limits.recordingBytes! },
    onEvent: (tenant, event) => event.type === "error" && options.log?.(`${tenant} error ${[event.workflow, event.message].filter(Boolean).join(" · ")}`),
  });
  const server = createPlatformServer(platform, {
    apiKey, ...(env.BYROTE_APPROVER_KEY ? { approverKey: env.BYROTE_APPROVER_KEY } : {}),
    ...(limits.maxBodyBytes !== undefined ? { maxBodyBytes: limits.maxBodyBytes } : {}),
    ...(limits.maxOutputBytes !== undefined ? { maxOutputBytes: limits.maxOutputBytes } : {}),
    ...(limits.sendLeaseMs !== undefined ? { sendLeaseMs: limits.sendLeaseMs } : {}),
  });
  await new Promise<void>((done, fail) => server.once("error", fail).listen(options.port, host, done));
  await platform.startWorkers();
  for (const tenant of await platform.tenantIds()) {
    // One tenant that cannot be opened is that tenant's failure. The server starts for the others.
    await platform.tenant(tenant).then((project) => expireSends(project.store)).catch((error: Error) => options.log?.(`${tenant} error could not be opened at start: ${error.message}`));
  }
  const port = (server.address() as AddressInfo).port;
  options.log?.(`byrote server on ${host.includes(":") ? `[${host}]` : host}:${port} (${platform.dialect}, sandbox ${sandbox})${env.BYROTE_APPROVER_KEY ? "" : ". BYROTE_APPROVER_KEY is not set: the API key can also approve"}`);
  const examples = exampleSecrets(env);
  if (examples.length) {
    options.log?.(`${examples.join(", ")} still ${examples.length === 1 ? "has its" : "have their"} example value from .env.example. Replace ${examples.length === 1 ? "it" : "each"} before byrote listens beyond this machine: openssl rand -hex 32`);
  }
  return {
    port, host, platform,
    async close() {
      const closed = new Promise((done) => server.close(done));
      // Open requests get a moment to end, and are then cut. One that never ends, which needs no key, would otherwise
      // keep the platform from closing in the two seconds the CLI gives it, and jobs that wait would not be told.
      const cut = setTimeout(() => server.closeAllConnections(), 500);
      await closed;
      clearTimeout(cut);
      await platform.close();
    },
  };
}

/** Every secret the server reads that still holds a `change-me` example value. The database password counts. */
export function exampleSecrets(env: NodeJS.ProcessEnv): string[] {
  const example = (value: string | undefined) => (value ?? "").toLowerCase().includes("change-me");
  const found = ["BYROTE_API_KEY", "BYROTE_APPROVER_KEY", "BYROTE_CALLBACK_SECRETS", "BYROTE_CALLBACK_SECRET"].filter((name) => example(env[name]));
  const database = env.BYROTE_DATABASE_URL;
  if (database && /^postgres(ql)?:/.test(database)) {
    let password = "";
    try {
      password = decodeURIComponent(new URL(database).password);
    } catch {
      // A URL that does not parse fails at connect, with its own error.
    }
    if (example(password)) found.push("the password in BYROTE_DATABASE_URL (POSTGRES_PASSWORD)");
  }
  return found;
}

/** A whole number from the environment, at least `min`, or the fallback when unset. Anything else stops the start. */
function whole(env: NodeJS.ProcessEnv, name: string, fallback: number | undefined, min: number): number | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || !Number.isSafeInteger(Number(raw))) {
    throw new ByroteError("CONFIG", `${name} must be a whole number of at least ${min}, not "${raw}"`);
  }
  return Number(raw);
}
