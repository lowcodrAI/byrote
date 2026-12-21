# Contributing

```bash
git clone https://github.com/lowcodrAI/byrote && cd byrote
npm install
npm test
```

That needs Node 22.13 or later and no keys. Tests build first, because the sandbox child always runs from `dist/`.

To include the Postgres suites:

```bash
docker run --rm -d -p 127.0.0.1:5499:5432 -e POSTGRES_PASSWORD=postgres postgres:17
BYROTE_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5499/postgres npm test
```

Try your change for real with `node bin/byrote.js demo --yes`.

## What a change needs

- A test that fails without it.
- `npm run typecheck` and `npm test` green.
- A pull request that says why. One change per pull request.

## Before a release

Install the package the way a stranger would. CI does this on Linux, macOS and Windows; if it has not run on the release commit, do it by hand, from a clean clone of `main`:

1. `npm ci && npm pack` builds `byrote-<version>.tgz`.
2. In an empty folder: `npm init -y && npm install <path>/byrote-<version>.tgz`.
3. `npx byrote demo --yes` passes. If it says the sandbox is QuickJS, isolated-vm did not load: find out why before releasing.
4. `npx byrote doctor` reports no problem.

## Releasing

1. Set the version in `package.json`, and in `sdk/python/pyproject.toml` when the Python SDK changed. Date the CHANGELOG entry. Merge.
2. Push the tag `v<version>` on that commit. The release workflow tests and packs it, publishes the Python SDK to PyPI when its version is new there, stages the npm package and opens the GitHub release.
3. Approve the staged npm version: on npmjs.com, or with `npm stage list byrote` and `npm stage approve <id>`. Approving asks for a maintainer's security key. Until then the version is not public on npm. `npm stage` needs a recent npm: `npx npm@latest stage list byrote` works with any.

PyPI has no staging step: when `sdk/python` has a new version, pushing the tag publishes it. What stands between a tag and PyPI is who may push a `v*` tag and whether the `pypi` environment asks for a reviewer, both set in the repository's settings.

## Rules that do not bend

These hold the promises in the README. A change that needs an exception is the wrong change.

1. `authorize()` is the only place that mints a permit, and `src/mcp/transport.ts` the only file that talks to a tool server.
2. A write's intent is saved before the call leaves. An intent without a result is never retried on its own, unless the tool is idempotent.
3. Nothing a model wrote enters the fixtures of `src/verify`.
4. Versions never change, and only `Store.activate` makes one live.
5. Every SQL statement filters on `tenant_id`.
6. A published number is a measurement, with the model, the date and the command that reproduces it. Never edit `bench/*.json` or the generated tables by hand: run the benchmark, then `npm run tables` and `npm run assets`.

## Adding an agent

One file in `src/agents/`, implementing `AgentAdapter` from `agent.ts`. The adapter has to switch off the agent's own tools and fail if one is used anyway. To get into the support table, run three full attempts and commit the result, whatever it is:

```bash
node bench/agent.mjs --agent yours --runs 3 --save
```

## Style

Small files, no framework. Comments say why. The command line prints facts in plain words. `byrote` is always lowercase.

## Licence

byrote is licensed under Apache-2.0. Anything you submit is accepted under the same licence, as its section 5 says, and you keep your copyright. There is no CLA to sign.
