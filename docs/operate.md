# Run it in production

## `byrote serve`

```bash
BYROTE_DATABASE_URL=postgres://… npx byrote serve --port 8321
```

It fires cron, webhook and poll triggers, continues runs whose process died, applies retention, and answers `GET /healthz`. Several workers can share one Postgres: each trigger starts one run. A cron time that passed while none of them was running is [run once at the next start](./workflows#a-cron-time-that-was-missed). A process starting on a database whose schema is current only reads it, so it never blocks the workers already running. For an upgrade, stop every process of the old version before the first new one starts: an old one that still runs keeps its old behaviour on the same database, and nothing stops it. The first new process then migrates the schema, and the others wait for it.

On Postgres byrote runs on DBOS Transact. Without a URL it uses a SQLite file in `.byrote/`, which is fine for one machine.

It listens on `127.0.0.1`, so only this machine reaches the webhook port. `--host` or `BYROTE_HOST` sets another address: `0.0.0.0` for every interface, which the Docker image sets. Put TLS in front of the webhook port.

## Sandbox

`isolated-vm` is an optional native dependency. If it does not install, byrote uses QuickJS compiled to WebAssembly. To refuse the fallback:

```json
{ "sandbox": { "driver": "isolated-vm" } }
```

`byrote doctor` tells you which one loads. If neither does, nothing runs.

## When an agent has a shell on the same machine

Approvals are only worth something if the agent cannot reach them. Run `byrote serve` and Postgres under another OS user or on another host, and approve from there. The [threat model](./threat-model#where-it-stops) has the details.

## See what happened

```bash
npx byrote runs
npx byrote timeline run_1a2b3c
npx byrote receipt payouts-to-sheet
```

The timeline has every step with its duration, tokens and cost. The receipt compares the recorded agent run with the compiled runs. If an agent does not report a cost, the receipt says "not reported".

## Retention

Finished runs, and recordings no version uses, are deleted after `retentionDays`. `byrote serve` does it daily, `byrote prune --days 7` does it now. Versions and approvals are kept.

A [poll](./workflows#triggers) remembers the ids it has seen for as long as they are listed, and for `retentionDays` after that. The time between two polls counts for a day at most, so a worker that was away for a month, or a tool that failed for one, does not make the same items run again. A workflow that no longer polls keeps the ids it had. Only a hash of each is stored.

## Tenants
docs/issue-3-systemd
Set `BYROTE_TENANT`, or `tenant` in the config. Each process works for one tenant, and every query filters on it.

## systemd deployment (Ubuntu/Debian)

Run byrote as a dedicated, unprivileged system user.

Create the service account and directories:

```bash
sudo useradd --system --home-dir /var/lib/byrote --create-home --shell /usr/sbin/nologin byrote
sudo mkdir -p /opt/byrote /etc/byrote
```

Install byrote in `/opt/byrote` using your deployment process.

Create `/etc/byrote/byrote.env` with the required environment variables and restrict access:

```bash
sudo chown root:byrote /etc/byrote/byrote.env
sudo chmod 640 /etc/byrote/byrote.env
```

Create `/etc/systemd/system/byrote.service`:

```ini
[Unit]
Description=byrote workflow server
After=network.target

[Service]
Type=simple
User=byrote
Group=byrote
WorkingDirectory=/opt/byrote
EnvironmentFile=/etc/byrote/byrote.env
ExecStart=/usr/bin/npx byrote serve --port 8321
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Adjust `ExecStart` to the actual installed CLI path.

Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now byrote
sudo systemctl status byrote
```

Check health and logs:

```bash
curl http://127.0.0.1:8321/healthz
sudo journalctl -u byrote -f
```
Set `BYROTE_TENANT`, or `tenant` in the config. Each `byrote serve` process works for one tenant, and every query filters on it. To serve every tenant of a platform from one process, use [`byrote server`](/server).
