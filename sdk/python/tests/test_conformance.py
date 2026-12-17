"""Against a real byrote server: the conformance suite, and the whole loop driven from Python."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import pytest

from byrote import ByroteError, Client

ROOT = Path(__file__).resolve().parents[3]
BIN = ROOT / "bin" / "byrote.js"
SECRET = "python-example-secret-0123"
KEY = "python-example-api-key-0123"
NODE = shutil.which("node")
# Tenant names of this session only: a shared Postgres database keeps the tenants of earlier runs and of the TypeScript suite.
SUFFIX = uuid.uuid4().hex[:8]
ACME, GLOBEX, HOOLI = f"acme-{SUFFIX}", f"globex-{SUFFIX}", f"hooli-{SUFFIX}"
pytestmark = pytest.mark.skipif(not NODE or not (ROOT / "dist" / "cli" / "main.js").exists(), reason="needs node and a built byrote")

SCRIPT = """export const inputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export default async function run(input: InputOf<typeof inputSchema>, { tools }: WorkflowContext) {
  const { contacts } = await tools.crm.contacts({});
  for (const contact of contacts) await tools.sheet.append({ name: contact.name, email: contact.email });
  return { rows: contacts.length };
}
"""


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="module")
def example():
    os.environ["BYROTE_CALLBACK_SECRETS"] = SECRET
    sys.path.insert(0, str(ROOT / "examples" / "platform-python"))
    module = importlib.import_module("app")

    def on_llm(envelope, ctx):
        # A stand-in for the platform's model: it answers with the script above, to compile or, code-first, to run.
        if envelope["purpose"] == "agent":
            return {"content": json.dumps({"source": SCRIPT, "done": True}), "model": "stand-in", "usage": {"input_tokens": 0, "output_tokens": 0}}
        assert envelope["purpose"] == "compile"
        return {"content": json.dumps({"source": SCRIPT}), "model": "stand-in", "usage": {"input_tokens": 0, "output_tokens": 0}}

    module.platform.on_llm = on_llm
    module.TENANTS[ACME] = json.loads(json.dumps(module.TENANTS["acme"]))
    server = module.serve(0)
    yield module, f"http://127.0.0.1:{server.server_address[1]}/byrote"
    server.shutdown()


@pytest.fixture(scope="module")
def byrote(example):
    _, callback = example
    port = free_port()
    workdir = tempfile.mkdtemp(prefix="byrote-py-")
    env = {"PATH": os.environ["PATH"], "BYROTE_API_KEY": KEY, "BYROTE_CALLBACK_URL": callback, "BYROTE_CALLBACK_SECRETS": SECRET, "BYROTE_LLM": "callback", "NO_COLOR": "1"}
    if os.environ.get("BYROTE_TEST_DATABASE_URL"):
        env["BYROTE_DATABASE_URL"] = os.environ["BYROTE_TEST_DATABASE_URL"]
    child = subprocess.Popen([NODE, str(BIN), "server", "--port", str(port)], cwd=workdir, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    client = Client(f"http://127.0.0.1:{port}", KEY)
    for _ in range(200):
        try:
            client.health()
            break
        except OSError:
            time.sleep(0.05)
    yield client
    child.terminate()
    child.wait(10)
    shutil.rmtree(workdir, ignore_errors=True)


def conformance(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run([NODE, str(ROOT / "protocol" / "conformance" / "conformance.mjs"), *args], capture_output=True, text=True, timeout=120)


def test_the_example_platform_passes_conformance(example):
    _, callback = example
    result = conformance("platform", callback, "--secrets", SECRET)
    assert result.returncode == 0, result.stdout + result.stderr


def test_byrote_server_passes_conformance_with_the_example_platform(example, byrote):
    _, callback = example
    result = conformance("server", byrote.base_url, "--key", KEY, "--platform", callback, "--secrets", SECRET)
    assert result.returncode == 0, result.stdout + result.stderr


def test_the_whole_loop_from_python(example, byrote):
    module, callback = example
    byrote.set_callback(callback, [SECRET])
    acme = byrote.tenant(ACME)
    # 1-2. The quickstart's own code: record once, compile on the platform's model, approve, schedule.
    quickstart = importlib.import_module("quickstart")
    quickstart.make_recurring(acme, "* * * * * *")
    approval = acme.approvals(status="approved")[0]
    assert approval["kind"] == "version" and approval["decided_by"] == "ada@acme.example"

    # 3. The server fires it.
    deadline = time.monotonic() + 30
    runs = []
    while time.monotonic() < deadline and not runs:
        runs = [r for r in acme.runs(workflow="contacts-to-sheet") if r["trigger"] == "cron" and r["status"] == "completed"]
        time.sleep(0.2)
    acme.clear_trigger("contacts-to-sheet")
    assert runs, "no scheduled run completed"
    assert runs[0]["output"] == {"rows": 2}
    assert {"name": "Ada", "email": "ada@acme.example"} in module.TENANTS[ACME]["sheet"]

    # 4. Another tenant cannot see any of it.
    with pytest.raises(ByroteError) as seen:
        byrote.tenant(GLOBEX).run(runs[0]["id"])
    assert seen.value.status == 404 and seen.value.code == "NOT_FOUND"

    # 5. The platform heard about it.
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and not any(e["event"] == "run.completed" and e["tenant"] == ACME for e in module.EVENTS):
        time.sleep(0.1)
    assert any(e["event"] == "approval.requested" and e["kind"] == "version" for e in module.EVENTS)
    assert any(e["event"] == "run.completed" and e["run_id"] == runs[0]["id"] for e in module.EVENTS)


def test_code_first_from_python(example, byrote):
    module, callback = example
    byrote.set_callback(callback, [SECRET])
    hooli = byrote.tenant(HOOLI)
    # The model writes the module and runs it: the read is live, the write waits.
    job = hooli.wait_job(hooli.code_first("contacts-code", "Copy every contact to the sheet"))
    assert job["status"] == "succeeded", job
    draft = job["result"]
    assert draft["status"] == "held" and [r["tool"] for r in draft["reads"]] == ["crm.contacts"]
    assert draft["held_writes"] == [{"tool": "sheet.append", "args": {"name": "Sample", "email": "sample@example.com"}, "reason": draft["held_writes"][0]["reason"]}]
    assert module.TENANTS[HOOLI]["sheet"] == []
    assert hooli.draft(draft["id"])["status"] == "held"

    # A person confirms: the write goes out once, and the module is verified against that run.
    sent = hooli.wait_job(hooli.send_draft(draft["id"], by="ada@hooli.example"))
    assert sent["status"] == "succeeded" and sent["result"]["verification"] == "passed", sent
    assert module.TENANTS[HOOLI]["sheet"] == [{"name": "Sample", "email": "sample@example.com"}]
    with pytest.raises(ByroteError) as again:
        hooli.send_draft(draft["id"], by="ada@hooli.example")
    assert again.value.status == 409
    assert hooli.approval(sent["result"]["approval_id"])["status"] == "pending"
