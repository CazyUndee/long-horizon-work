// pidcheck-core.mjs - the pure decision logic behind pidcheck.mjs, extracted so it
// can be tested without spawning real processes.
//
// WHY: every destructive decision pidcheck makes (is this a harness fixture? is this
// orphan disposable?) lived inline in a CLI that could only be exercised by planting
// real leaks. The classifier is the safety-critical part - a wrong `true` kills a live
// service (2026-11-21: the actor0 MCP daemon and the DeepSeek supervisor were both
// orphaned AND in use), a wrong `false` reproduces the 21:22 leak. Pure functions let
// the whole matrix be pinned in milliseconds.
//
// CONTRACT: no process access, no clock, no fs. Input is a plain table of
// { pid, ppid, cmd, name } - which is exactly what the platform enumerators return.

// Tier 2 marker set: harness vocabulary that ordinary user code does not contain.
// Used only for inline (`node -e "<source>"`) fixtures, which carry no path at all.
// Harness vocabulary that ordinary user code does not contain. `goal-tests` was in this
// list and made ANY inline script that merely mentioned the directory look like ours - a
// user's `node -e "..."` pointing at a path here would be classified a fixture and, if
// orphaned, killed (cycle 30). Dropped: real harness inline fixtures always reference
// fake.js, daemon.log, DAEMON_HOLDER or holder-battery.
export const INLINE_MARKER = /(daemon\.log|DAEMON_HOLDER|holder-battery|fake\.js)/i;

const norm = (s) => String(s ?? "").replace(/\\/g, "/").toLowerCase();

// A fixture is: named fake.js (plantable anywhere), OR executing code that lives in
// the harness directory (covers newly named fixture scripts with no edit here), OR an
// inline `-e` process carrying a harness marker (holder-battery's spawn shape).
// Command-line tokens with surrounding quotes stripped. Both the fixture rules and the
// audit lens need them, because a process's identity is not its last argument (cycle 30:
// `node server.js --config x.json` used to be "named" x.json, which made the audit lens
// skip it entirely and made a `fake.js --flag` invocation lose its basename match).
export function cmdTokens(cmd) {
  // Quote-aware: Windows command lines quote the image when its path has a space
  // ("C:/Program Files/nodejs/node.exe" "C:/x/suite.mjs"), and a naive whitespace split
  // shreds such a path into pieces, misaligning the script position and the basename
  // match (found by the battery, cycle 31). Quotes are consumed, never kept.
  const s = String(cmd ?? "");
  const out = [];
  let cur = "";
  let quote = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

// Splits BOTH separators: the character class previously lost its backslash when it was
// written through escaping tooling, so a Windows path kept its directory part and never
// matched a basename rule (latent until a fixture was launched with a backslash path).
const basename = (t) => String(t ?? "").split(/[\\/]/).pop() ?? "";
const isScriptExt = (t) => /\.(m?js|cjs)$/i.test(t);

// Node options that CONSUME the next token. Without this list, `node --require <harness>/x.js
// app.js` looked like "runs a harness script" and an orphaned user process would have been
// killed (cycle 31). Tier 2 therefore only considers the SCRIPT POSITION: the first token
// after the image that is neither a flag nor a flag's value.
const VALUE_FLAGS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader",
  "--env-file", "--conditions", "-C", "--title", "--inspect-port",
  "--max-old-space-size", "--stack-size", "--unhandled-rejections",
]);
const INLINE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

