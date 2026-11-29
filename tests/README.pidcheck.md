# pidcheck

Process-fixture hygiene sweep for the goal-tests harness.

**Why it exists.** On 2026-11-16 an audit found five orphaned `fake.js` children alive
on this machine, left by earlier battery runs. The battery kills its holder with
`process.kill()`; on Windows that is `TerminateProcess`, which runs **no exit hooks**,
so the holder's exit-time cleanup never fired and its child leaked on every run. Disk
fixtures had a sweep; processes had none. This is that sweep.

## Usage

```
node pidcheck.mjs [--quiet] [--json]          report orphaned fixtures
node pidcheck.mjs --reap                      DRY RUN: show what would be killed
node pidcheck.mjs --reap --yes                kill confirmed zombies, then verify
node pidcheck.mjs --audit                     report EVERY orphaned node/js process
node pidcheck.mjs --help                      this usage
```

Exit codes: `0` nothing to do (or reaped and re-verified), `1` leaks found/left,
`2` error (bad flag, contradictory flags, or the process table could not be enumerated).

The contract is pinned for every mode on a clean table (suite phase 24), because a probe
across 8 modes x 4 table states found no inconsistency and the most common invocation is a
healthy machine scanned with some flag:

| state | default | --quiet | --json | --reap | --reap --yes | --audit |
|---|---|---|---|---|---|---|
| clean | 0 | 0 | 0 | 0 | 0 | 0 |
| orphan fixture | 1 | 1 | 1 | 1 | 0 (reaped+verified) | 0 (advisory) |
| stale fixture | 0 | 0 | 0 | 0 | 0 | 0 |
| out-of-scope node process | 0 | 0 | 0 | 0 | 0 | 0 |

Two deliberate consequences: `--audit` is advisory so it never returns non-zero, and
staleness is report-only so it never changes the exit code - otherwise a leak the reap path
cannot clear would leave a gate that no automated action can turn green.

**Enumeration survives a restricted `PATH`.** Every enumerator is tried by bare name *and*
by absolute fallback - `wmic`/`powershell` under `%SystemRoot%`, `ps` in `/bin` and
`/usr/bin` - via one shared `firstWorking()` resolver, so cron jobs, service accounts and
minimal containers still enumerate instead of reporting "cannot enumerate processes". Each
failure is reduced to one line (errno code, else first stderr line), so the error says which
form was rejected rather than dumping the child's whole stderr. Verified with
`env -i PATH=/usr/bin`: exit 2 before, a full sweep after.

**Enumeration has a deadline.** `PIDCHECK_TIMEOUT_MS` (100-600000, default 60000) bounds
every `wmic`/`powershell`/`ps` call. A hung enumerator previously blocked the sweep
forever - and a hung gate is indistinguishable from a slow test, so nobody investigates;
it is now an error (`exit 2`, empty stdout) naming the deadline and the knob to raise. The
default is deliberately generous (60s vs a 0.9-3.3s normal cost): a deadline that fires on
a healthy-but-busy host is a false verdict, and its job is bounding a hang, not enforcing
speed.

**Modes are exclusive.** `report` (default), `--reap`, `--audit`. Contradictions are
errors, never silently narrowed instructions: `--audit --reap` exits 2 (audit never
kills) and `--yes` without `--reap` exits 2. `--json` works in all three modes - a
report, a plan (`--reap` alone), or a verdict (`--reap --yes`: `{reaped, killed,
skipped, survivors, verified}`). `--quiet` suppresses listings in every mode.

Environment: `PIDCHECK_FORCE_CIM=1` forces the PowerShell CIM enumerator (for machines
without `wmic`); `PIDCHECK_TRACE_ENUM=1` traces `enumerations` and `confirm_batches` to
stderr. Both take a documented boolean vocabulary - `1/true/yes/on` and `0/false/no/off`
- and **any other value exits 2**. Unset or empty means off. (Before this rule,
`PIDCHECK_TRACE_ENUM=0` *enabled* tracing and `PIDCHECK_FORCE_CIM=true` was silently
ignored: a non-empty string is truthy, and the code compared against `"1"`.)

## What counts as a fixture

Three tiers, derived rather than listed, so a new fixture script needs no edit here:

1. `fake.js` **in the script position** - the process runs it, wherever it lives
   (plantable anywhere, including the temp dir `holder-battery.mjs` uses);
2. any process **executing** a script from this directory - the path must be a token that
   starts with this directory and ends in `.js`/`.mjs`/`.cjs`;
