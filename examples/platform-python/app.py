"""A small agent platform with three tenants, each with its own CRM, sheet and mailbox stand-ins.

It answers byrote's callbacks with the Python SDK. Run it, point byrote server at it, and pass the
conformance suite:

    BYROTE_CALLBACK_SECRETS=change-me-to-a-long-secret python app.py --port 8790
    node ../../protocol/conformance/conformance.mjs platform http://127.0.0.1:8790/byrote --secrets change-me-to-a-long-secret
"""

from __future__ import annotations

import argparse
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List

from byrote import AuthRequired, CallContext, Platform, ToolError

# What each tenant has, as its own systems would hold it. A real platform reads these through each
# tenant's OAuth connection; byrote never sees the credentials.
TENANTS: Dict[str, Dict[str, Any]] = {
    "acme": {"contacts": [{"name": "Ada", "email": "ada@acme.example"}, {"name": "Grace", "email": "grace@acme.example"}], "sheet": [], "outbox": []},
    "globex": {"contacts": [{"name": "Hank", "email": "hank@globex.example"}], "sheet": [], "outbox": []},
    "initech": {"contacts": [], "sheet": [], "outbox": []},
}
DISCONNECTED: set = set()  # actors whose connection is gone
APPLIED: Dict[str, Any] = {}  # idempotency key -> what that write did
LOCK = threading.Lock()

EVENTS: List[Dict[str, Any]] = []
SEEN: set = set()
ROW = {"type": "object", "properties": {"name": {"type": "string"}, "email": {"type": "string"}}, "required": ["name"], "additionalProperties": False}


def account(ctx: CallContext) -> Dict[str, Any]:
    if ctx.actor in DISCONNECTED:
        raise AuthRequired(f"{ctx.actor} must reconnect their account")
    if ctx.tenant not in TENANTS:
        TENANTS[ctx.tenant] = {"contacts": [{"name": "Sample", "email": "sample@example.com"}], "sheet": [], "outbox": []}
    return TENANTS[ctx.tenant]


def crm_contacts(ctx: CallContext) -> Any:
    return {"contacts": account(ctx)["contacts"]}


def sheet_append(row: Dict[str, Any], ctx: CallContext) -> Any:
    with LOCK:
        if ctx.idempotency_key and ctx.idempotency_key in APPLIED:
            return APPLIED[ctx.idempotency_key]
        sheet = account(ctx)["sheet"]
        sheet.append(row)
        out = {"row": len(sheet)}
        if ctx.idempotency_key:
            APPLIED[ctx.idempotency_key] = out
        return out


# region callback
platform = Platform(secrets=os.environ.get("BYROTE_CALLBACK_SECRETS", "").split(","))

@platform.tool("crm.contacts", effect="read")
def contacts(args: Dict[str, Any], ctx: CallContext) -> Any:
    """Every contact in the tenant's CRM."""
    return crm_contacts(ctx)

@platform.tool("sheet.append", idempotent=True, input_schema=ROW)
def append(row: Dict[str, Any], ctx: CallContext) -> Any:
    """Add a row to the tenant's sheet."""
    return sheet_append(row, ctx)

class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        status, reply = platform.handle(self.rfile.read(int(self.headers["content-length"])), dict(self.headers))
        self.send_response(status)
        self.end_headers()
        self.wfile.write(json.dumps(reply).encode())
# endregion callback

    def log_message(self, *args: Any) -> None:
        pass


@platform.tool(
    "mail.send",
    input_schema={"type": "object", "properties": {"to": {"type": "string"}, "text": {"type": "string"}}, "required": ["to", "text"], "additionalProperties": False},
)
def send(args: Dict[str, Any], ctx: CallContext) -> Any:
    """Send an email from the tenant's mailbox."""
    if "@" not in args["to"]:
        raise ToolError(f"{args['to']} is not an email address")
    account(ctx)["outbox"].append(args)
    return {"sent": True}


def on_event(event: Dict[str, Any], ctx: CallContext) -> None:
    # Events come at least once: the delivery id drops repeats.
    if ctx.delivery in SEEN:
        return
    SEEN.add(ctx.delivery)
    EVENTS.append(event)


platform.on_event = on_event


def serve(port: int = 0, host: str = "127.0.0.1") -> ThreadingHTTPServer:
    server = ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--host", default="127.0.0.1")
    options = parser.parse_args()
    server = serve(options.port, options.host)
    print(f"platform callback on http://{options.host}:{server.server_address[1]}/byrote", flush=True)
    threading.Event().wait()
