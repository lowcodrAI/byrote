#!/bin/bash
# Checks that each skill loads on its own prompts and not on the others', with `claude plugin eval`.
# The eval refuses a plugin folder holding hard links, as node_modules does, so it runs on a copy of the plugin.
# Usage: bench/skills.sh [--model claude-opus-5-5]. It costs model calls: about $2.50 on Opus.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
cp -r "$root/plugins/byrote/." "$copy/"
rm -rf "$copy/evals/results"
cd "$copy"
claude plugin eval . --ablation none --no-publish --trust-plugin -j 4 --threshold 1 --json "$root/plugins/byrote/evals/last-run.json" "$@"
