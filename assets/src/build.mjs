// Draws every vector asset. Numbers come from bench/results.json, never from here.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { card, favicon } from "./card.mjs";
import { svg } from "./draw.mjs";
import { loop, problem, receipt } from "./figures.mjs";
import { wordmark } from "./wordmark.mjs";

const out = join(import.meta.dirname, "..");
const results = JSON.parse(readFileSync(join(out, "../bench/results.json"), "utf8"));
const save = (name, content) => writeFileSync(join(out, name), content);

const { markup, width } = wordmark(24, 138, 150);
save("wordmark.svg", svg(Math.ceil(width + 48), 196, markup, "byrote"));
save("favicon.svg", favicon());
save("fig-01-problem.svg", problem(results));
save("fig-02-loop.svg", loop(results));
save("fig-03-receipt.svg", receipt(results));
await sharp(join(out, "wordmark.svg"), { density: 144 }).png().toFile(join(out, "wordmark.png"));
await sharp(Buffer.from(card(results))).png({ palette: true }).toFile(join(out, "social-card.png"));
// The Claude Code plugin's listing icon: a square PNG, as the plugin directory asks.
await sharp(Buffer.from(favicon()), { density: 1200 }).resize(512, 512).png().toFile(join(out, "../plugins/byrote/.claude-plugin/icon.png"));
