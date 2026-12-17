import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// Started by isolated.ts for one module, under Node's permission model. The module is only ever read here, never
// run: what this process guards against is the type-checker's own appetite.
//
// The check runs in a thread with a heap limit. A thread that passes its limit is ended and this process says so;
// a process that passes its own is aborted, which on many hosts writes a core file as large as the heap.
/** isolated.ts reads this exit code. */
const OUT_OF_MEMORY = 3;

if (isMainThread) {
  process.on("message", (message: { source: string; declarations: string; memoryMb: number }) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: message, resourceLimits: { maxOldGenerationSizeMb: message.memoryMb } });
    // It answers and waits to be stopped, so its parent can tell an answer from a death.
    worker.once("message", (built: string) => process.send!(built));
    worker.once("error", (error: NodeJS.ErrnoException) => process.exit(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? OUT_OF_MEMORY : 1));
  });
  process.on("disconnect", () => process.exit(0));
} else {
  const { source, declarations } = workerData as { source: string; declarations: string };
  // Loaded here only: the compiler is 9 MB of JavaScript, and the thread that waits has no use for it.
  const { buildModule } = await import("./bundle.js");
  parentPort!.postMessage(JSON.stringify(buildModule(source, declarations)));
}