// An 8.3 short name keeps its extension INSIDE the segment ("ROONE~1.DES", "PC-ALI~1"), so the
// pattern must allow anything after ~<digit> up to the separator - an earlier version only
// allowed [0-9a-z]+ and therefore matched none of the names it existed to detect, silently
// disabling the whole alias path. Exported because the battery must test the REAL pattern, not a
// copy of it: a copied regex drifts and then the test guards nothing.
export const SHORT_NAME_RE = /(^|[/\\])[^/\\\s"]*~[0-9][^/\\\s"]*([/\\]|$)/i;
export function looksLikeShortName(s) {
  return SHORT_NAME_RE.test(String(s ?? ""));
}
// The inline CODE token itself (the flag's value), not the whole command line: markers in
// a data argument must not make a user's inline process ours (cycle 33).
export function inlineCode(cmd) {
  const toks = cmdTokens(cmd);
  for (let i = 1; i < toks.length; i++) {
    if (INLINE_EVAL_FLAGS.has(toks[i])) return toks[i + 1] ?? "";
  }
  return null;
}
export function scriptToken(cmd) {
  const toks = cmdTokens(cmd);
  // Inline evaluation has NO script position: everything after the code is data. Without
  // this, the code string itself was treated as the script, so `node -e "fake.js"` matched
  // tier 1 and an unrelated inline process became reapable (cycle 33). Inline harness
  // fixtures are recognised by their markers in tier 3 instead.
  if (toks.slice(1).some((t) => INLINE_EVAL_FLAGS.has(t))) return null;
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    if (t.startsWith("-")) {
      if (VALUE_FLAGS.has(t)) i++;   // skip this flag's value
      continue;
    }
    return t;
  }
  return null;
}

export function isFixture(name, cmd, harnessDir, dirAliases = [], canonical = null) {
  const raw = String(cmd ?? "");
  // Path ALIASES (cycle 40): the same directory can appear as a long path, an 8.3 short
  // name ("ROONE~1.DES"), or through a junction/symlink. Comparing one spelling made a
  // fixture invisible whenever the tool and the fixture disagreed on spelling. Callers pass
  // every accepted prefix; the core stays pure (no fs) and does the comparison.
  const dirs = [norm(harnessDir), ...dirAliases.map(norm)]
    .map((d) => d.replace(/\/$/, ""))
    .filter((d) => d.length > 3);
  const scriptTok = scriptToken(raw);
  // Tier 1: the fixture's own basename, wherever it was launched from - but only in the
  // SCRIPT POSITION (cycle 32). Scanning every token meant `node app.js --input fake.js`
  // counted as a fixture, so an orphaned user process taking a file of that name as DATA
  // would have been killed. holder-battery spawns its fake as the script, so detection is
  // unaffected; `name` stays in the signature for callers but decides nothing.
  if (basename(scriptTok) === "fake.js") return true;
  // Tier 2: EXECUTES a script in this directory (extension included), not merely mentions
  // the directory in an argument or a flag value.
  // Compare in every spelling we know: the raw token, and its canonical form when the
  // caller supplies a resolver. This matters because a path can be HYBRID - the temp dir
  // on this host is itself an 8.3 alias ("ROONE~1.DES") while the leaf is long, so neither
  // the raw nor the canonical directory spelling matches a naive prefix test.
  // Compare the raw spelling first, and only reach for the canonical form when an 8.3 short
  // name is actually in play on either side. Canonicalising unconditionally costs a realpath
  // per process on every sweep (~2x the table size per run) to solve a case that only exists
  // when a path was spelled short - and on a normal machine that is never, so it was pure cost.
  const rawScript = scriptTok ?? "";
  const matches = (sc) => sc && isScriptExt(sc) && dirs.some((d) => sc.startsWith(d + "/"));
  if (matches(norm(rawScript))) return true;
  // 8.3 names keep their extension inside the segment, so the detector must allow anything
  // after ~<digit> up to the separator - see looksLikeShortName.
  if (canonical && rawScript && (looksLikeShortName(rawScript) || dirs.some(looksLikeShortName))) {
    try {
      if (matches(norm(canonical(rawScript)))) return true;
    } catch {}
  }
  // Tier 3: inline CODE carrying harness vocabulary (the code token only - see inlineCode).
  const code = inlineCode(raw);
  return code != null && INLINE_MARKER.test(code);
}

// pid -> [child pids]
export function childMap(procs) {
  const kids = new Map();
  for (const p of procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p.pid);
  }
  return kids;
}