3. inline `node -e "<source>"` whose **code** carries harness vocabulary (`daemon.log`,
   `DAEMON_HOLDER`, `holder-battery`, `fake.js`) - the shape `holder-battery.mjs` actually
   spawns, and the shape of the original leak. Only the code token is inspected, and inline
   evaluation has no script position at all, so neither the code string nor a data argument
   can be mistaken for a script file.

Residual, stated rather than hidden: inline code that itself contains harness vocabulary is
treated as ours. There is no way to attribute inline code from outside, and the alternative
(missing a real leaked holder) is worse than a false positive that also requires the
process to be orphaned **and** childless before anything happens.

Path spellings are normalised before comparison (cycle 40): the harness directory can
appear as a long path, an 8.3 short name (`ROONE~1.DES`), a junction, or a hybrid of those
(a short parent with a long leaf, which is what `os.tmpdir()` produces on this host). The
tool resolves both the directory and each candidate script through `fs.realpathSync.native`
and compares every spelling, so a fixture stays visible however either side was spelled. The
resolver is injected into the pure core, which keeps `pidcheck-core.mjs` free of `fs`.

Tiers 1-2 are position-shaped on purpose: **executing is not mentioning, and it is not
passing either.** A user script that
simply takes a config path from this directory, or requires a helper here, is *not* a
fixture - otherwise an orphaned one would be killed by `--reap` (fixed 2026-11-22, with a
suite phase that stages exactly that process and asserts it survives a reap). `goal-tests`
is deliberately absent from the inline marker list for the same reason.

A leak planted with a **relative** script path is deliberately not classified: another
process's cwd cannot be resolved from outside, so it is surfaced by `--audit` instead of
being claimed as covered.

## Test seams

Two env vars exist purely so the reliability suite can exercise branches that a healthy
machine never reaches. They are named `PIDCHECK_TEST_*` so they cannot be mistaken for
configuration:

| var | effect |
|---|---|
| `PIDCHECK_TEST_EMPTY_TABLE=1` | pretend the enumeration returned nothing - exercises the refusal-to-report path (exit 2, empty stdout) |
| `PIDCHECK_TEST_HANG_ENUM=1` | swap in a never-returning enumerator - exercises the `PIDCHECK_TIMEOUT_MS` deadline |

Both are inert unless set, and both are covered by suite phases rather than by manual
testing, so the failure modes they simulate stay verified.

## POSIX platforms

Enumeration tries two forms in order: `ps -eo pid=,ppid=,etimes=,args=` (GNU procps, gives
ages so staleness works) then `ps -eo pid=,ppid=,args=` (enumeration only, ages unknown).
If neither is accepted - MSYS/git-bash and BSD `ps` reject `-eo` outright - the tool exits
`2` listing the forms it tried, rather than surfacing a bare `ps: unknown option` or
reading the empty table as clean. `PIDCHECK_FORCE_PS=1` forces this path on any platform,
which is how its failure mode is tested on a Windows host.

Full fidelity (including staleness) requires GNU procps; the age-unknown path is the
same contract the Windows date parsing already uses, so nothing silently claims an age it
could not read.

## JSON schema

`--json` emits one document per run, and the schema is uniform across modes so a consumer
never has to infer the mode from which keys happen to exist:

| field | report | `--reap` (dry) | `--reap --yes` | `--audit` |
|---|---|---|---|---|
| `scanned` | yes | yes | yes | yes |
| `fixtures[]` `{pid, ppid, parentAlive, cmd}` | yes | yes | yes | - |
| `orphans[]` `{pid, ppid, reapable, liveChildren, cmd}` | yes | yes | yes | - |
| `stale[]` `{pid, ppid, ageMs, parentAlive, cmd}` | yes | yes | yes | yes |
| `outOfScope[]` `{pid, ppid, liveChildren, cmd}` | yes | yes | yes | - |
| `orphaned[]` `{pid, ppid, liveChildren, cmd, inScope}` | - | - | - | yes |
| `dryRun` | - | `true` | `false` | - |
| `planned[]` | - | pids that *would* be killed | - | - |
| `reaped` | - | `false` | `true` only if the re-verify was clean | - |
| `killed[]` / `skipped[]` / `survivors[]` / `verified` | - | - | yes | - |

Two rules this table encodes, both learned from consumers asking the wrong question:

- **`dryRun` is always present in reap modes.** It used to be emitted only when there was
  something to reap, so on a clean table a dry run and a real reap produced byte-identical
  documents (`{reaped: true, killed: [], verified: true}`) and "I asked and it was clean"
  was indistinguishable from "I reaped".
- **`reaped` never claims an action that did not happen.** A dry run reports `reaped: false`
  even when the table is already clean; `verified` carries the table state instead.

Exit codes are unchanged by any of this - they remain the primary verdict.

