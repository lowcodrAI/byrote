#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`byrote needs Node 22.13 or later. This is ${process.versions.node}.`);
  process.exit(1);
}
// A reader that stops early, like `byrote --help | head`, closes the pipe: that ends the output, it is not a failure.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (error.code === "EPIPE" || error.code === "EOF") process.exit(process.exitCode ?? 0);
    throw error;
  });
}
const { main } = await import("../dist/cli/main.js");
process.exitCode = await main(process.argv.slice(2));