// All live descendants (breadth-agnostic walk, cycle-safe).
export function descendants(kids, pid) {
  const out = [];
  const stack = [...(kids.get(pid) ?? [])];
  while (stack.length) {
    const cur = stack.pop();
    if (out.includes(cur)) continue;
    out.push(cur);
    stack.push(...(kids.get(cur) ?? []));
  }
  return out;
}

// Walk up from a pid through the table - used to exclude the sweep's own spawn chain
// from its verdicts (the sweep's command line always matches its own fixture rules).
export function ancestorChain(procs, fromPid, hops = 64) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const chain = new Set();
  for (let cur = fromPid, n = 0; cur && n < hops; n++) {
    chain.add(cur);
    cur = byPid.get(cur)?.ppid ?? 0;
  }
  return chain;
}

const isOrphan = (p, live) => p.ppid === 0 || !live.has(p.ppid);

// Classify a table: fixtures, plus orphans with a reapability verdict.
// ORPHANED != DISPOSABLE: an orphan hosting live children may be a supervisor of a
// running service, so only a childless orphan is reapable.
export function classify(procs, { harnessDir, dirAliases = [], canonical = null, selfChain = new Set() } = {}) {
  const live = new Set(procs.map((p) => p.pid));
  const kids = childMap(procs);
  const fixtures = procs.filter((p) => !selfChain.has(p.pid) && isFixture(p.name, p.cmd, harnessDir, dirAliases, canonical));
  const orphans = fixtures.filter((p) => isOrphan(p, live)).map((p) => {
    const liveChildren = descendants(kids, p.pid);
    return { pid: p.pid, ppid: p.ppid, cmd: p.cmd, liveChildren, reapable: liveChildren.length === 0 };
  });
  return { fixtures, orphans };
}

// The post-kill re-verify. MUST use the same rules as classify(), otherwise a skipped
// in-use orphan looks like a survivor and the escalation kills the service it saved.
export function zombieScan(table, { harnessDir, dirAliases = [], canonical = null, selfChain = new Set() } = {}) {
  const live = new Set(table.map((p) => p.pid));
  const withKids = new Set(table.map((p) => p.ppid));
  return table.filter((p) =>
    !selfChain.has(p.pid) &&
    isFixture(p.name, p.cmd, harnessDir, dirAliases, canonical) &&
    isOrphan(p, live) &&
    !withKids.has(p.pid));
}

// Every orphaned node/js process, fixture or not - the advisory lens (--audit).
export function auditOrphans(procs, { harnessDir = "", dirAliases = [], canonical = null } = {}) {
  const live = new Set(procs.map((p) => p.pid));
  const kids = childMap(procs);
  // Identity from the whole command line: a node process with trailing arguments has a
  // "name" equal to its last argument, which made it invisible to this lens.
  const isNodeish = (p) => {
    const toks = cmdTokens(p.cmd);
    if (toks.length && /^node(\.exe)?$/i.test(norm(basename(toks[0])))) return true;
    return toks.some((t) => isScriptExt(t)) || /\.(js|mjs|cjs)$/i.test(p.name ?? "");
  };
  // `inScope` answers the question the operator actually has: would `--reap` act on
  // this? Audit used to label a relative-path process a plain "zombie" while the reap
  // path - correctly - refused it as a non-fixture, so the two modes disagreed with no
  // explanation (cycle 19).
  return procs
    .filter((p) => isNodeish(p) && isOrphan(p, live))
    .map((p) => ({
      pid: p.pid, ppid: p.ppid, liveChildren: kids.get(p.pid) ?? [], cmd: p.cmd,
      inScope: isFixture(p.name, p.cmd, harnessDir, dirAliases, canonical),
    }));
}

// --- platform parsers ------------------------------------------------------
// A hygiene tool's worst failure is SILENT: if a parser drops rows, the sweep sees
// an empty table and prints PASS - a false green, worse than a crash. These parsers
// are therefore pure and pinned by pidcheck-battery.mjs against the awkward shapes:
// CRLF, command lines containing '=' or newline-ish padding, missing CommandLine,
// a truncated trailing block, and ps lines without args.

