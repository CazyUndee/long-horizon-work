# long-horizon-work

A [pi](https://pi.dev) package for long-horizon work: one extension, one base command.

`work` bundles goals and autonomous improve loops, durable diary memory, user-global memory,
host tasks, background jobs, session-set save/restore, peer messaging, multi-agent fleet
orchestration, speed telemetry, and the DeepAI gateway behind:

```
/work
```

Tools keep their existing names (`goal`, `diary`, `memory`, `background`, `peer_*`,
`fleet_*`, etc.), and state directories are unchanged.

## Quickstart

After `pi install`, use `/work`:

```
/work loop continuously improve my codebase - one verified improvement per cycle
/work status
/work today
/work diary <query>
/work help
```

A single-shot goal is just `/work <text>`, e.g. `/work refactor the auth module and add tests`.
Pause with `/work pause`, resume with `/work resume`, inspect everything with `/work dashboard`,
or export a scrubbed report with `/work export`.

## Command map

| Command | Purpose |
|---|---|
| `/work ...` | Goal command or new goal mandate; bare `/work` shows goal status. |
| `/work goal ...` | Explicit goal form, including `/work goal fleet` (the cross-workspace goal fleet report). |
| `/work save` | Snapshot all open pi sessions. |
| `/work load [file]` | Restore a saved session snapshot as tabs/windows. |
| `/work jobs [list\|log <id>\|kill <id>]` | Inspect or control background jobs from the operator side. |
| `/work speed` | Average output tokens/sec for the current model. |
| `/work deepaigate [status\|start\|stop\|log]` | Manage the local DeepAI OpenAI-compatible gateway on `127.0.0.1:8787`. |
| `/work peers [list\|send <target> <message>\|name <name>]` | Cross-session peer mailboxes. |
| `/work fleet [start\|stop\|status\|init\|lock\|unlock\|watch]` | Multi-agent fleet manager control panel. |
| `/work help` | List the available commands. |

The one intentional collision is `fleet`: `/work fleet ...` controls the multi-agent manager,
while `/work goal fleet ...` is the goal system's cross-workspace report. Every other goal
subcommand works directly under `/work` (for example `/work fleet` is the manager, while
`/work tasks`, `/work inbox`, `/work health`, and `/work workspaces` go to the goal system).

### Migrating from the old top-level commands

| Old | New |
|---|---|
| `/goal ...` | `/work ...` or `/work goal ...` |
| `/save`, `/load` | `/work save`, `/work load` |
| `/speed` | `/work speed` |
| `/deepaigate ...` | `/work deepaigate ...` |
| `/peers ...` | `/work peers ...` |
| `/fleet ...` | `/work fleet ...` |

## What's inside

The package manifest loads one entry point, `extensions/work/index.ts`. Its internal modules are
not separate top-level extensions and do not register extra slash commands.

| Module | What it provides |
|---|---|
| **goal** | Persistent goals and `loop` improve mode, focus rotation, pause/resume/defer, dashboard/summary/today/health/doctor/uptime/schedule, cross-workspace goal fleet views, host task inbox, questions and answers, session browser, daemon holder, and the `goal` + `diary` tools. |
| **memory** | User-global persistent memory facts, lessons, project paths, and references via the `memory` tool. |
| **background-jobs** | Fire-and-forget long jobs via the `background` tool: status/log/tail/kill and result re-injection on the agent's terms. Operators get the same list/log/kill controls through `/work jobs`. |
| **session-fleet** | Session-set heartbeat and snapshot/restore behind `/work save` and `/work load`. |
| **speed** | Session-derived output tokens/sec behind `/work speed`. |
| **peers** | Cross-session heartbeats, durable mailboxes, push delivery into another pi session, and the `peer_list` / `peer_send` / `peer_read` tools plus `/work peers`. |
| **fleet** | Multi-agent orchestration: manager role, worker slots and worktrees, task/steer/kill/abort, patch queue, checks/review/merge pipeline, validation and bisect, mail and forum tools, and `/work fleet`. |
| **deepaigate** | Local DeepAI Code gateway manager and the bundled zero-dependency gateway script behind `/work deepaigate`. DeepAI models use it at `http://127.0.0.1:8787/v1`; it needs a DeepAI account key (`DEEPAI_API_KEY`, a `.env`, or the app's secret store). Extension-managed gateways start with `--no-cors` and reject browser-origin requests, so a visited webpage cannot spend the local account. The `/work deepaigate log` view reads only a bounded newest tail of the growing log. `stop` verifies the recorded PID's command line before killing it, so a stale pid file cannot kill a recycled unrelated process. |

## Design notes

- **Loops never park on the operator.** Judgment calls are decided and recorded; only
  resource-gated items become tasks.
- **Loops don't self-stop.** Loop mode runs until the operator pauses or clears it.
- **The diary is the heartbeat.** One durable entry per cycle doubles as liveness evidence.
- **Hostile-input hardening.** File-, agent-, and operator-writable fields are scrubbed, clipped,
  and capped at parse and render boundaries; reads are tail-bounded and alias-checked.
- **One command surface.** `extensions/work/index.ts` captures module command registrations and
  serves them through `/work`; tool names and persistent state formats remain compatible.

## Install

```bash
pi install git:github.com/CazyUndee/long-horizon-work
# or once published to npm:
pi install npm:long-horizon-work
# or from a local checkout:
pi install ./pi-goal-package
```

Personal installs live in `~/.pi/agent/settings.json`; use `--local` for project scope. Try
without installing:

```bash
pi -e ./pi-goal-package
```

## Tests

The batteries run against the package directly, or against an installed `extensions/work/` tree:

```bash
node tests/work-battery.mjs     # one entry, one /work, routing, tools, completions
node tests/peers-battery.mjs    # peer delivery, quiet mode, refusals, cleanup
node tests/suite.mjs            # full goal/memory/job/pidcheck regression suite
node tests/suite.mjs --reverse  # order-independence proof
node tests/holder-battery.mjs
node tests/conform-battery.mjs
node tests/race226.mjs
node tests/race250.mjs
node tests/bg-battery.mjs
```

The suite resolves pi and jiti from the live `~/.pi/agent/install` tree, so running tests needs
pi installed on the machine. Fleet's own full 265-test core suite stays in its upstream
project; the consolidated package's work battery verifies its registration and command routing.

## Layout

```
pi-goal-package/
├── package.json                    # one manifest entry: extensions/work/index.ts
├── extensions/work/
│   ├── index.ts                    # ExtensionAPI composition + /work command router
│   ├── modules/
│   │   ├── goal.ts
│   │   ├── memory.ts
│   │   ├── background-jobs.ts
│   │   ├── session-fleet.ts
│   │   ├── speed.ts
│   │   ├── peers.ts
│   │   └── deepaigate.ts
│   ├── deepaigate/deepaigate.mjs   # bundled zero-dependency gateway
│   └── fleet/                      # fleet core, extension adapters, CLI and git shim
├── tests/                          # work + peers batteries and standing regressions
└── README.md
```

Runtime dependencies: none beyond pi's host-provided peer packages. No network access or
telemetry beyond the local services the user explicitly configures (for example the DeepAI
gateway). State lives in `~/goal-diary/`, `~/goal-inbox/`, `~/.pi-goal/`,
`~/.pi/agent/memory/`, `~/.pi/agent/peers/`, `~/.pi/agent/fleet/`, and `~/.deepai-code/`.
