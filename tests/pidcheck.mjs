// pidcheck.mjs - process-fixture hygiene sweep for the goal-tests harness.
//
// WHY: the 21:22 incident (2026-11-16) left five orphaned fake.js children alive
// for cycles. Windows hard-kill is TerminateProcess, which runs NO exit hooks, so
// any cleanup delegated to the spawned child's parent silently never fires. Disk
// fixtures had a sweep; processes had no analog until this file.
//
// WHAT: enumerate every process, then flag harness fixtures (fake.js, or anything
// executing code from this directory) whose parent pid is gone. Read-only.
// it never kills anything, so it is safe inside the reliability suite.
//
// Ported from pidcheck.ps1 to node so the suite does not shell out to PowerShell
// (one source of truth, ~5x faster, and it now also runs on posix CI).
//
// Usage: node pidcheck.mjs [--json] [--quiet] [--reap [--yes]] [--audit]
// Exit:  0 = no leaked fixtures (or reap cleared them), 1 = leaks found/left,
//        2 = could not enumerate.
//
// --reap is DESTRUCTIVE but tightly gated: it only touches processes already
// classified as harness fixtures (fake.js / scripts in this directory) whose parent
// is
// dead, and never anything in this process's own ancestor chain. Without --yes it
// is a dry run, so the safe form is available to any audit.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const WIN = process.platform === "win32";
const argv = new Set(process.argv.slice(2));

// Flags are validated (cycle 13): an unknown flag used to be SILENTLY IGNORED, so a
// typo such as `--repa` ran a plain sweep and exited 0 "PASS" - the operator believes
// the reap happened when nothing was touched. Hygiene tools must never accept a
// misspelled instruction silently.
const FLAGS = ["--json", "--quiet", "--reap", "--yes", "--audit", "--help"];
const unknown = [...argv].filter((a) => !FLAGS.includes(a));
if (unknown.length) {
  console.error(`pidcheck: unknown flag(s): ${unknown.join(", ")}${String.fromCharCode(10)}` +
    `valid: ${FLAGS.join(" ")}  (--help for usage)`);
  process.exit(2);
}
if (argv.has("--help")) {
  console.log([
    "pidcheck - harness process-fixture hygiene sweep",
    "",
    "  node pidcheck.mjs [--quiet] [--json]           report orphaned fixtures",
    "  node pidcheck.mjs --reap                        DRY RUN: show what would be killed",
    "  node pidcheck.mjs --reap --yes                  kill confirmed zombies, then verify",
    "  node pidcheck.mjs --audit                       report EVERY orphaned node/js process",
    "  node pidcheck.mjs --help                        this usage",
    "",
    "  modes are exclusive: report (default) | --reap | --audit; --yes only with --reap",
    "  --json works with all three modes (machine-readable report / plan / verdict)",
    "",
    "  exit 0 = nothing to do (or reaped+verified)  1 = leaks found/left  2 = error",
    "  env PIDCHECK_FORCE_CIM=1    force the PowerShell CIM enumerator (no wmic)",
    "  env PIDCHECK_TRACE_ENUM=1   trace enumerations + confirm batches to stderr",
    "  env PIDCHECK_TIMEOUT_MS=N   enumeration deadline in ms (100-600000, default 60000)",
    "  env PIDCHECK_STALE_MS=N     staleness budget in ms (1000-86400000, default 900000)",
    "  env PIDCHECK_FORCE_PS=1     use the POSIX ps enumerator (test the fallback path)",
    "  env PIDCHECK_TEST_EMPTY_TABLE=1 / PIDCHECK_TEST_HANG_ENUM=1",
    "                                test seams: fake a broken enumerator (suite only)",
    "  (booleans accept 1/true/yes/on and 0/false/no/off; anything else is an error)",
    "",
    "Safety: fixture-scoped; never kills a process with live children (in use); re-confirms",
    "pid AND command line against a fresh table before every kill (PID recycling).",
  ].join(String.fromCharCode(10)));
  process.exit(0);
}

