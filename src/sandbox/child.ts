import { serializeError, type ErrorCode } from "../errors.js";
import { assemble } from "./bootstrap.js";
import { openIsolate } from "./drivers.js";
import type { ChildMessage, HostMessage, Isolate, StartMessage } from "./protocol.js";

// This process is started with an empty environment (on Windows, only SystemRoot and WINDIR) under Node's permission model: no
// secrets to read, no files to write, no processes to spawn. It only holds the isolate.
process.env.TZ = "UTC";

let isolate: Isolate | null = null;
// Always a string. Node's IPC acts on its own before any listener sees an object whose `cmd` starts with NODE_
// (NODE_HANDLE_ACK, NODE_HANDLE_NACK...), and the script can shape what goes out: a string is only ever data.
const emit = (message: ChildMessage): void => void process.send!(JSON.stringify(message));

function fail(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const code: ErrorCode = /memory|disposed/i.test(message) ? "LIMIT_MEMORY" : /timed out|interrupted/i.test(message) ? "LIMIT_WALL_CLOCK" : "SCRIPT_ERROR";
  emit({ t: "fail", error: { ...serializeError(error), code, message } });
}

async function start(message: StartMessage): Promise<void> {
  try {
    const opened = await openIsolate(message.driver, message.memoryMb, message.wallMs);
    isolate = opened.isolate;
    emit({ t: "ready", driver: opened.driver });
  } catch (error) {
    emit({ t: "unavailable", message: (error as Error).message });
    return;
  }
  await isolate.start(assemble(message.js, message.input, message.now, message.seed), (json) => {
    // The script shapes this string. What is not JSON is the script's failure, not the child's; the host checks the rest.
    let message: ChildMessage;
    try {
      message = JSON.parse(json) as ChildMessage;
    } catch {
      return fail(new Error("the script sent a malformed message"));
    }
    emit(message);
  });
}

process.on("message", (message: HostMessage) => {
  if (message.t === "start") {
    start(message).catch(fail);
    return;
  }
  try {
    isolate!.deliver(message.id, message.ok, message.json);
  } catch (error) {
    fail(error);
  }
});
process.on("disconnect", () => process.exit(0));
