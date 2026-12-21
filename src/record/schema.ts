import type { JsonSchema } from "../types.js";

/**
 * protocol/recording/v1.json, word for word: the package does not ship the protocol folder, and `byrote import`
 * checks a file against this before it stores it. A test fails if the two ever differ.
 */
export const RECORDING_V1 = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://raw.githubusercontent.com/lowcodrAI/byrote/main/protocol/recording/v1.json",
  "title": "byrote recording, version 1",
  "description": "The file `byrote export` writes and `byrote import` reads: one run of an agent, with every tool call it made. Within version 1 fields are only added, so a reader ignores the ones it does not know.",
  "type": "object",
  "required": [
    "version",
    "name",
    "task",
    "source",
    "model",
    "startedAt",
    "durationMs",
    "usage",
    "costUsd",
    "turns",
    "calls",
    "tools",
    "finalText"
  ],
  "properties": {
    "$schema": {
      "type": "string"
    },
    "version": {
      "const": 1
    },
    "id": {
      "type": "string",
      "description": "The writer's id for this recording. `byrote import` gives the recording a new one."
    },
    "name": {
      "type": "string",
      "description": "The workflow this recording is for."
    },
    "task": {
      "type": "string",
      "description": "What the agent was asked to do, in the user's words."
    },
    "source": {
      "type": "string",
      "description": "What recorded it: an agent adapter such as `claude-code`, or `mcp-proxy`, `mcp`, `code-first`, `import:<format>`, `platform`."
    },
    "model": {
      "type": "string",
      "description": "The model the agent ran on, or `not reported`."
    },
    "startedAt": {
      "type": "number",
      "description": "Unix time in milliseconds."
    },
    "durationMs": {
      "type": "number",
      "minimum": 0
    },
    "usage": {
      "type": "object",
      "required": [
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens"
      ],
      "properties": {
        "inputTokens": {
          "type": "number",
          "minimum": 0
        },
        "outputTokens": {
          "type": "number",
          "minimum": 0
        },
        "cacheReadTokens": {
          "type": "number",
          "minimum": 0
        },
        "cacheWriteTokens": {
          "type": "number",
          "minimum": 0
        }
      }
    },
    "costUsd": {
      "type": [
        "number",
        "null"
      ],
      "description": "Null when the agent did not report a cost."
    },
    "turns": {
      "type": "number",
      "minimum": 0
    },
    "finalText": {
      "type": "string",
      "description": "What the agent said when it finished."
    },
    "calls": {
      "type": "array",
      "description": "Every tool call, in the order the agent made them.",
      "items": {
        "type": "object",
        "required": [
          "seq",
          "tool",
          "effect",
          "args",
          "startedAt",
          "durationMs"
        ],
        "properties": {
          "seq": {
            "type": "integer",
            "minimum": 0
          },
          "tool": {
            "type": "string",
            "description": "`server.tool`"
          },
          "effect": {
            "enum": [
              "read",
              "write"
            ]
          },
          "args": {
            "description": "The arguments, after redaction."
          },
          "output": {
            "description": "What the tool answered, after redaction. Absent when the call failed."
          },
          "error": {
            "type": "string",
            "description": "Why the call failed. Absent when the tool answered."
          },
          "startedAt": {
            "type": "number",
            "description": "Unix time in milliseconds."
          },
          "durationMs": {
            "type": "number",
            "minimum": 0
          }
        }
      }
    },
    "tools": {
      "type": "array",
      "description": "The definitions of the tools the calls used, as they were when the recording was made.",
      "items": {
        "type": "object",
        "required": [
          "name",
          "server",
          "tool",
          "inputSchema",
          "effect",
          "idempotent"
        ],
        "properties": {
          "name": {
            "type": "string",
            "description": "`server.tool`"
          },
          "server": {
            "type": "string"
          },
          "tool": {
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "inputSchema": {
            "type": [
              "object",
              "boolean"
            ]
          },
          "outputSchema": {
            "type": [
              "object",
              "boolean"
            ]
          },
          "effect": {
            "enum": [
              "read",
              "write"
            ],
            "description": "A tool that does not say it only reads is a write."
          },
          "idempotent": {
            "type": "boolean",
            "description": "Safe to repeat with the same idempotency key after a failure that left its result unknown."
          }
        }
      }
    },
    "run": {
      "type": "object",
      "description": "Set on a recording a repair made from a run: what that run read and wrote, with its input.",
      "required": [
        "id",
        "input",
        "completedBy"
      ],
      "properties": {
        "id": {
          "type": "string"
        },
        "input": {},
        "completedBy": {
          "enum": [
            "agent",
            null
          ]
        }
      }
    }
  }
} as unknown as JsonSchema;
