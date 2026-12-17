#!/usr/bin/env bash
# Time from a fresh clone to the first scheduled run of examples/platform-python.
#
#   bench/first-run.sh [--keep] compose [branch]   cp .env.example .env && docker compose up, with a cold image build;
#                                         the platform runs as a compose service (bench/first-run/compose.yml)
#   bench/first-run.sh [--keep] npx [branch]     npm ci, npm run build, npx byrote server (SQLite)
#
# npm and uv start from empty caches, so their downloads count. Docker base images (node:22-slim,
# postgres:17, python:3.12-slim) are not pulled again if they are on the machine. The platform's model is a stand-in that
# answers compile at once: model time is not in these numbers.
set -euo pipefail
KEEP=0
if [ "${1:-}" = "--keep" ]; then KEEP=1; shift; fi
MODE=${1:?compose or npx}
BRANCH=${2:-main}
REPO=${REPO:-https://github.com/lowcodrAI/byrote.git}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/byrote-first-run-XXXX")
export npm_config_cache="$WORK/npm-cache" UV_CACHE_DIR="$WORK/uv-cache"
# Every exit path runs this, after whatever the mode adds to stop its servers.
STOP=":"
finish() { eval "$STOP"; if [ "$KEEP" = 1 ]; then echo "kept $WORK"; else rm -rf "$WORK"; fi; }
trap finish EXIT
now() { date +%s.%N; }
since() { printf '%.1f' "$(echo "$(now) - $1" | bc)"; }

start=$(now)
git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$WORK/byrote"
cd "$WORK/byrote"
echo "clone                    $(since "$start") s"

case "$MODE" in
  compose)
    STOP='docker compose -f docker-compose.yml -f bench/first-run/compose.yml down -v >/dev/null 2>&1 || true'
    step=$(now)
    cp .env.example .env
    docker compose build -q --no-cache server
    echo "cold docker build        $(since "$step") s"
    step=$(now)
    docker compose -f docker-compose.yml -f bench/first-run/compose.yml up -d --wait >/dev/null 2>&1
    echo "compose up, healthy      $(since "$step") s"
    # The Python SDK needs nothing installed: the platform runs on python:3.12-slim with the SDK on its path.
    docker compose -f docker-compose.yml -f bench/first-run/compose.yml run --rm --use-aliases platform
    echo "clone to first run       $(since "$start") s"
    exit 0
    ;;
  npx)
    step=$(now)
    npm ci --no-audit --no-fund --loglevel=error >/dev/null
    npm run -s build
    echo "npm ci and build         $(since "$step") s"
    export BYROTE_API_KEY=$(openssl rand -hex 32) BYROTE_CALLBACK_SECRETS=$(openssl rand -hex 32)
    export BYROTE_CALLBACK_URL=http://127.0.0.1:8790/byrote BYROTE_LLM=callback
    if (exec 3<>/dev/tcp/127.0.0.1/8321) 2>/dev/null; then echo "port 8321 is taken" >&2; exit 1; fi
    # Its own process group: npx starts byrote as a child, and both must stop.
    setsid npx byrote server > "$WORK/server.log" 2>&1 &
    SERVER=$!
    STOP='kill -- -$SERVER 2>/dev/null || true'
    HOST=127.0.0.1
    ;;
  *) echo "compose or npx" >&2; exit 2 ;;
esac

step=$(now)
(cd sdk/python && uv sync -q)
echo "python sdk (uv sync)     $(since "$step") s"
uv run -q --project sdk/python python bench/first-run/platform.py --byrote http://127.0.0.1:8321 --host "$HOST"
echo "clone to first run       $(since "$start") s"