## A leaked fixture need not be an orphan

Orphans are only one way a fixture leaks. If a holder **hangs**, its `fake.js` stays alive
forever with a live parent, and orphan-based verdicts report `PASS` (reproduced
2026-11-22 with a two-minute-old fixture under a live parent). Age is the property that
defines the leak, so fixtures older than `PIDCHECK_STALE_MS` (1000-86400000, default
15 min) are reported:

```
  STALE fixture pid=15008 ppid=16784 alive 7s (parent alive) :: .../fake.js
NOTE: 1 fixture(s) exceeded the 2s staleness budget - not reaped (a long fixture may be
deliberate); pass --reap --yes if they are yours.
```

`--json` carries `stale: [{pid, ppid, ageMs, parentAlive, cmd}]`. Aging is read from
`CreationDate` (wmic and the CIM fallback) or `ps -eo ... etimes=`; a process whose age
cannot be read is never called stale.

Both Windows paths emit the **same fixed UTC format** (`yyyyMMddHHmmss`). This matters:
PowerShell stringifies a `DateTime` in the machine's locale (`11/22/2026 13:57:20`), which
is ambiguous and therefore refused by the parser - so with the naive command, ages were
silently absent on exactly the machines without `wmic`, and staleness never fired there
(found 2026-11-22, pinned by a suite phase that forces the CIM path).

