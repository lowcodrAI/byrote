# byrote.config.json

```json
{
  "mcpServers": {
    "payments": { "command": "npx", "args": ["-y", "@acme/payments-mcp"] },
    "sheets": { "url": "https://sheets.example.com/mcp", "headers": { "Authorization": "Bearer ${SHEETS_TOKEN}" } }
  },
  "policy": {
    "rules": [
      { "tool": "payments.*", "effect": "allow" },
      { "tool": "sheets.append_rows", "effect": "allow" },
      { "tool": "sheets.delete_*", "effect": "deny", "reason": "never delete" },
      { "tool": "mail.send", "args": { "to": { "matches": "@example\\.com$" } }, "effect": "ask" }
    ]
  },
  "onFailure": { "payouts-to-sheet": "agent" }
}
```

- `${VAR}` is read from the environment. Secrets never enter a recording: they are redacted before anything is stored.
- When several rules match, the strictest wins: deny, then ask, then allow. A write no rule matches asks; a read is allowed.
- `args` maps a dotted path to a value or a matcher: `equals`, `in`, `matches`, `lt`, `lte`, `gt`, `gte`.
- `ask` becomes a durable pause in a run: `byrote approve <approval>` sends that one write.
- `onFailure: "agent"` lets an agent finish a run whose script failed. It is opt-in per workflow; read the limit in the repair docs before turning it on.
- `llm` picks the agent or API: `{ "llm": { "provider": "claude", "model": "claude-opus-5-5" } }`. `llm.compile`, `llm.step` and `llm.agent` override it per role.

Full reference: https://github.com/lowcodrAI/byrote/blob/main/docs/config.md