const asJson = argv.has("--json");
const quiet = argv.has("--quiet");
const reap = argv.has("--reap");
const audit = argv.has("--audit");
const confirm = argv.has("--yes");

// MODE VALIDATION (cycle 15). Fixing silent flag-drops one pair at a time kept missing
// pairs: --reap+--json lost the reap (cycle 14), then --audit+--reap --yes lost the
// reap too (audit exits before the reap path), and a bare --yes did nothing at all.
// The modes are therefore exclusive by construction and every contradiction is an
// ERROR rather than a silently narrower action than the operator asked for.
const conflicts = [];
if (audit && reap) conflicts.push("--audit and --reap are separate modes (audit never kills)");
if (confirm && !reap) conflicts.push("--yes only applies to --reap");
if (conflicts.length) {
  console.error(`pidcheck: ${conflicts.join(";" + String.fromCharCode(10) + "pidcheck: ")}` +
    String.fromCharCode(10) + "  (--help for usage)");
  process.exit(2);
}

// The sweep's OWN command line always matches its own fixture rules (this file lives
// in the harness directory), so the whole spawn chain of this process is excluded.
// All decision logic now lives in pidcheck-core.mjs and is unit-tested there.
import {
  classify, zombieScan as coreZombieScan, ancestorChain, auditOrphans, parseWmicList, parsePs,
  nameFromCmd, sanityCheck, parseBool, TRUE_WORDS, FALSE_WORDS,
  parseTimeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS,
  staleFixtures, DEFAULT_STALE_MS, MIN_STALE_MS, MAX_STALE_MS, parseBoundedInt,
  reapAndVerify, firstWorking,
} from "./pidcheck-core.mjs";
const HARNESS_DIR = String(import.meta.dirname ?? "");

// Path ALIASES (cycle 40): the harness directory can be spelled differently by different
// callers - an 8.3 short name ("ROONE~1.DES"), a junction, or a symlinked checkout. Comparing
// one spelling made fixtures invisible whenever the tool and the fixture disagreed. The
// canonical form is resolved once, here, so the pure core can stay free of fs.
const HARNESS_ALIASES = (() => {
  const out = new Set();
  if (HARNESS_DIR) {
    out.add(HARNESS_DIR);
    try { out.add(String(fs.realpathSync.native(HARNESS_DIR))); } catch {}
  }
  return [...out].filter(Boolean);
})();

// Resolver handed to the pure core so it can compare canonical spellings too. A path can be
// HYBRID (8.3 parent + long leaf), so neither the raw nor the canonical DIRECTORY spelling is
// enough on its own; resolving the candidate itself is what makes the comparison exact.
// Returns the input unchanged when it cannot be resolved (the file may have exited already).
const CANONICAL = (p) => {
  try { return String(fs.realpathSync.native(p)); } catch { return p; }
};

// The CIM fallback is the path that fires on Windows builds WITHOUT wmic (Win11 24H2,
// Server 2025). On this machine wmic exists, so the fallback never executes in normal
// operation - an untested fallback fails exactly when it is needed. PIDCHECK_FORCE_CIM
// forces it so the reliability suite can exercise it on every run.
// ENV CONTRACT (cycle 16). The env layer had the same silent-misconfiguration bug the
// flags had: `PIDCHECK_TRACE_ENUM=0` and `=false` ENABLED tracing (any non-empty string
// is truthy), while `PIDCHECK_FORCE_CIM=true` was silently ignored (`=== "1"`). An
// operator who writes "false" and gets the opposite, or writes "true" and gets nothing,
// cannot tell from the outside. Unrecognised values are therefore an error.
function envFlag(name) {
  const decision = parseBool(process.env[name]);
  if (decision === null) {
    console.error(`pidcheck: ${name}="${process.env[name]}" is not a boolean` + String.fromCharCode(10) +
      `  use ${TRUE_WORDS.join("/")} or ${FALSE_WORDS.join("/")}`);
    process.exit(2);
  }
  return decision;
}

