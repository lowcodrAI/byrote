import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

/** Names that stand for nobody in particular. */
const PLACEHOLDERS = new Set(["someone", "user", "you", "me", "name", "runner"]);

/** An absolute home folder: it names whose machine a file came from, and the repository is public. */
const HOME = /(?:\/home|\/Users|[A-Za-z]:\\\\?Users)[/\\]+([A-Za-z0-9._-]+)/g;

function tracked(): string[] | null {
  try {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

it.skipIf(tracked() === null)("no tracked file holds someone's home folder", () => {
  const found: string[] = [];
  for (const file of tracked()!) {
    let text: string;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    text.split("\n").forEach((line, i) => {
      for (const match of line.matchAll(HOME)) {
        if (!PLACEHOLDERS.has(match[1]!.toLowerCase())) found.push(`${file}:${i + 1}: ${match[0]}`);
      }
    });
  }
  expect(found).toEqual([]);
});