// `wmic process get ... /format:list` (and the PowerShell CIM fallback, which emits
// the same key=value shape). Blocks are blank-line separated; fields are `Key=Value`
// and a command line may itself contain '=', so split at the FIRST '='.
export function parseWmicList(raw) {
  const out = [];
  for (const block of String(raw ?? "").split(/\r?\n\s*\r?\n/)) {
    const rec = {};
    for (const line of block.split(/\r?\n/)) {
      const i = line.indexOf("=");
      if (i < 1) continue;
      rec[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    const pid = Number(rec.ProcessId);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const cmd = rec.CommandLine || "";
    out.push({
      pid, ppid: Number(rec.ParentProcessId || 0) || 0, cmd, name: nameFromCmd(cmd),
      startedAt: parseCimDateTime(rec.CreationDate),
    });
  }
  return out;
}

// `ps -eo pid=,ppid=,args=`
export function parsePs(raw) {
  const out = [];
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    // Optional AGE column first (from `ps -eo pid=,ppid=,etimes=,args=`): seconds alive.
    const m = line.match(/^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*(.*)$/);
    if (!m) continue;
    const cmd = m[4] ?? "";
    const etimes = m[3] ? Number(m[3]) : null;
    out.push({
      pid: Number(m[1]), ppid: Number(m[2]), cmd, name: nameFromCmd(cmd),
      startedAt: Number.isFinite(etimes) && etimes >= 0 ? Date.now() - etimes * 1000 : null,
    });
  }
  return out;
}

// Final path segment of a command line, quotes stripped - what the fixture rules
// compare against ("fake.js" must match regardless of how it was launched).
export function nameFromCmd(cmd) {
  const m = String(cmd ?? "").trim().match(/([^\\/\s"]+)$/);
  return m ? m[1] : "";
}

// --- TOCTOU guard for the kill path ---------------------------------------
// The enumeration -> kill gap is real: a plan is built from a table that is already
// stale by the time the first process.kill runs, and Windows recycles PIDs eagerly.
// Killing a recycled PID would mean killing an unrelated process - the worst possible
// outcome for a hygiene tool. So every target is re-confirmed against a FRESH table
// immediately before the kill, matching pid AND command line (identity, not just id).
export function confirmTargets(orphans, freshTable) {
  const now = new Map(freshTable.map((p) => [p.pid, p]));
  const confirmed = [];
  const dropped = [];
  for (const o of orphans) {
    const live = now.get(o.pid);
    if (!live) { dropped.push({ pid: o.pid, reason: "gone" }); continue; }
    if (String(live.cmd) !== String(o.cmd)) { dropped.push({ pid: o.pid, reason: "pid recycled (identity changed)" }); continue; }
    confirmed.push(o);
  }
  return { confirmed, dropped };
}

// --- self-visibility sanity -----------------------------------------------
// THE FLOOR UNDER EVERY OTHER GUARD. An enumeration that silently returns nothing -
// a broken parser, an unexpected ps dialect, a truncated pipe - produced an empty
// table, which reads as "no fixtures" and prints PASS with exit 0. Worse, a PARTIAL
// table (some rows lost) still yields a confident verdict, just about the wrong world.
//
// The sweep must always see itself: this process is running, so it is in the table on
// every platform. If it is absent, the table is not trustworthy and the tool must
// refuse to answer rather than answer "clean".
export function sanityCheck(table, selfPid) {
  const rows = Array.isArray(table) ? table.length : 0;
  if (rows === 0) return { ok: false, reason: "enumerated 0 processes" };
  if (!Array.isArray(table) || !table.some((p) => p && p.pid === selfPid)) {
    return { ok: false, reason: `own pid ${selfPid} missing from the table (partial enumeration)` };
  }
  return { ok: true, reason: "ok" };
}

// --- boolean vocabulary ----------------------------------------------------
// Shared by both env vars. Pure so the whole vocabulary can be pinned in the battery
// instead of by spawning a full sweep per spelling (the suite was paying ~1.1s per
// value just to prove a string comparison).
// Returns true / false, or null when the value is not a boolean (caller decides).
export const TRUE_WORDS = ["1", "true", "yes", "on"];
export const FALSE_WORDS = ["0", "false", "no", "off"];
export function parseBool(raw) {
  if (raw == null) return false;            // unset: off
  const v = String(raw).trim().toLowerCase();
  if (v === "") return false;               // empty: off
  if (TRUE_WORDS.includes(v)) return true;
  if (FALSE_WORDS.includes(v)) return false;
  return null;                              // unrecognised: caller must refuse
}

// --- enumeration timeout ---------------------------------------------------
// External enumerators (wmic, powershell, ps) had NO timeout: a hung one blocks the
// sweep forever - worse than an error, and this tool runs inside suites and loops where
// a hang is indistinguishable from a slow test. The budget is validated like every other
// input so a typo cannot silently disable the guard.
// 60s, not 30: the CIM fallback measured 3.3s idle but blew past 30s on a loaded machine
// (observed as 'enumeration timed out after 30000ms' during a suite run). A deadline that
// fires on a healthy-but-busy host is a FALSE VERDICT - the class this tool exists to
// avoid - while its actual job is bounding an infinite hang.
export const DEFAULT_TIMEOUT_MS = 60000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 600000;

// One bounded-integer parser serves every numeric knob (enumeration deadline, staleness
// budget). It exists because reusing a knob-specific parser for a new knob silently
// applied the WRONG range: the staleness default 900000 fell outside the timeout range
// and pidcheck refused to start (cycle 24).
export function parseBoundedInt(raw, { def, min, max }) {
  if (raw == null || String(raw).trim() === "") return { ok: true, ms: def };
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n)) return { ok: false, reason: "not an integer" };
  if (n < min || n > max) return { ok: false, reason: `out of range ${min}..${max}` };
  return { ok: true, ms: n };
}

export function parseTimeoutMs(raw) {
  return parseBoundedInt(raw, { def: DEFAULT_TIMEOUT_MS, min: MIN_TIMEOUT_MS, max: MAX_TIMEOUT_MS });
}

// --- fixture staleness ------------------------------------------------------
// The last blind spot: a fixture leak does NOT have to be an orphan. If a holder hangs,
// its fake.js stays alive with a LIVE parent forever, and both report modes said PASS /
// "0 orphans" (verified 2026-11-22 with a 2-minute-old fake.js under a live parent).
//
// Detection is AGE-based: a fixture whose age exceeds the staleness budget cannot be a
// healthy part of a run (harness fixtures have 4s-25s deadmen). Read-only by design - a
// long-lived fixture with a live parent might be a deliberate long run, so it is
// reported, never reaped.
export const DEFAULT_STALE_MS = 900000;      // 15 min
export const MIN_STALE_MS = 1000;
export const MAX_STALE_MS = 86400000;        // 24h

// Windows CIM_DATETIME: YYYYMMDDHHMMSS[.ffffff][+|-]UUU where UUU is MINUTES offset.
// Returned by both wmic and Get-CimInstance, so one parser serves both enumerators.
export function parseCimDateTime(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,6}))?([+-]\d{3})?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, frac, off] = m;
  const ms = frac ? Number((frac + "000").slice(0, 3)) : 0;
  const parts = [Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec), ms];
  // Offset semantics (cycle 43). CIM_DATETIME allows the offset to be omitted, and WMI
  // omits it when the value is in the machine's LOCAL time. Treating a naive value as UTC
  // is wrong by the UTC offset, and the failure is loud: a start time hours in the future
  // makes the age negative, so every fixture reads "alive -2.0h". Naive is therefore
  // interpreted as LOCAL, which is what WMI means; the CIM path in pidcheck.mjs emits an
  // explicit +000 so its UTC value stays unambiguous.
  if (!off) return new Date(...parts).getTime();
  const utc = Date.UTC(...parts);
  const offMin = Number(off.slice(1)) * (off[0] === "-" ? -1 : 1);
  return utc - offMin * 60000;
}

