# hakster farm — multi-instance orchestrator

One process per instance, started/stopped/reaped by `farm.sh`, each bound to its own
reserved port and tracked under a single root directory.

## Why this lives in `server/src/farm/`

The original layout targets `/opt/hakster` + `/srv/hakster-farm` + a systemd slice. On this
box those paths do not exist, `sudo` requires a password, and `/opt`, `/srv`,
`/etc/systemd/system` are not writable by `ghost`. The farm is therefore built to run
**userspace** and to move to the root-owned layout unchanged when the owner applies it.

| Spec path                     | Here                                        |
| ----------------------------- | ------------------------------------------- |
| `/opt/hakster/app/app.py`     | `server/src/farm/app.js`                    |
| `/opt/hakster/bin/farm.sh`    | `server/src/farm/farm.sh`                   |
| `/srv/hakster-farm/`          | `$HAKSTER_FARM_ROOT` (default `~/hakster-farm`) |
| `/etc/systemd/system/hakster.slice` | `server/src/farm/deploy/hakster.slice` (staged, not installed) |

`app.py` was a FastAPI service; this box has no `fastapi`/`uvicorn` and the server is Node,
so `app.js` implements the same contract with the Node core `http` module — no dependencies.

## Layout

```
$HAKSTER_FARM_ROOT/
  instances/<name>/meta.json     instance record (name, port, app, node, created, pidfile, log)
  instances/<name>/run.sh        generated launcher for that instance
  instances/<name>/pid           pid of the running instance
  instances/<name>/port          port assigned to the instance
  instances/port.<n>             port reservation marker (contents = owner instance)
  logs/<name>.log                stdout + stderr
  run/<name>.seen                idle-tracking stamp (epoch seconds in file, mtime mirrored)
```

## app.js contract

| Variable        | Meaning                                        |
| --------------- | ---------------------------------------------- |
| `INSTANCE_NAME` | instance identity, default `default`           |
| `PORT`          | port to bind (required, positive integer)      |
| `BIND_HOST`     | bind address, default `127.0.0.1`              |

Routes: `GET /healthz`, `GET /readyz`, `GET /` → `200 {"ok":true,"instance","port","pid","uptime_s","ts"}`.
`SIGTERM`/`SIGINT` → graceful close, exit 0.

## Commands

```bash
farm.sh init                      # create root tree
farm.sh start <name> [port]       # reserve port, generate run.sh, launch, wait for /healthz
farm.sh stop <name>               # TERM, 5s grace, KILL only if still ours
farm.sh restart <name>            # stop + start on the same port
farm.sh status [<name>]           # NAME PORT PID STATUS UPTIME IDLE
farm.sh logs <name> [lines]       # tail a log
farm.sh touch <name>              # mark active, resets the idle timer
farm.sh reap [ttl_seconds]        # stop instances idle >= ttl (default $HAKSTER_IDLE_TTL, 1800)
farm.sh prune                     # clear dead pid files and orphaned port markers
```

Environment: `HAKSTER_FARM_ROOT`, `HAKSTER_FARM_APP`, `NODE_BIN`, `HAKSTER_PORT_BASE` (8700),
`HAKSTER_PORT_SPAN` (100), `HAKSTER_IDLE_TTL` (1800), `HAKSTER_START_TIMEOUT` (10).

Run it from the server package:

```bash
npm --prefix /home/ghost/haksterAi/server run farm -- status
```

## Owner API (read-only)

`GET /api/admin/farm/status` — behind the existing owner gate (`requireOwner`), registered in
`server/src/index.js`. Returns a snapshot built by `server/src/farm/status.js`:

```json
{ "checkedAt": "...", "readOnly": true, "root": "...", "app": "...", "layout": "userspace|root-owned",
  "initialised": true, "instanceCount": 0, "counts": {"ok":0,"unhealthy":0,"stopped":0,"stale":0},
  "instances": [{"name":"","port":0,"pid":0,"running":false,"status":"ok|unhealthy|stopped|stale",
                 "health":{"ok":true,"status":200,"ms":57},"uptimeSec":0,"idleSec":0,
                 "lastSeenAt":null,"createdAt":null,"logFile":"","logBytes":0,"metaPresent":true}],
  "ports": {"reserved":[{"port":8700,"owner":"alpha"}],"orphaned":[]}, "notes": [] }
```

Optional `?name=<instance>` filters to one instance. The snapshot only stats files, reads
`/proc`, runs `ps -o etimes=` and issues a bounded loopback `GET /healthz` per running
instance. It **never** writes, signals, reaps or reclaims a port marker, so a panel refresh
cannot change farm state — lifecycle stays in `farm.sh`. A pid it cannot vouch for is reported
`stale` and left untouched.

## Safety contract

`farm.sh` never signals a process it did not start. Before any `TERM`/`KILL` it reads
`/proc/<pid>/cmdline` and requires it to contain this farm's `app.js` path. A recycled pid,
a foreign process, or an unreadable cmdline is reported as a stale record and left alone —
the pid file is blanked, the process is not touched.

Port reservation is atomic (`set -o noclobber` on the marker file) and a marker is only
reclaimed when its owning instance directory no longer exists, so a stopped or crashed
instance keeps its port and comes back on the same one.

## Instance behaviour notes

- Health is the only proof of life during `start`; the pid is ambiguous for the few
  milliseconds while the launcher `exec`s into node.
- `reap` does not release the port reservation — a reaped instance returns on the same port.
- A failed `start` releases its reservation and blanks its pid so it cannot squat a port.
- `reap` never stops an instance with no `seen` stamp; it stamps it and moves on.

## Moving to the root-owned layout (owner action — not performed by an agent)

```bash
sudo install -d -o ghost -g ghost /opt/hakster/app /opt/hakster/bin /srv/hakster-farm
sudo install -o ghost -g ghost -m 0644 /home/ghost/haksterAi/server/src/farm/app.js  /opt/hakster/app/app.js
sudo install -o ghost -g ghost -m 0755 /home/ghost/haksterAi/server/src/farm/farm.sh /opt/hakster/bin/farm.sh
sudo install -o ghost -g ghost -m 0644 /home/ghost/haksterAi/server/src/farm/deploy/hakster.slice \
                                    /etc/systemd/system/hakster.slice
sudo systemctl daemon-reload
```

Then export the matching paths before use:

```bash
export HAKSTER_FARM_ROOT=/srv/hakster-farm
export HAKSTER_FARM_APP=/opt/hakster/app/app.js
/opt/hakster/bin/farm.sh init
# run individual instances inside the slice:
systemd-run --slice=hakster.slice --unit=hakster-farm-<name> /opt/hakster/bin/farm.sh start <name>
```

Installing the slice and starting units is owner config (RULE #0). The file is staged in
`deploy/` for that decision, never installed automatically.
