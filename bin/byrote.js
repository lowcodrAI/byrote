#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`byrote needs Node 22.13 or later. This is ${process.versions.node}.`);
  process.exit(1);
}
// A reader that stops early, like `byrote runs | head`, closes the pipe. That ends the output, and it is not a
// failure. The command goes on without it and exits with its own code: a run that waits for a person exits 3
// whoever is still reading. The four commands that serve until they are stopped have nobody left to tell, and stop.
const SERVES = new Set(["serve", "server", "mcp", "proxy"]);
const CLOSED = new Set(["EPIPE", "EOF", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"]);
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (!CLOSED.has(error.code)) throw error;
    if (SERVES.has(process.argv[2])) process.exit(process.exitCode ?? 0);
  });
}
const { main } = await import("../dist/cli/main.js");
process.exitCode = await main(process.argv.slice(2));