Staleness is **report-only and does not change the exit code**, deliberately: the reap
path only touches orphans, so failing here would leave a gate that no automated action
can turn green again. The disclosure makes the leak visible; a human decides - and the
note says so, naming the action that actually works ("stop the owning process, or kill the
pid by hand"). It must not suggest `--reap`: a fixture with a live parent is not an
orphan, so a reap would print PASS and leave the line standing.

## Audit tells you whether `--reap` would act

`--audit` sees every orphaned node/js process, but `--reap` only touches fixtures, so a
label like "zombie" would imply cleanup the reap path will never perform. Each audit line
states one disposition:

- `zombie - reapable` - a fixture orphan `--reap` will kill;
- `IN USE, never reaped (hosting children N,M)` - a fixture orphan supervising something
  live (the actor0 / DeepSeek shape);
- `out of reap scope (not a fixture), no children` / `..., hosting children N` - visible
  here, but **not** something `--reap` acts on; it needs a human.

The rule: a mode that reports must not imply an action another mode will not take.

Applied to every promise the tool makes, including the small ones. A dry run with only
in-use orphans says `nothing here is reapable (N orphan(s) host live children and are
never reaped)` rather than "kill the above", and a reap that skipped in-use orphans says
`nothing reapable remains (N in-use orphan(s) left running) - PASS` rather than "table now
clean", because a fixture is still running. This family has produced three defects
(cycles 20, 28, 29) and each fix is now gated by wording assertions, not by inspection.

The converse is enforced too, in every mode: a verdict discloses its own blind spot. When
orphaned node processes exist that the sweep cannot touch, a text run prints

```
NOTE: N orphaned node process(es) are OUTSIDE reap scope (not fixtures) - this sweep
cannot touch them; run --audit to see them.
```

and `--json` carries `outOfScope: [{pid, ppid, liveChildren, cmd}]`. Exit codes are
unchanged (they are not our fixtures) - but a reap-only user can no longer read `PASS` as
"the machine is clean".

## Safety rules (all structural, none of them advisory)

- **Orphaned is not disposable.** A process whose parent died can still be the live
  supervisor of a running service. Two such "orphans" existed on this machine: the
  actor0 MCP daemon (hosting an active `mcp-serve.ts`) and a DeepSeek supervisor
  (hosting `d:\projects\deepseek\server.js`). Anything with live descendants is
  classified **IN USE** and never reaped, including during the post-kill re-verify.
- **`--reap` alone is a dry run.** Act requires `--yes`.
- **Identity, not just pid.** Every target is re-confirmed by pid **and** full command
  line against a fresh table immediately before the kill, so a pid recycled by Windows
  between enumeration and kill is never killed by mistake. One confirmation per batch.
- **Never trust the kill.** After killing, the table is re-enumerated and must be clean;
  one SIGKILL escalation is allowed for childless survivors before failing.
- **Never a false green.** If the process table cannot be enumerated, the tool exits `2`
  and prints nothing to stdout - an empty table must never read as PASS.
- **It must see itself.** The running sweep is always in the process table, so a table
  that does not contain its own pid is not a reliable picture of the machine (broken
  parser, unexpected `ps` dialect, truncated pipe). That is a refusal (exit `2`), not a
  "clean" verdict - and the same check rejects a zero-row table.
- **The sweep always matches itself,** so its own ancestor chain is excluded from all
  verdicts.

## Files

| file | role |
|---|---|
| `pidcheck.mjs` | CLI: enumerate, classify, kill, verify, report |
| `pidcheck-core.mjs` | pure decision logic + platform parsers (no processes, no clock, no fs) |
| `pidcheck-battery.mjs` | 251 assertions over synthetic tables - the safety matrix, process-free |
| `suite.mjs` | phase tests that stage real leaks, in-use supervisors, inline fixtures, CIM fallback |

Parser integrity is also checked against tools that share no code with this one: the
suite compares the swept row count with `tasklist`'s (delta <= 5). Synthetic fixtures and
the wmic/CIM cross-check can both be wrong in the same way; an independent count cannot.
Measured 2026-11-21: 421 = 421 = 421 (pidcheck, tasklist, Get-Process). Injecting ~4% row
loss moves it to 408 vs 424, which the check rejects.

The kill-and-escalate loop lives in `pidcheck-core.mjs` (`reapAndVerify`) with every side
effect injected - snapshot, kill, sleep, verify - so the escalation branch is pinned without a
real process. That branch is otherwise dead code on Windows, where TerminateProcess always
succeeds and the first kill never leaves a survivor.

Coverage includes the whole **disposition space**, not just the pairwise cases: all 16
combinations of `inScope x orphan x childless x stale` are checked, because a cell where two
views disagree is how a user gets contradictory advice ("reapable" in one line, "never
reaped" in another). The views - `classify`, `staleFixtures`, `auditOrphans` - must agree on
every cell, and no process may be stale-reported while outside reap scope.

The battery exists because the dangerous cases cannot be staged for real: putting a
wrong verdict on a live service in the way of a kill risks the operator's machine. A
pure function can be proven instead. The suite covers what must be real - actual
spawning, actual leaking, actual killing - and ends with teardown gates for leaked
processes and leaked fixture files.

## Test cost

The suite section stages real leaks, so it pays a full process sweep per invocation and is
the slowest thing in this repository by two orders of magnitude. Measured 2026-11-24 with
`PIDCHECK_TIMING=1` (per-phase marks) on a busy host (~20 node processes):

| phase | what it proves | wall |
|---|---|---|
| 0-4 | clean table, detect, dry run, reap, in-use guard | ~11s |
| 5-9 | batching, env wiring, parsers, CLI contract, exit codes | ~34s |
| 10-12 | JSON verdicts, CIM, values | ~16s |
| 13 | concurrent reaps | ~5-48s (load-sensitive) |
| 14-21 | coverage of modes and seams | ~35s |
| 22-25 | over-reach, audit disclosure, exit matrix, path aliases | ~30s |
| **total** | | **125-195s** (range is host load, not code) |

64 full sweeps plus 4 `--help` (validation-only) invocations and 26 spawned plants account
for it: a sweep costs 1.0-4.0s depending on load, so the section's cost is mostly sweeps.
That floor is **coverage-bound, not waste-bound** - each sweep exercises a different mode or
contract (report, `--json`, `--audit`, `--audit --json`, `--reap` dry, `--reap --yes`,
forced CIM, forced ps, hang seam, empty-table refusal). What *was* waste, and was removed:

- phases 15 and 16 planted the same relative-path orphan twice - merged into one plant;
- the settle after orphaning was folklore at 1500/1800ms (the parent's exit is already
  awaited) - replaced by polling for the actual precondition;
- flag/combination acceptance loops appended `--help`, which runs *after* validation, so
  proving a flag is legal no longer pays an enumeration (saved ~7s per loop);
- the boolean vocabulary moved into `parseBool` (21 battery cases), so the suite pins wiring
  with 3 runs instead of one per spelling;
- the exit-code matrix ran `--audit` three times even though all three forms share one
  `process.exit(0)` - now once (that redundancy alone cost ~7s, and the untrimmed phase
  measured 28s);
- one fixed settle in the race phase duplicated the poll's own first attempt.

Use `PIDCHECK_TIMING=1 node suite.mjs` to re-measure (it prints per-phase marks); do not
re-add a fixed sleep without first checking whether the preceding wait already guarantees the
condition, and do not add a redundancy a shared code path already covers.

## Cost notes

One enumeration is ~0.9 s via `wmic` and ~3.3 s via the CIM fallback (3.7x, measured).
A reap costs three enumerations (initial, batched confirmation, post-kill verify), which
is why confirmation is batched rather than per-orphan: a 3-leak reap took 5.0-6.7 s
per-orphan and takes ~2.2-2.5 s batched.
