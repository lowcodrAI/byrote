# byrote for Python

Add recurring tasks to an agent platform written in Python. This package is the platform's side of the [byrote v1 protocol](https://github.com/lowcodrAI/byrote/blob/main/protocol/v1/README.md): a typed client for `byrote server`, the signature check, and one handler for byrote's callbacks. Python 3.10 or later, standard library only.

```python
from byrote import Client, Platform, CallContext, AuthRequired

platform = Platform(secrets=["the-callback-secret"])

@platform.tool("crm.contacts", effect="read", input_schema={"type": "object", "properties": {}})
def contacts(args: dict, ctx: CallContext):
    """Every contact in the tenant's CRM."""
    return {"contacts": crm_for(ctx.tenant, ctx.actor).contacts()}  # your code, your user's credentials

byrote = Client("http://localhost:8321", api_key)
acme = byrote.tenant("acme")
acme.schedule("weekly-report", "0 8 * * MON")
```

## The callback, in any framework

byrote calls one URL. Hand the raw body and the headers to `platform.handle`, and send back what it returns. Check the raw bytes: a body parsed and serialised again no longer matches its signature.

FastAPI:

```python
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

app = FastAPI()

@app.post("/byrote")
async def byrote_callback(request: Request):
    status, body = platform.handle(await request.body(), dict(request.headers))
    return JSONResponse(body, status_code=status)
```

Flask:

```python
from flask import Flask, request, jsonify

app = Flask(__name__)

@app.post("/byrote")
def byrote_callback():
    status, body = platform.handle(request.get_data(), dict(request.headers))
    return jsonify(body), status
```

## What a tool may answer

- A return value is the output.
- `raise ToolError(message)` means the call had no effect. The script sees a tool failure.
- `raise AuthRequired(...)`: the user's connection is gone. The run fails with `TOOL_AUTH`, and `run.failed` names the actor; ask them to reconnect, then `acme.resume(run_id)`.
- `raise RateLimited(retry_after_s=30)`: byrote waits and calls again, even for a write.
- A write that partly happened must not raise `ToolError`. Let any other exception escape: the outcome stays unknown, and byrote asks a person instead of guessing.

`ctx.idempotency_key` is the same for one tenant, run and step every time: a tool that honours it can be marked `idempotent=True`, and byrote retries it after a crash instead of asking. A later step that makes the same write again, after a try that ended without an answer, then carries the key of that try: answer a key you have seen with the result it had. `ctx.delivery` is the same on every retry of one delivery: use it to drop repeated events.

## Recording your own agent

```python
from byrote import Recorder

with Recorder(acme, "weekly-report", task="Email each account owner their numbers", actor="u_42") as rec:
    rows = rec.call("crm.contacts", {}, lambda args: crm.contacts(**args))
    ...
job = acme.compile("weekly-report", rec.trace_id)
```

Each call is checked against the tenant's tool catalog when it arrives; one that is not in it refuses the whole recording (`RECORDING_REFUSED`).

## Rotating the secret

Give the platform both secrets, then byrote the new one first: `byrote.set_callback(url, [new, old])`. byrote signs with the first, and `Platform(secrets=[old, new])` accepts either. Drop the old one from both afterwards.

## Types

`byrote.types` is generated from `protocol/v1/schemas` (`node protocol/v1/gen/python.mjs`), so it follows the spec.

## Tests

```bash
uv run pytest
```

The integration tests start `byrote server` and run the conformance suite against `examples/platform-python`; they need Node 22 and a built byrote (`npm run build` at the repository root), and are skipped without them.
