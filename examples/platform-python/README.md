# A Python agent platform

Three tenants, each with a CRM, a sheet and a mailbox of its own, answering byrote's callbacks through the Python SDK. It is what `sdk/python/tests/test_conformance.py` runs the conformance suite and the whole loop against: record, compile on the platform's model, verify, approve, schedule, run.

```bash
cd sdk/python && uv sync
BYROTE_CALLBACK_SECRETS=change-me-to-a-long-secret uv run python ../../examples/platform-python/app.py --port 8790
node ../../protocol/conformance/conformance.mjs platform http://127.0.0.1:8790/byrote --secrets change-me-to-a-long-secret
```

The data is in memory and made up. A real platform reads each tenant's systems with that tenant's own credentials, and byrote never sees them.
