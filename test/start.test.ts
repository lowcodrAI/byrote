import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { exampleSecrets, startPlatformServer } from "../src/platform/start.js";

// .env.example ships three change-me secrets; a server started from it must name all three, not only the API key.
it("names every secret that still holds the example value from .env.example", async () => {
  const env = Object.fromEntries(
    readFileSync(join(__dirname, "..", ".env.example"), "utf8").split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  ) as Record<string, string>;
  const fromExample = { ...env, BYROTE_DATABASE_URL: `postgres://byrote:${env.POSTGRES_PASSWORD}@postgres:5432/byrote` };
  expect(exampleSecrets(fromExample)).toEqual(["BYROTE_API_KEY", "BYROTE_CALLBACK_SECRETS", "the password in BYROTE_DATABASE_URL (POSTGRES_PASSWORD)"]);
  expect(exampleSecrets({ BYROTE_API_KEY: "a".repeat(32), BYROTE_DATABASE_URL: "postgres://byrote:s3cret@db/byrote" })).toEqual([]);

  const lines: string[] = [];
  const started = await startPlatformServer({
    env: { BYROTE_API_KEY: "0123456789abcdef0123", BYROTE_APPROVER_KEY: "change-me-approver-0123", BYROTE_CALLBACK_SECRETS: "fresh-secret-0123456789,change-me-old" },
    port: 0, root: mkdtempSync(join(tmpdir(), "byrote-start-")), log: (line) => lines.push(line),
  });
  try {
    const warning = lines.find((line) => line.includes("example value"));
    expect(warning).toMatch(/^BYROTE_APPROVER_KEY, BYROTE_CALLBACK_SECRETS still have their example value/);
    expect(warning).not.toMatch(/BYROTE_API_KEY/);
  } finally {
    await started.close();
  }
});