// Fixtures alive longer than the budget. `now` is injectable so this is testable without
// waiting 15 minutes.
export function staleFixtures(procs, { harnessDir, dirAliases = [], canonical = null, staleMs = DEFAULT_STALE_MS, now = Date.now(), selfChain = new Set() } = {}) {
  const live = new Set(procs.map((p) => p.pid));
  const out = [];
  for (const p of procs) {
    if (selfChain.has(p.pid)) continue;
    if (!isFixture(p.name, p.cmd, harnessDir, dirAliases, canonical)) continue;
    const started = Number(p.startedAt);
    if (!Number.isFinite(started) || started <= 0) continue;   // age unknown: say nothing
    const ageMs = now - started;
    if (ageMs > staleMs) {
      out.push({
        pid: p.pid, ppid: p.ppid, ageMs, cmd: p.cmd,
        parentAlive: live.has(p.ppid),
        orphan: p.ppid === 0 || !live.has(p.ppid),
      });
    }
  }
  return out;
}

// --- kill plan + escalation (the destructive path, testable) ----------------
// The last untested branch of the tool: after the first kill the table is re-enumerated and
// a childless survivor is escalated to SIGKILL. On Windows TerminateProcess always works, so
// that branch has never executed here - and it is exactly the branch that decides whether a
// stubborn fixture dies or the run reports failure. Everything below is injected (snapshot,
// kill, sleep, verify) so the whole escalation matrix can be pinned without a real process.
//
// Returns { killed, failed, dropped, survivors, escalated, clean }.
export function reapAndVerify({ targets, snapshot, kill, sleep, verify }) {
  const killed = [];
  const failed = [];
  let dropped = [];
  let escalated = 0;

  if (targets.length) {
    const plan = confirmTargets(targets, snapshot());
    dropped = plan.dropped;
    for (const o of plan.confirmed) {
      try {
        kill(o.pid);
        killed.push(o.pid);
      } catch (e) {
        failed.push({ pid: o.pid, error: e.code ?? String(e.message ?? e) });
      }
    }
  }

  // Settle, then look again. Only childless survivors are escalated (see zombieScan): a
  // fixture hosting live children is in use, and escalation must never touch it.
  sleep(750);
  let survivors = verify(snapshot());
  if (survivors.length) {
    escalated = survivors.length;
    for (const s of survivors) {
      try { kill(s.pid, "SIGKILL"); } catch {}
    }
    sleep(600);
    survivors = verify(snapshot());
  }

  return { killed, failed, dropped, survivors, escalated, clean: survivors.length === 0 };
}

// --- candidate resolution ---------------------------------------------------
// A tool invoked by bare name depends on PATH (cycle 47: cron, service accounts and
// containers have minimal PATHs, and the sweep reported "cannot enumerate" on a machine
// where the tools existed). Candidates are therefore tried in order - bare name first so
// the normal path stays fast, then absolute fallbacks - and only if EVERY candidate fails
// does the caller see an error, carrying each reason so the message says what was tried.
export function firstWorking(candidates, run) {
  const errors = [];
  for (const candidate of candidates) {
    try {
      return { ok: true, value: run(candidate), candidate };
    } catch (e) {
      // execFileSync failures carry a multi-line message ("Command failed: …" plus the
      // child's whole stderr), which would make the CLI's error unreadable. Reduce each
      // failure to one line: an errno code if there is one, else the first stderr line,
      // else the first message line.
      const NL = String.fromCharCode(10);
      const firstLine = (s) => String(s ?? "").trim().split(NL)[0];
      const reason = e && e.code ? String(e.code) : (firstLine(e?.stderr) || firstLine(e?.message ?? e));
      errors.push(`${candidate}: ${reason}`);
    }
  }
  return { ok: false, errors };
}