const FORCE_CIM = envFlag("PIDCHECK_FORCE_CIM");

// Every external enumerator gets a deadline (cycle 21): a hung wmic/powershell/ps must
// become an ERROR, never an indefinite block. Validated like the other inputs.
const timeoutDecision = parseTimeoutMs(process.env.PIDCHECK_TIMEOUT_MS);
if (!timeoutDecision.ok) {
  console.error(`pidcheck: PIDCHECK_TIMEOUT_MS="${process.env.PIDCHECK_TIMEOUT_MS}" invalid: ${timeoutDecision.reason}` +
    String.fromCharCode(10) + `  use an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} (default ${DEFAULT_TIMEOUT_MS})`);
  process.exit(2);
}
const ENUM_TIMEOUT_MS = timeoutDecision.ms;

// Staleness budget (cycle 24): a fixture leak need not be an orphan - a hung holder
// leaves its fake alive with a LIVE parent, invisible to both report modes. Validated
// like every other input so a typo cannot quietly disable the check.
const staleDecision = parseBoundedInt(process.env.PIDCHECK_STALE_MS,
  { def: DEFAULT_STALE_MS, min: MIN_STALE_MS, max: MAX_STALE_MS });
if (!staleDecision.ok) {
  console.error(`pidcheck: PIDCHECK_STALE_MS="${process.env.PIDCHECK_STALE_MS}" invalid: ${staleDecision.reason}` +
    String.fromCharCode(10) + `  use an integer between ${MIN_STALE_MS} and ${MAX_STALE_MS} (default ${DEFAULT_STALE_MS})`);
  process.exit(2);
}
const STALE_MS = staleDecision.ms;
// The CIM command emits an UNAMBIGUOUS timestamp. PowerShell stringifies a DateTime in
// the machine's locale ("11/22/2026 13:57:20"), which the CIM_DATETIME parser rejects -
// so on exactly the machines that need this fallback (no wmic) staleness was silently
// disabled: age unknown, nothing reported (found 2026-11-22). UTC + fixed format here
// means one parser serves both enumerators; a null CreationDate stays empty.
const CIM_CMD = "Get-CimInstance Win32_Process | ForEach-Object { \"ProcessId=$($_.ProcessId)\"; \"ParentProcessId=$($_.ParentProcessId)\"; \"CreationDate=$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss') + '+000' })\"; \"CommandLine=$($_.CommandLine)\"; \"\" }";

// TEST SEAM (never for production): PIDCHECK_TEST_HANG_ENUM swaps the enumerator for a
// command that never returns, so the deadline above is verifiable end-to-end.
const HANG_ENUM = envFlag("PIDCHECK_TEST_HANG_ENUM");
// TEST SEAM + portability switch: force the POSIX enumerator even on Windows, so its
// success path can be exercised on Linux and its failure path is testable here.
const FORCE_PS = envFlag("PIDCHECK_FORCE_PS");
const hangOnce = () => execFileSync(process.execPath, ["-e", "setTimeout(()=>{},60000)"],
  { encoding: "utf8", timeout: ENUM_TIMEOUT_MS });

