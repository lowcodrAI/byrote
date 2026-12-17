import { cpSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitepress";

// One copy of each image lives in /assets; the site borrows what it shows.
const assets = fileURLToPath(new URL("../../assets/", import.meta.url));
const shared = fileURLToPath(new URL("../public/", import.meta.url));
mkdirSync(shared, { recursive: true });
for (const name of ["favicon.svg", "wordmark.svg", "fig-02-loop.svg", "fig-03-receipt.svg", "demo.webm", "demo.mp4"]) cpSync(assets + name, shared + name);

export default defineConfig({
  title: "byrote",
  description: "Record an AI agent once, compile it into a typed, tested, durable workflow, and replay it without a model.",
  base: process.env.DOCS_BASE ?? "/",
  cleanUrls: true,
  appearance: false,
  markdown: { theme: "min-light" },
  head: [["link", { rel: "icon", type: "image/svg+xml", href: (process.env.DOCS_BASE ?? "/") + "favicon.svg" }], ["meta", { name: "theme-color", content: "#ffffff" }]],
  themeConfig: {
    outline: [2, 3],
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: "https://github.com/lowcodrAI/byrote" }],
    nav: [{ text: "Quickstart", link: "/quickstart" }, { text: "Benchmarks", link: "/benchmarks" }, { text: "Threat model", link: "/threat-model" }],
    sidebar: [
      { text: "Start", items: [{ text: "Quickstart", link: "/quickstart" }, { text: "Workflows", link: "/workflows" }, { text: "Agents", link: "/agents" }, { text: "Workflows as MCP tools", link: "/mcp" }, { text: "Agent platforms", link: "/platforms" }] },
      { text: "Operate", items: [{ text: "Policy", link: "/policy" }, { text: "Production", link: "/operate" }, { text: "Platform server", link: "/server" }, { text: "Repair", link: "/repair" }] },
      { text: "Reference", items: [{ text: "Command line", link: "/cli" }, { text: "Configuration", link: "/config" }, { text: "API", link: "/api" }] },
      { text: "Design", items: [{ text: "Architecture", link: "/architecture" }, { text: "Threat model", link: "/threat-model" }, { text: "Benchmarks", link: "/benchmarks" }] },
    ],
    footer: { message: "Apache-2.0 licence", copyright: 'Built by <a href="https://lowcodr.co">Lowcodr</a>' },
  },
});
