import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = join(import.meta.dirname, "..");
const shape = (path: string) => path.replace(/\{\w+\}/g, "{}");

it("openapi.yaml describes exactly the routes byrote server has", () => {
  const spec = parse(readFileSync(join(root, "protocol/v1/openapi.yaml"), "utf8")) as { paths: Record<string, Record<string, unknown>> };
  const documented = Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.keys(item).filter((key) => key !== "parameters").map((method) => `${method.toUpperCase()} ${shape(path)}`)).sort();
  const source = readFileSync(join(root, "src/platform/server.ts"), "utf8");
  const served = [...source.matchAll(/route\("(\w+)", (?:t\(\s*"([^"]*)"\s*\)|"([^"]+)")/g)]
    .map(([, method, tenantPath, path]) => `${method} ${shape(tenantPath === undefined ? path! : `/v1/tenants/{tenant}${tenantPath}`)}`).sort();
  expect(served.length).toBeGreaterThan(25);
  expect(documented).toEqual(served);
});

it("the Python SDK's types are generated from the current schemas", () => {
  const result = spawnSync(process.execPath, [join(root, "protocol/v1/gen/python.mjs"), "--check"], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});