function listWindows() {
  if (HANG_ENUM) hangOnce();
  // wmic /format:list is the cheapest built-in that gives PID + PPID + command line in
  // One shot on Windows. Values are raw (no CSV quoting games); command lines may
  // contain '=', so split at the FIRST '='. Where wmic is absent the PowerShell CIM
  // instance emits the same shape, so both go through the same parser.
  //
  // Each tool is tried by bare name AND by absolute path (cycle 47). A restricted PATH -
  // cron, a service account, a minimal container - otherwise made the sweep report
  // "cannot enumerate processes" even though both tools exist on disk, and a hygiene tool
  // that cannot enumerate in the environment it is most needed in is useless. Verified with
  // `env -i PATH=/usr/bin`: before, exit 2; after, a full sweep.
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const WMIC = ["wmic", path.join(root, "System32", "wbem", "WMIC.exe")];
  const PWSH = ["powershell", path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")];
  const pick = (candidates, args) => {
    const r = firstWorking(candidates, (exe) =>
      execFileSync(exe, args, { encoding: "utf8", maxBuffer: 32 << 20, timeout: ENUM_TIMEOUT_MS }));
    if (!r.ok) throw new Error(r.errors.join("; "));
    return r.value;
  };

  if (!FORCE_CIM) {
    try {
      return parseWmicList(pick(WMIC,
        ["process", "get", "ProcessId,ParentProcessId,CreationDate,CommandLine", "/format:list"]));
    } catch {}
  }
  return parseWmicList(pick(PWSH, ["-NoProfile", "-Command", CIM_CMD]));
}

// POSIX enumeration tries the forms in order (cycle 27). The first asks for `etimes`
// (age in seconds, GNU procps only) so staleness works; if the platform's ps rejects the
// keyword the second form still enumerates and ages are simply unknown (the contract
// staleness already handles). MSYS/BSD ps rejects `-eo` entirely, which is why the
// failure has to be an explicit list of what was tried rather than a bare spawn error.
const PS_FORMS = [
  ["-eo", "pid=,ppid=,etimes=,args="],
  ["-eo", "pid=,ppid=,args="],
];
function listPosix() {
  if (HANG_ENUM) hangOnce();
  const tried = [];
  for (const args of PS_FORMS) {
    // Bare name first, then the usual absolute locations: /bin and /usr/bin cover Linux
    // and macOS, so a minimal PATH does not break enumeration here either (cycle 48).
    // Bare name first, then the usual absolute locations: /bin and /usr/bin cover Linux
    // and macOS, so a minimal PATH does not break enumeration here either (cycle 48).
    // A rejected form must read as one pidcheck line, not as raw ps noise, so the
    // child's stderr is captured and reduced to its first line by firstWorking.
    const r = firstWorking(["ps", "/bin/ps", "/usr/bin/ps"], (exe) =>
      execFileSync(exe, args, {
        encoding: "utf8", maxBuffer: 32 << 20, timeout: ENUM_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      }));
    if (r.ok) return parsePs(r.value);
    // Report the FORM, not the individual paths: the operator needs to know which ps
    // invocation was rejected, not that three absolute paths were also tried.
    const first = r.errors[0] ?? "no candidate";
    const reason = first.slice(first.indexOf(": ") + 2) || first;
    tried.push(`ps ${args.join(" ")} (${reason})`);
  }
  const err = new Error("no usable ps form: " + tried.join("; "));
  err.psTried = tried;
  throw err;
}

// Enumeration counter: a full sweep costs ~1.16s, so HOW MANY TIMES the tool reads the
// table is a correctness-adjacent property (per-orphan re-reads made a 3-leak reap
// take 5-6.7s). Printed to stderr under PIDCHECK_TRACE_ENUM so tests can pin it
// without timing (timing assertions flake; counts do not).
// `confirm_batches` is the STRUCTURAL property: one TOCTOU confirmation per reap, no
// matter how many leaks. Total `enumerations` is not: a slow kill legitimately adds an
// escalation round, so asserting on it flakes under load (cycle 11 observed it).
let enumCount = 0;
let confirmBatches = 0;
let confirmedCount = 0;
if (envFlag("PIDCHECK_TRACE_ENUM")) {
  process.on("exit", () => process.stderr.write(
    `enumerations=${enumCount} confirm_batches=${confirmBatches} confirmed=${confirmedCount}` + String.fromCharCode(10)));
}
const enumerate = () => { enumCount++; return (WIN && !FORCE_PS) ? listWindows() : listPosix(); };

let procs;
try {
  procs = enumerate();
  // TEST SEAM (never for production use): PIDCHECK_TEST_EMPTY_TABLE simulates a broken
  // enumerator so the refusal branch below is verifiable on a healthy machine.
  if (envFlag("PIDCHECK_TEST_EMPTY_TABLE")) procs = [];
  // Refuse to answer on an untrustworthy table. This runs BEFORE any verdict, so a
  // silent zero/partial enumeration can never be reported as "clean" (cycle 18).
  const sane = sanityCheck(procs, process.pid);
  if (!sane.ok) {
    console.error(`pidcheck: refusing to report: ${sane.reason}` + String.fromCharCode(10) +
      "  a table without this process in it is not a reliable picture of the machine");
    process.exit(2);
  }
} catch (e) {
  // A deadline that fires is an ERROR, not a slow run - and it must say so plainly.
  const timedOut = e.code === "ETIMEDOUT" || /ETIMEDOUT/.test(String(e.message));
  console.error(timedOut
    ? `pidcheck: enumeration timed out after ${ENUM_TIMEOUT_MS}ms` + String.fromCharCode(10) +
      `  raise PIDCHECK_TIMEOUT_MS (max ${MAX_TIMEOUT_MS}) if this machine is simply slow`
    : "pidcheck: cannot enumerate processes: " + e.message);
  process.exit(2);
}
// Rename the final path segment into `name` for the fixture test.
for (const p of procs) {
  const seg = (p.cmd.match(/([^\\/\s"]+)$/) || [])[1] || "";
  p.name = seg;
}

// --audit widens the lens to EVERY orphaned node/js process, fixture or not, and
// only reports. Why: cycle-3 found two real orphans (the actor0 MCP daemon and a
// DeepSeek supervisor) that the fixture-scoped sweep cannot see by design, and both
// turned out to be hosting live services - the distinction this mode makes explicit.
// Self-exclusion first: the sweep always matches its own command line. Computed before the
// mode branches because every mode needs it (cycle 34 moved this up for --audit).
const pids = new Set(procs.map((p) => p.pid));
const selfChain = ancestorChain(procs, process.pid);

if (audit) {
  // Advisory lens: EVERY orphaned node/js process, fixture or not, with an IN USE vs
  // zombie verdict. Kill nothing - the two real orphans found in cycle 3 were hosting
  // live services, which is exactly why this mode is report-only.
  const found = auditOrphans(procs, { harnessDir: HARNESS_DIR, dirAliases: HARNESS_ALIASES, canonical: CANONICAL });
  // AUDIT'S OWN BLIND SPOT (cycle 34): the lens is orphan-scoped, so a fixture leaked
  // with a LIVE parent (hung holder) is invisible here while the plain report flags it.
  // A user who only runs --audit saw "0 orphaned" and concluded the machine was clean.
  const auditStale = staleFixtures(procs, { harnessDir: HARNESS_DIR, dirAliases: HARNESS_ALIASES, canonical: CANONICAL, staleMs: STALE_MS, selfChain });
  if (asJson) console.log(JSON.stringify({ scanned: procs.length, orphaned: found, stale: auditStale.map((f) => ({ pid: f.pid, ppid: f.ppid, ageMs: f.ageMs, parentAlive: f.parentAlive, cmd: f.cmd })) }, null, 2));
  else {
    console.log(`== audit: ${found.length} orphaned node/js process(es) of ${procs.length} scanned ==`);
    // --quiet applies here too (cycle 15): it used to be accepted and ignored, so a
    // cron-style `--audit --quiet` still printed the full table.
    for (const o of (quiet ? [] : found)) {
      // One clear disposition per orphan. "zombie" alone was misleading: the reap path
      // only touches fixtures, so an out-of-scope zombie looked actionable and was not
      // (cycle 19), while the in-use supervisor's line mixed two verdicts together.
      // Both facts matter and neither may be dropped: whether --reap would act (scope)
      // and whether the process is hosting something (in use). Ordering them as
      // scope-then-activity keeps one clear disposition per line without losing either.
      const kids = o.liveChildren.length ? `hosting children ${o.liveChildren.join(",")}` : "no children";
      const verdict = o.inScope
        ? (o.liveChildren.length ? `IN USE, never reaped (${kids})` : "zombie - reapable")
        : `out of reap scope (not a fixture), ${kids}`;
      console.log(`  pid=${o.pid} ppid=${o.ppid} ${verdict} :: ${o.cmd.slice(0, 115)}`);
    }
    if (auditStale.length) {
      console.log(`NOTE: ${auditStale.length} fixture(s) exceed the staleness budget and are NOT orphans` +
        ` (a hung holder keeps them alive) - the plain report lists them; this lens only sees orphans.`);
      if (!quiet) for (const f of auditStale) {
        console.log(`  pid=${f.pid} ppid=${f.ppid} STALE alive ${Math.round(f.ageMs / 1000)}s :: ${f.cmd.slice(0, 110)}`);
      }
    }
    console.log(quiet ? "audit: advisory only, nothing killed." : "audit is advisory only - nothing was killed.");
  }
  process.exit(0);
}

const { fixtures: targets, orphans } = classify(procs, { harnessDir: HARNESS_DIR, dirAliases: HARNESS_ALIASES, canonical: CANONICAL, selfChain });

// SCOPE DISCLOSURE (cycle 20). The reap path is fixture-scoped, so it can print PASS on
// a machine that --audit shows carrying an orphaned node process - the exact mirror of
// cycle 19's label bug, and worse for a user who only ever runs --reap: they conclude
// the machine is clean. The verdict now states its own blind spot.
const outsideScope = auditOrphans(procs, { harnessDir: HARNESS_DIR, dirAliases: HARNESS_ALIASES, canonical: CANONICAL }).filter((o) => !o.inScope);
const scopeNote = () => {
  if (!outsideScope.length) return;
  console.log(`NOTE: ${outsideScope.length} orphaned node process(es) are OUTSIDE reap scope (not fixtures)` +
    ` - this sweep cannot touch them; run --audit to see them.`);
};

// STALE FIXTURES (cycle 25): the leak class that is not an orphan. A hung holder keeps
// its fake alive with a live parent, so the orphan-based verdicts said PASS (reproduced
// 2026-11-22). Reported, never reaped: a long-lived fixture with a live parent may be a
// deliberate long run, and only a human can tell.
const stale = staleFixtures(procs, { harnessDir: HARNESS_DIR, dirAliases: HARNESS_ALIASES, canonical: CANONICAL, staleMs: STALE_MS, selfChain });
const ageLabel = (ms) => {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  return `${(s / 3600).toFixed(1)}h`;
};
const staleNote = () => {
  if (!stale.length) return;
  for (const f of stale) {
    console.log(`  STALE fixture pid=${f.pid} ppid=${f.ppid} alive ${ageLabel(f.ageMs)}` +
      ` (${f.parentAlive ? "parent alive" : "parent gone"}) :: ${f.cmd.slice(0, 100)}`);
  }
  // The note must not suggest an action this tool will not take, and must not HIDE one it
  // will. History: it said "pass --reap --yes if they are yours" when a live-parented
  // fixture cannot be reaped (cycle 28), then over-corrected into a blanket "never
  // reaped" that was wrong for the mixed case (cycle 38) - a stale ORPHAN is reapable, so
  // the note claimed an inaction the very next command would perform. All three cases are
  // now named explicitly, including the counts, so neither direction can mislead.
  const liveParented = stale.filter((f) => f.parentAlive).length;
  const childless = stale.length - liveParented;
  let why;
  if (liveParented && childless) {
    why = `${childless} can be cleared with --reap --yes; ${liveParented} have a live parent and are` +
      ` never reaped - stop the owning process, or kill those pids by hand`;
  } else if (liveParented) {
    why = "all have a live parent and are never reaped - stop the owning process, or kill the pids by hand";
  } else {
    why = "all are childless and can be cleared with --reap --yes";
  }
  console.log(`NOTE: ${stale.length} fixture(s) exceeded the ${ageLabel(STALE_MS)} staleness budget` +
    ` - ${why}.`);
};

const result = {
  scanned: procs.length,
  outOfScope: outsideScope.map((o) => ({ pid: o.pid, ppid: o.ppid, liveChildren: o.liveChildren, cmd: o.cmd })),
  stale: stale.map((f) => ({ pid: f.pid, ppid: f.ppid, ageMs: f.ageMs, parentAlive: f.parentAlive, cmd: f.cmd })),
  fixtures: targets.map((p) => ({ pid: p.pid, ppid: p.ppid, parentAlive: pids.has(p.ppid), cmd: p.cmd })),
  orphans: orphans.map((p) => ({ pid: p.pid, ppid: p.ppid, reapable: p.reapable, liveChildren: p.liveChildren, cmd: p.cmd })),
};

// --json is a machine contract: JSON and nothing else, exit code carries the verdict.
// It used to short-circuit here REGARDLESS of --reap, so `--reap --yes --json` printed
// a report and killed nothing - the same silent-no-op class as the typo'd flag
// (cycle 13/14). A reap now completes first and reports its own JSON result below.
const reportMode = asJson && !reap;
if (reportMode) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(orphans.length === 0 ? 0 : 1);
} else if (!asJson && !quiet) {
  console.log(`== scanned ${result.scanned} processes; ${result.fixtures.length} harness fixture(s) ==`);
  for (const f of result.fixtures) {
    console.log(`  pid=${f.pid} ppid=${f.ppid} parentAlive=${f.parentAlive} ${f.cmd.slice(0, 140)}`);
  }
  for (const o of result.orphans) {
    const tag = o.reapable ? "ORPHAN" : `ORPHAN-IN-USE (live children ${o.liveChildren.join(",")})`;
    console.log(`  ${tag} pid=${o.pid} ppid=${o.ppid} ${o.cmd.slice(0, 140)}`);
  }
}

if (orphans.length === 0) {
  // A dry run must be distinguishable from a real reap even when there was nothing to
  // reap (cycle 52): both used to emit {reaped: true, killed: [], verified: true}, so a
  // consumer could not tell "I asked and it was clean" from "I actually reaped nothing".
  // `dryRun` now states the mode unconditionally and `reaped` only claims a reap that ran.
  if (asJson) {
    const dry = reap && !confirm;
    console.log(JSON.stringify({
      ...result, dryRun: dry, reaped: !dry, killed: [], planned: [], skipped: [], verified: true,
    }, null, 2));
  } else {
    console.log("ORPHANS: none - PASS");
    staleNote();
    scopeNote();
  }
  process.exit(0);
}

// --- reap path -------------------------------------------------------------
// A leaked fixture is a zombie by definition: its parent is gone, so nothing will
// ever clean it up. Killing it is strictly safer than leaving it, but the gate
// stays: --reap alone is a dry run, --reap --yes acts.
if (!asJson) {
  console.log(`ORPHANS: ${orphans.length} leaked fixture(s) (self-exit deadman missing?)`);
  staleNote();
  scopeNote();
}

if (!reap) process.exit(1);

if (!confirm) {
  if (asJson) {
    console.log(JSON.stringify({ ...result, reaped: false, dryRun: true, planned: orphans.filter((o) => o.reapable).map((o) => o.pid) }, null, 2));
  } else {
    // Third instance of the "report promises an action that will not happen" family
    // (cycles 20, 28): with only an IN-USE orphan present, this line said "re-run with
    // --reap --yes to kill the above" and that run killed 0 (verified 2026-11-22).
    const reapable = orphans.filter((o) => o.reapable).length;
    const inUse = orphans.length - reapable;
    if (reapable && inUse) {
      console.log(`DRY RUN: re-run with --reap --yes to kill the ${reapable} reapable one(s);` +
        ` the ${inUse} in-use orphan(s) are never reaped.`);
    } else if (reapable) {
      console.log(`DRY RUN: re-run with --reap --yes to kill the ${reapable} above.`);
    } else {
      console.log(`DRY RUN: nothing here is reapable (${inUse} orphan(s) host live children and are never reaped)` +
        ` - kill by hand only if you know the service is dead.`);
    }
  }
  process.exit(1);
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Fresh enumeration, used both for the TOCTOU re-confirmation before each kill and
// for the post-kill re-verify.
const snapshot = () => enumerate().map((p) => ({ ...p, name: nameFromCmd(p.cmd) }));
const skipped = [];
const planned = [];
for (const o of orphans) {
  if (!o.reapable) {
    skipped.push(o.pid);
    if (!asJson) console.log(`  SKIP pid=${o.pid}: hosts live children ${o.liveChildren.join(",")} (in use - not a zombie)`);
    continue;
  }
  planned.push(o);
}

// TOCTOU: confirm identity (pid AND command line) against a FRESH table before acting, so a
// PID recycled by Windows since the first enumeration is never killed by mistake. Batched:
// one snapshot for the whole set (cycle 10) keeps the window milliseconds wide.
//
// The kill-and-escalate mechanics live in pidcheck-core (cycle 46) so they can be tested
// without a real process - on Windows the first kill always succeeds, which left the
// escalation branch unexercised anywhere.
if (planned.length) {
  confirmBatches++;
}
const zombieScan = (table) => coreZombieScan(table, { harnessDir: HARNESS_DIR, dirAliases: HARNESS_ALIASES, canonical: CANONICAL, selfChain });

const outcome = reapAndVerify({
  targets: planned,
  snapshot,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: sleepMs,
  verify: (table) => zombieScan(table),
});
const killed = outcome.killed;
confirmBatches += 0;
confirmedCount += outcome.killed.length + outcome.failed.length;
for (const d of outcome.dropped) {
  if (!asJson) console.log(`  SKIP pid=${d.pid}: ${d.reason} - refusing to kill`);
}
for (const k of killed) if (!asJson) console.log(`  killed pid=${k}`);
for (const f of outcome.failed) if (!asJson) console.log(`  FAILED to kill pid=${f.pid}: ${f.error}`);

// Re-verify and escalate live in pidcheck-core (reapAndVerify, cycle 46) and MUST apply the
// same in-use guard as the kill: an orphan skipped because it hosts a live service still looks
// like a survivor, and escalating into it would break that service. Only childless survivors
// are re-killed. A re-enumeration that fails outright is an error, not a clean verdict.
let survivors = outcome.survivors;

const clean = survivors.length === 0;
if (asJson) {
  // Machine-readable reap verdict: what was planned, killed, skipped (in use) and
  // whether the post-kill re-verify saw a clean table. Exit code still carries it. The
  // schema is uniform across every mode (cycle 52): `dryRun` is always present, so a
  // consumer never has to infer the mode from which keys happen to exist.
  console.log(JSON.stringify({
    ...result, dryRun: false, reaped: clean, killed, skipped,
    survivors: survivors.map((s) => s.pid), verified: clean,
  }, null, 2));
} else if (clean) {
  // "table now clean" was untrue when in-use orphans were skipped - a fixture was still
  // running. Say what is left and why, then the same honest NOTE as before.
  console.log(clean && skipped.length
    ? `REAPED: ${killed.length} fixture(s) killed; nothing reapable remains` +
      ` (${skipped.length} in-use orphan(s) left running) - PASS`
    : `REAPED: ${killed.length} fixture(s) killed; table now clean - PASS`);
  if (skipped.length) console.log(`NOTE: ${skipped.length} orphan(s) left running because they host live children - kill them by hand only if you know the service is dead.`);
  staleNote();
  scopeNote();
} else {
  console.log(`REAP INCOMPLETE: survivors ${survivors.map((s) => s.pid).join(",")}`);
}
process.exit(clean ? 0 : 1);
