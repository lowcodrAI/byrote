import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const workflow = readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "release.yml"), "utf8");
/** Each job's text, by name: the workflow is indented by two spaces. */
const jobs = new Map(workflow.slice(workflow.indexOf("\njobs:\n") + 7).split(/\n(?=  [a-z][a-z0-9-]*:\n)/).map((text) => [text.trim().split(":")[0]!, text]));

it("pins every action in the release workflow to a commit", () => {
  const uses = [...workflow.matchAll(/uses:\s*(\S+)(.*)/g)];
  expect(uses.length).toBeGreaterThan(0);
  for (const [line, action, rest] of uses) {
    expect(action, line).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
    expect(rest, `${line}: say which release the commit is`).toMatch(/#\s*v\d+\.\d+\.\d+/);
  }
});

it("gives a registry token only to jobs that run nothing from the repository", () => {
  expect(workflow).toMatch(/\npermissions: \{\}\n/);
  const publishing = [...jobs].filter(([, text]) => /id-token:\s*write/.test(text));
  expect(publishing.map(([name]) => name).sort()).toEqual(["npm", "pypi"]);
  for (const [name, text] of publishing) {
    expect(text, name).not.toMatch(/actions\/checkout/);
    expect(text, name).not.toMatch(/\bnpm (ci|install|test|run)\b|\buv (run|build)\b|contents:\s*write/);
    expect(text, name).toMatch(/needs: build-/);
    expect(text, name).toMatch(/actions\/download-artifact@/);
  }
  for (const [name, text] of jobs) if (/\bnpm (ci|test)\b|\buv run\b/.test(text)) expect(text, name).toMatch(/permissions: \{ contents: read \}/);
});

it("stages the npm package and never publishes it", () => {
  const npm = jobs.get("npm")!;
  expect(npm).toMatch(/\bnpm stage publish \.\/package\/byrote-\*\.tgz --provenance\b/);
  // The only other way to npm is `npm publish`, which would make the version public with no person involved.
  expect(workflow.replace(/npm stage publish/g, "")).not.toMatch(/\bnpm publish\b/);
});
