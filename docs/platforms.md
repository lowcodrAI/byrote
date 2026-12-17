# Add recurring tasks to your agent platform

Your users ask your agent for the same task every Monday. byrote records it once, compiles it into a script, and has a person approve it. After that it runs on a schedule with no model, using your tools and each tenant's own credentials. byrote never holds those credentials: it calls your platform back, and your platform makes the call.

## 1. Start byrote

```bash
git clone https://github.com/lowcodrAI/byrote && cd byrote
cp .env.example .env && docker compose up
```

That starts `byrote server` and Postgres 17. The server listens on `localhost:8321`. Change the three values marked `change-me` in `.env` (`BYROTE_API_KEY`, `POSTGRES_PASSWORD` and `BYROTE_CALLBACK_SECRETS`) before it listens anywhere else: the server names each one it still finds, at every start.

Without Docker, Node 22 and SQLite are enough:

```bash
npm ci && npm run build
export BYROTE_API_KEY=$(openssl rand -hex 32)
npx byrote server
```

Every variable is listed in [Platform server](/server).

## 2. Answer byrote's callback

byrote calls one URL on your platform, signed with your secret. The SDK checks the signature and calls your tools with the tenant and the user (`ctx.actor`) they act for.

::: code-group

<<< @/../examples/platform-typescript/platform.ts#callback{ts} [TypeScript]

<<< @/../examples/platform-python/app.py#callback{python} [Python]

:::

The TypeScript SDK is `byrote/platform`, in the `byrote` package. The Python SDK is `byrote` on PyPI, standard library only: `pip install byrote`. Its README, in `sdk/python`, shows the same handler in FastAPI and in Flask.

## 3. Make a task recurring

Record your agent doing the task once, through the SDK. byrote compiles the recording on your model (through `llm.complete`), verifies the script against what was recorded, and waits for a person to approve it. Then you schedule it.

::: code-group

<<< @/../examples/platform-typescript/platform.ts#recurring{ts} [TypeScript]

<<< @/../examples/platform-python/quickstart.py#recurring{python} [Python]

:::

The snippets above are included from `examples/`, and the tests run those same functions (`test/platform-examples.test.ts`, `sdk/python/tests/test_conformance.py`).

### Or let your model write it: code-first

If your model writes code better than it drives tools, skip the recording. `POST /code-first` has your model write the module and run it: reads go out live, under the tenant's policy, and writes are held. The job's result is a draft with the module and the exact writes it would make. Show those to a person; when they confirm, `POST /code-first/{id}/send` sends the writes once, keeps the run as the recording, and verifies the module against it. Then the version waits for approval like any other.

```ts
const draft = (await acme.waitJob(await acme.codeFirst("weekly-report", "Every Monday, ..."))).result;
// show draft.held_writes to a person, then:
const sent = await acme.waitJob(await acme.sendDraft(draft.id, "ada@acme.example"));
```

```python
draft = acme.wait_job(acme.code_first("weekly-report", "Every Monday, ..."))["result"]
sent = acme.wait_job(acme.send_draft(draft["id"], by="ada@acme.example"))
```

A draft is sent at most once: a second send gets a 409. Each write is journaled in the draft as it goes out. If a write fails, or the server dies while sending, the draft becomes `failed`, and its `outcome` lists which writes went out, which did not, and which may have: it is never sent again. When the server has an approver key, only that key can send a draft. A read the policy asks about is refused while the module runs, since nobody is there to answer: allow the reads it needs in the tenant's policy.

### Or start it from your own events: a webhook trigger

Set a workflow's trigger to `{ "type": "webhook" }`, then post its input to `POST /v1/hooks/{tenant}/{workflow}`. A hook takes no bearer key. Sign it with one of your callback secrets, over the tenant, the workflow and the delivery id as well as the body, so a delivery is good for that one hook. Send the same delivery id with each retry: it starts one run.

```ts
import { signHook } from "byrote";

const body = JSON.stringify({ order: "ord_42" });
await fetch(`${BYROTE_URL}/v1/hooks/acme/orders-sync`, {
  method: "POST", body,
  headers: { "content-type": "application/json", "byrote-delivery": "evt_42", "byrote-signature": signHook(SECRET, { tenant: "acme", workflow: "orders-sync", delivery: "evt_42" }, body) },
});
```

```python
from byrote import sign_hook

signature = sign_hook(SECRET, "acme", "orders-sync", body, delivery="evt_42")
# headers: Byrote-Signature: signature, Byrote-Delivery: evt_42
```

## What comes back

byrote posts events to the same URL, at least once: `run.completed`, `run.failed`, `approval.requested` and `investigation.opened`. A run that loses a user's connection fails with `TOOL_AUTH` and names the actor. Ask that user to reconnect, then resume the run. Writes that already finished are not repeated.

## fig. 01: from a fresh clone to the first scheduled run

| Path | Clone to first scheduled run | Of which |
|---|---|---|
| `cp .env.example .env && docker compose up` | 47.6 s, 45.2 s | cold image build 34.7 s, 32.4 s · compose up until healthy 8.5 s, 8.4 s |
| `npm ci && npm run build && npx byrote server` | 16.0 s, 15.9 s | `npm ci` and build 12.4 s, 12.0 s |

Cold Docker build on its own: 32.4 s to 34.7 s (`docker compose build --no-cache server`).

Measured on 2026-12-17, twice per path, on an arm64 Linux machine with 20 cores, from the branch that was merged as 0.2.0 (tag `v0.2.0`). Reproduce with:

```bash
bench/first-run.sh compose v0.2.0
bench/first-run.sh npx v0.2.0
```

What is in the numbers, and what is not:

- npm and uv start from empty caches, so their downloads are included.
- The base images (`node:22-slim`, `postgres:17`, `python:3.12-slim`) were already on the machine, so pulling them is not included.
- No model ran. The example platform answers byrote's compile request with a fixed script, so model time is not included. With a real model, compiling takes as long as one model call that writes the script. [Benchmarks](/benchmarks) has measured times.
- The schedule fires every second. From the end of `make_recurring` to the first completed run took between 0.4 s and 0.8 s.
- In the compose path the example platform runs as a compose service (`bench/first-run/compose.yml`). On this machine the firewall drops traffic from containers to the host, which `host.docker.internal` relies on.

## The image

The `Dockerfile` builds for the machine it runs on. It has two stages, and the final image is based on `node:22-slim` and runs as the `node` user. isolated-vm is built in the build stage. If it cannot load, byrote falls back to QuickJS, and the server names its sandbox when it starts: `byrote server on 0.0.0.0:8321 (postgres, sandbox isolated-vm)`. No secret is baked in. The healthcheck calls `/v1/health`. A published image must be multi-arch (`linux/amd64` and `linux/arm64`), since isolated-vm is a native addon.

## Other languages

Any other language implements the callback from [`protocol/v1/openapi.yaml`](https://github.com/lowcodrAI/byrote/blob/main/protocol/v1/openapi.yaml), and the conformance suite checks it:

```bash
node protocol/conformance/conformance.mjs platform https://your-platform.example/byrote --secrets "$SECRET"
```
