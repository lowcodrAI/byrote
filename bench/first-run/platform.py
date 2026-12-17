"""Runs examples/platform-python and its quickstart against a byrote server, and prints how long the
first scheduled run took to complete. The platform's model is a stand-in that answers byrote's compile
request with a fixed script, so no model time is in the measurement.

    python bench/first-run/platform.py --byrote http://127.0.0.1:8321 --host 127.0.0.1
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "examples" / "platform-python"))

import app  # noqa: E402
import quickstart  # noqa: E402
from byrote import Client  # noqa: E402

SCRIPT = (ROOT / "bench" / "first-run" / "contacts-to-sheet.ts").read_text()


def stand_in_model(envelope, ctx):
    return {"content": json.dumps({"source": SCRIPT}), "model": "stand-in", "usage": {"input_tokens": 0, "output_tokens": 0}}


parser = argparse.ArgumentParser()
parser.add_argument("--byrote", default="http://127.0.0.1:8321")
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=8790)
options = parser.parse_args()

app.platform.on_llm = stand_in_model
server = app.serve(options.port, options.host)
client = Client(options.byrote, os.environ["BYROTE_API_KEY"])
for _ in range(600):
    try:
        client.health()
        break
    except OSError:
        time.sleep(0.1)
acme = client.tenant("acme")
started = time.monotonic()
quickstart.make_recurring(acme, "* * * * * *")
scheduled = time.monotonic()
while True:
    runs = [r for r in acme.runs(workflow="contacts-to-sheet") if r["trigger"] == "cron" and r["status"] == "completed"]
    if runs:
        break
    if time.monotonic() - scheduled > 60:
        sys.exit("no scheduled run completed within 60 s")
    time.sleep(0.05)
acme.clear_trigger("contacts-to-sheet")
print(f"record, compile, verify, approve and schedule: {scheduled - started:.1f} s; first scheduled run completed {time.monotonic() - scheduled:.1f} s later")
server.shutdown()
