# Conformance

`conformance.mjs` checks both sides of the v1 protocol. It is plain Node 22 with no dependencies, so a platform written in any language can run it in CI.

```bash
# A platform's callback handler: signatures (every secret in rotation, wrong, missing, stale, tampered),
# tools.list, tool.call, unknown tools, events and their repeats.
node protocol/conformance/conformance.mjs platform http://localhost:8080/byrote --secrets "$OLD,$NEW"

# A byrote server, connected to that platform: auth, problem+json errors, config, recording,
# isolation between tenants (404s), erasure. Runs the platform checks first.
node protocol/conformance/conformance.mjs server http://localhost:8321 --key "$BYROTE_API_KEY" \
  --platform http://localhost:8080/byrote --secrets "$OLD,$NEW"
```

It prints one line per check and exits 1 if any failed. `test/conformance.test.ts` runs it against byrote's simulated platform and against `byrote server`, on SQLite and Postgres. Every SDK example in `examples/` has to pass it.

The platform under test must offer at least one read tool that takes no required arguments: the suite calls it once, with `{}`.
