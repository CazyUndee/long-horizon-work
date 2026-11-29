// pidcheck-battery.mjs - pure-logic battery for pidcheck-core.mjs.
//
// WHY: pidcheck's decisions are destructive (it kills processes), and until now the
// only way to test them was to plant real leaks and inspect the real process table -
// slow, platform-bound, and impossible to run for the shapes that matter most (a
// supervisor hosting a live service, a relative-path spawn, a self-match). The
// classifier is therefore pinned here against synthetic tables: no processes, no
// clock, milliseconds per run. Every case below is a bug that already happened or a
// guard that a real incident proved necessary.
//
// Prints "N/N PASS"; exit 1 on the first failure.

import {
  isFixture, childMap, descendants, ancestorChain, classify, zombieScan, auditOrphans,
  parseWmicList, parsePs, nameFromCmd, confirmTargets, sanityCheck, parseBool,
  parseTimeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS,
  parseCimDateTime, staleFixtures, parseBoundedInt, DEFAULT_STALE_MS, MIN_STALE_MS, MAX_STALE_MS,
  cmdTokens, scriptToken, inlineCode, INLINE_MARKER, TRUE_WORDS, FALSE_WORDS, looksLikeShortName,
  reapAndVerify, firstWorking,
} from "./pidcheck-core.mjs";

const DIR = "C:/Users/roone.DESKTOP-QK3UG2M/.pi/agent/extensions/goal-tests";
const P = (pid, ppid, cmd, name) => ({ pid, ppid, cmd, name });

let run = 0, bad = 0;
const check = (label, cond) => {
  run++;
  if (!cond) { bad++; console.error("FAIL: " + label); }
};

// --- 1. isFixture matrix ----------------------------------------------------
check("basename fake.js is a fixture wherever it lives",
  isFixture("fake.js", "node /tmp/x/fake.js", DIR));
check("absolute harness path (win separators) is a fixture",
  isFixture("node.exe", "node C:\\Users\\roone.DESKTOP-QK3UG2M\\.pi\\agent\\extensions\\goal-tests\\leak-probe.js", DIR));
check("absolute harness path (posix separators) is a fixture",
  isFixture("node", "node " + DIR + "/leak-probe.js", DIR));
check("RELATIVE path is NOT a fixture (cwd of another process is unknowable)",
  !isFixture("node.exe", "node leak-probe-xyz.js", DIR));
check("inline -e with harness marker is a fixture (holder-battery shape)",
  isFixture("node.exe", `node -e "const m='fake.js';setTimeout(()=>{},1)"`, DIR));
check("inline -e with daemon.log marker is a fixture",
  isFixture("node.exe", `node -e "write(meta.daemon.log)"`, DIR));
check("inline -e WITHOUT a marker is NOT a fixture (unrelated user script)",
  !isFixture("node.exe", `node -e "setTimeout(()=>{},1)"`, DIR));
// Tier 3 looks at the CODE token only (cycle 33): markers in a DATA argument must not make
// an unrelated inline process ours, and inline evaluation has no script position at all.
check("inline code + fake.js as a DATA argument is NOT a fixture",
  !isFixture("node.exe", 'node -e "console.log(1)" fake.js', DIR));
check("inline code + the harness dir as DATA is NOT a fixture",
  !isFixture("node.exe", 'node -e "console.log(1)" ' + DIR + "/x", DIR));
const SQ = String.fromCharCode(39);
check("inline code referencing fake.js IS a fixture",
  isFixture("node.exe", "node -e " + SQ + "const f=" + SQ + "C:/tmp/fake.js" + SQ + ";setTimeout(()=>{},1)" + SQ, DIR));
check("inline -p with a marker is a fixture",
  isFixture("node.exe", 'node -p "daemon.log"', DIR));
check("file-based node server is not a fixture",
  !isFixture("node.exe", "node d:/projects/deepseek/server.js", DIR));
check("empty cmd does not throw and is not a fixture", !isFixture("node.exe", "", DIR));

// Over-reach guard (cycle 30): a process must EXECUTE harness code, not merely mention
// the directory. The old substring test made any script taking a config path from here a
// "fixture", so an orphaned one would have been killed by --reap.
check("user script with a config path here is NOT a fixture",
  !isFixture("node.exe", "node C:/Users/me/app/server.js --config " + DIR + "/data.json", DIR));
check("a path here that is not a script is NOT a fixture",
  !isFixture("node.exe", "node " + DIR + "/data.json", DIR));
check("bare directory mention is NOT a fixture",
  !isFixture("node.exe", "node C:/Users/me/x.js " + DIR, DIR));
check("inline -e that only mentions goal-tests is NOT a fixture",
  !isFixture("node.exe", "node -e " + String.fromCharCode(39) + "require(\"" + DIR + "/helper.js\")" + String.fromCharCode(39), DIR));
check("a harness script with trailing args IS a fixture",
  isFixture("node.exe", "node " + DIR + "/pidcheck.mjs --reap", DIR));
check("a QUOTED harness script is a fixture",
  isFixture("node.exe", '"C:/Program Files/nodejs/node.exe" "' + DIR + '/suite.mjs"', DIR));

// Identity from the whole command line, not the last argument (cycle 30): a node process
// with trailing args used to be "named" after its final flag, which hid it from the audit
// lens and lost the fake.js basename match.
check("fake.js with trailing args is still a fixture",
  isFixture("node.exe", "node fake.js --flag=1", DIR));
// Tier 1 is script-position only (cycle 32): a process that merely TAKES a file named
// fake.js as an argument is not ours. holder-battery spawns its fake as the script, so
// detection is unaffected.
check("fake.js as a DATA argument is NOT a fixture",
  !isFixture("node.exe", "node C:/me/app.js --input fake.js", DIR));
check("fake.js as a --config value is NOT a fixture",
  !isFixture("node.exe", "node C:/me/app.js --config fake.js", DIR));
check("fake.js as the script, absolute path outside the harness, IS a fixture",
  isFixture("node.exe", "node C:/tmp/holder-battery-x/fake.js", DIR));
check("audit lens sees a node process whose last arg is not a script",
  auditOrphans([{ pid: 95, ppid: 0, cmd: "node C:/me/server.js --config C:/me/x.json", name: "x.json" }])
    .some((o) => o.pid === 95));
// --- 13. tokenizer + script position (cycle 31) ----------------------------
// A quoted image path with a SPACE must stay one token; otherwise every tier misaligns.
const Q13 = String.fromCharCode(34);
const BS13 = String.fromCharCode(92);
check("tokenizer keeps a quoted spaced path whole",
  JSON.stringify(cmdTokens(Q13 + "C:/Program Files/nodejs/node.exe" + Q13 + " x.js")) ===
  JSON.stringify(["C:/Program Files/nodejs/node.exe", "x.js"]));
check("tokenizer splits an unquoted line", cmdTokens("node a.js --flag=1").length === 3);
check("tokenizer handles a trailing quote", cmdTokens("node " + Q13 + "a b.js" + Q13).length === 2);

check("script position is the first non-flag token", scriptToken("node " + DIR + "/suite.mjs --reap") === DIR + "/suite.mjs");
check("script position skips --require and its value",
  scriptToken("node --require " + DIR + "/h.js C:/me/app.js") === "C:/me/app.js");
check("script position skips -r and its value", scriptToken("node -r " + DIR + "/h.js C:/me/app.js") === "C:/me/app.js");
check("script position skips a plain flag", scriptToken("node --enable-source-maps C:/me/app.js") === "C:/me/app.js");

// Over-reach via flag VALUES: a harness script used as --require/-r/--loader target is not
// the executed script, so an orphaned user process must not be reaped for it.
check("--require target is NOT a fixture", !isFixture("node.exe", "node --require " + DIR + "/h.js C:/me/app.js", DIR));
check("-r target is NOT a fixture", !isFixture("node.exe", "node -r " + DIR + "/h.js C:/me/app.js", DIR));
check("--loader target is NOT a fixture", !isFixture("node.exe", "node --loader " + DIR + "/l.mjs C:/me/app.js", DIR));
check("a backslash harness script IS a fixture",
  isFixture("node.exe", "node " + DIR.split("/").join(BS13) + BS13 + "suite.mjs", DIR));
check("a quoted spaced image with a harness script IS a fixture",
  isFixture("node.exe", Q13 + "C:/Program Files/nodejs/node.exe" + Q13 + " " + Q13 + DIR + "/suite.mjs" + Q13, DIR));

check("audit lens still ignores a non-node process",
  !auditOrphans([{ pid: 96, ppid: 0, cmd: "notepad.exe C:/me/notes.txt", name: "notes.txt" }])
    .some((o) => o.pid === 96));

// --- 2. descendants --------------------------------------------------------
const tree = [P(1, 0, "n"), P(2, 1, "n"), P(3, 2, "n"), P(4, 1, "n")];
check("descendants are transitive", JSON.stringify(descendants(childMap(tree), 1).sort()) === JSON.stringify([2, 3, 4]));
check("descendants of a leaf is empty", descendants(childMap(tree), 3).length === 0);
const cyc = [P(1, 2, "n"), P(2, 1, "n")];
check("descendant walk is cycle-safe", descendants(childMap(cyc), 1).length === 2);

// --- 3. ancestorChain -----------------------------------------------------
check("ancestor chain includes self and walks to root",
  [...ancestorChain(tree, 3)].sort().join(",") === "1,2,3");
check("ancestor chain of unknown pid is just itself",
  [...ancestorChain(tree, 99)].join(",") === "99");

// --- 4. classify: orphan vs in-use --------------------------------------
const table = [
  P(10, 0, "node " + DIR + "/zombie.js", "node.exe"),           // parent gone, no kids
  P(20, 0, "node " + DIR + "/super.js", "node.exe"),            // parent gone, live kid
  P(21, 20, "node " + DIR + "/kid.js", "node.exe"),              // alive child of 20
  P(30, 40, "node " + DIR + "/held.js", "node.exe"),              // parent ALIVE
  P(40, 0, "node unrelated-server.js", "node.exe"),
  P(50, 0, "node " + DIR + "/suite.mjs", "node.exe"),               // our own chain
];
const selfChain = new Set([50]);
const cls = classify(table, { harnessDir: DIR, selfChain });
const byP = Object.fromEntries(cls.orphans.map((o) => [o.pid, o]));
check("childless orphan is reapable", byP[10]?.reapable === true);
check("orphan hosting a live child is NOT reapable (2026-11-21 in-use finding)",
  byP[20] && byP[20].reapable === false && byP[20].liveChildren.join(",") === "21");
check("fixture with a live parent is not an orphan", !byP[30]);
check("self chain is never treated as a fixture", !cls.fixtures.some((f) => f.pid === 50));
check("non-fixture orphans do not appear in classify()", !cls.fixtures.some((f) => f.pid === 40));

// --- 5. zombieScan parity with classify --------------------------------
// The re-verify must NOT report a skipped in-use orphan as a survivor, or the
// escalation step kills the service the guard just saved.
const zs = zombieScan(table, { harnessDir: DIR, selfChain });
check("zombieScan keeps the childless orphan", zs.some((p) => p.pid === 10));
check("zombieScan DROPS the in-use orphan (guard parity)", !zs.some((p) => p.pid === 20));
check("zombieScan drops the self chain", !zs.some((p) => p.pid === 50));
check("zombieScan drops fixtures with live parents", !zs.some((p) => p.pid === 30));

// --- 6. auditOrphans ---------------------------------------------------
const aud = auditOrphans(table);
check("audit sees node-ish orphans regardless of fixture status",
  aud.some((p) => p.pid === 20) && aud.some((p) => p.pid === 40));
check("audit skips live-parented processes", !aud.some((p) => p.pid === 30));
check("audit reports live children for the supervisor", aud.find((p) => p.pid === 20)?.liveChildren.join(",") === "21");

// Scope: audit must say whether --reap would act (cycle 19) - a "zombie" the reap path
// never touches is the most misleading line the tool can print.
const scopeTable = [
  { pid: 60, ppid: 0, cmd: "node " + DIR + "/fake.js", name: "fake.js" },   // fixture, childless
  { pid: 61, ppid: 0, cmd: "node leak-probe-scope.js", name: "leak-probe-scope.js" }, // relative
];
const scoped = auditOrphans(scopeTable, { harnessDir: DIR });
check("audit marks a fixture orphan in reap scope", scoped.find((p) => p.pid === 60)?.inScope === true);
check("audit marks a relative-path orphan OUT of reap scope", scoped.find((p) => p.pid === 61)?.inScope === false);
check("audit without harnessDir defaults to out of scope",
  auditOrphans([{ pid: 62, ppid: 0, cmd: "node leak-probe-scope.js", name: "leak-probe-scope.js" }])
    .find((p) => p.pid === 62)?.inScope === false);

// --- 7. platform parsers -------------------------------------------------
// A hygiene tool's worst failure is SILENT: dropped rows mean an empty table and a
// false PASS. These pin the awkward shapes. (Escapes are built with fromCharCode:
// writing \r\n / \\ through tooling has repeatedly produced real newlines here.)
const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const BS = String.fromCharCode(92);
const Q = String.fromCharCode(34);
const winPath = (p) => p.split("/").join(BS);

const wmicRaw = [
  "CommandLine=node " + winPath("C:/work/goal-tests/fake.js"),
  "ParentProcessId=111",
  "ProcessId=222",
  "",
  "CommandLine=" + Q + winPath("C:/Program Files/nodejs/node.exe") + Q + " C:/x/a=b.js", // '=' inside cmdline
  "ParentProcessId=222",
  "ProcessId=333",
  "",
  "CommandLine=", // missing/empty CommandLine
  "ParentProcessId=333",
  "ProcessId=444",
  "",
].join(CRLF);
const wp = parseWmicList(wmicRaw);
check("wmic parser keeps every block (CRLF + blank-line separated)", wp.length === 3);
check("wmic parser splits at the FIRST '=' (cmdline may contain '=')",
  wp[1]?.cmd === Q + winPath("C:/Program Files/nodejs/node.exe") + Q + " C:/x/a=b.js");
check("wmic parser names the row from its command line", wp[0]?.name === "fake.js");
check("wmic parser keeps ppid", wp[1]?.ppid === 222);
check("wmic parser tolerates an empty command line", wp[2]?.cmd === "" && wp[2]?.pid === 444);

const psRaw = [
  "    1     0 /sbin/init",
  "  222   111 node /repo/goal-tests/fake.js",
  "  333   222", // no args at all
  "garbage line", // junk must be skipped, not crash
].join(NL);
const pp = parsePs(psRaw);
check("ps parser keeps the good rows and skips junk", pp.length === 3);
check("ps parser reads pid/ppid/args", pp[1]?.pid === 222 && pp[1]?.ppid === 111 && pp[1]?.name === "fake.js");
check("ps parser tolerates an empty args field", pp[2]?.pid === 333 && pp[2]?.cmd === "");

check("nameFromCmd handles posix paths", nameFromCmd("node /a/b/fake.js") === "fake.js");
check("nameFromCmd handles windows paths", nameFromCmd("node " + winPath("C:/a/b/fake.js")) === "fake.js");
check("nameFromCmd handles quoted exe paths",
  nameFromCmd(Q + winPath("C:/Program Files/nodejs/node.exe") + Q + " C:/x/y.js") === "y.js");
check("nameFromCmd of empty input is empty", nameFromCmd("") === "");

// --- 8. TOCTOU guard before a kill ---------------------------------------
// The plan is built from a snapshot that is stale by the time process.kill runs, and
// Windows recycles PIDs eagerly. Killing a recycled PID means killing an unrelated
// process - the one failure mode a hygiene tool must never have. Identity (pid AND
// command line) is re-confirmed against a fresh table first.
const plan = [
  { pid: 100, cmd: "node fake.js" },
  { pid: 200, cmd: "node fake.js" },
  { pid: 300, cmd: "node fake.js" },
];
const fresh = [
  { pid: 100, cmd: "node fake.js" },              // still ours
  { pid: 200, cmd: "node unrelated-service.js" }, // PID recycled onto something else
  // 300 is gone entirely
];
const { confirmed, dropped } = confirmTargets(plan, fresh);
check("TOCTOU: a still-matching target is confirmed", confirmed.length === 1 && confirmed[0].pid === 100);
check("TOCTOU: a recycled PID is dropped (identity changed)",
  dropped.find((d) => d.pid === 200)?.reason.includes("recycled"));
check("TOCTOU: a vanished target is dropped as gone", dropped.find((d) => d.pid === 300)?.reason === "gone");
check("TOCTOU: nothing is confirmed from an empty fresh table",
  confirmTargets(plan, []).confirmed.length === 0);

// --- 9. self-visibility sanity (the floor under every other guard) ---------
// An empty or partial table produced a confident "clean" verdict; the sweep must see
// itself, because it is running.
check("empty table is refused", sanityCheck([], 999).ok === false);
check("empty table reason is explicit", /0 processes/.test(sanityCheck([], 999).reason));
check("table containing self is accepted",
  sanityCheck([{ pid: 999, ppid: 1, cmd: "node x", name: "x" }], 999).ok === true);
check("table MISSING self is refused (partial enumeration)",
  sanityCheck([{ pid: 1, ppid: 0, cmd: "init", name: "init" }], 999).ok === false);
check("partial-table reason names the missing pid",
  /999/.test(sanityCheck([{ pid: 1, ppid: 0, cmd: "init", name: "init" }], 999).reason));
check("non-array input is refused, not crashed", sanityCheck(null, 999).ok === false);

// --- 10. boolean vocabulary (the whole matrix, process-free) ----------------
// The suite used to spawn one full sweep (~1.1s) per spelling to prove a string
// comparison; the vocabulary lives here now and the suite only pins the wiring.
for (const v of ["1", "true", "TRUE", "yes", "on", " 1 "]) check(`parseBool("${v}") is true`, parseBool(v) === true);
for (const v of ["0", "false", "False", "no", "off", ""]) check(`parseBool("${v}") is false`, parseBool(v) === false);
check("parseBool(undefined) is false (unset means off)", parseBool(undefined) === false);
check("parseBool(null) is false", parseBool(null) === false);
for (const v of ["bogus", "2", "sure", "yess", "1.0"]) check(`parseBool("${v}") is null (refused)`, parseBool(v) === null);

// --- 11. enumeration timeout validation ------------------------------------
// A hung enumerator must become a deadline, and a typo must not silently disable it.
check("unset timeout uses the default", parseTimeoutMs(undefined).ms === DEFAULT_TIMEOUT_MS);
check("empty timeout uses the default", parseTimeoutMs("").ms === DEFAULT_TIMEOUT_MS);
check("valid timeout is accepted", parseTimeoutMs("5000").ms === 5000);
check("whitespace is tolerated", parseTimeoutMs(" 2500 ").ms === 2500);
check("non-integer is refused", parseTimeoutMs("abc").ok === false && /integer/.test(parseTimeoutMs("abc").reason));
check("fractional is refused", parseTimeoutMs("1.5").ok === false);
check("below minimum is refused", parseTimeoutMs(String(MIN_TIMEOUT_MS - 1)).ok === false);
check("above maximum is refused", parseTimeoutMs(String(MAX_TIMEOUT_MS + 1)).ok === false);
check("negative is refused", parseTimeoutMs("-1").ok === false);
check("boundaries are inclusive",
  parseTimeoutMs(String(MIN_TIMEOUT_MS)).ok === true && parseTimeoutMs(String(MAX_TIMEOUT_MS)).ok === true);

// --- 12. fixture staleness (the leak that is not an orphan) -----------------
// A hung holder keeps its fake alive with a LIVE parent; orphan-based verdicts say PASS.
// Age is the property that defines the leak, so it is tested with an injected clock.
const NOW = 1789000000000;
const startedMs = NOW - 600000;               // 10 minutes old
const mk = (pid, ppid, cmd, name, ageMs) => ({ pid, ppid, cmd, name, startedAt: ageMs == null ? null : NOW - ageMs });
const staleTable = [
  mk(69, 1, "node holder.mjs", "holder.mjs", 600000),          // the LIVE parent itself
  mk(70, 69, "node " + DIR + "/fake.js", "fake.js", 600000),   // stale, live parent
  mk(71, 72, "node " + DIR + "/fake.js", "fake.js", 1000),     // fresh fixture
  mk(72, 1, "node unrelated-server.js", "node.exe", 900000),   // old, not a fixture
  mk(73, 74, "node " + DIR + "/fake.js", "fake.js", null),     // age unknown
];
const stale = staleFixtures(staleTable, { harnessDir: DIR, staleMs: 300000, now: NOW });
check("stale: old fixture with a live parent is reported", stale.some((f) => f.pid === 70));
check("stale: fresh fixture is not reported", !stale.some((f) => f.pid === 71));
check("stale: old non-fixture is not reported", !stale.some((f) => f.pid === 72));
check("stale: unknown age says nothing (never a false alarm)", !stale.some((f) => f.pid === 73));
check("stale: entry carries age and parent-alive fact",
  (() => { const e = stale.find((f) => f.pid === 70); return e && e.ageMs === 600000 && e.parentAlive === true && e.orphan === false; })());
check("stale: budget boundary is exclusive", (() => {
  const at = [mk(80, 81, "node " + DIR + "/fake.js", "fake.js", 300000)];
  const over = [mk(82, 83, "node " + DIR + "/fake.js", "fake.js", 300001)];
  return staleFixtures(at, { harnessDir: DIR, staleMs: 300000, now: NOW }).length === 0 &&
         staleFixtures(over, { harnessDir: DIR, staleMs: 300000, now: NOW }).length === 1;
})());
check("stale: self chain is never reported",
  staleFixtures([mk(90, 91, "node " + DIR + "/fake.js", "fake.js", 600000)],
    { harnessDir: DIR, staleMs: 1000, now: NOW, selfChain: new Set([90]) }).length === 0);

// CIM_DATETIME parsing (feeds startedAt on Windows)
check("CIM date with fraction and offset",
  parseCimDateTime("20261121105148.123456+000") === Date.UTC(2026, 10, 21, 10, 51, 48, 123));
check("CIM date without fraction", parseCimDateTime("20261121105148+000") === Date.UTC(2026, 10, 21, 10, 51, 48, 0));
check("CIM date offset subtracts minutes",
  parseCimDateTime("20261121105148+060") === Date.UTC(2026, 10, 21, 9, 51, 48, 0));
check("CIM date junk is null", parseCimDateTime("nope") === null);
// Offset semantics (cycle 43): CIM_DATETIME may omit the offset, and WMI omits it when the
// value is LOCAL time. Treating that as UTC is wrong by the machine's offset and shows up as
// a negative age ("alive -2.0h"), so naive means local.
check("naive CIM date is read as LOCAL time",
  parseCimDateTime("20261123162950.852438") === new Date(2026, 10, 23, 16, 29, 50, 852).getTime());
check("naive CIM date without fraction is local too",
  parseCimDateTime("20261123162950") === new Date(2026, 10, 23, 16, 29, 50, 0).getTime());
check("explicit +000 is UTC, not local",
  parseCimDateTime("20261123162950+000") === Date.UTC(2026, 10, 23, 16, 29, 50, 0));
check("explicit offset still subtracts minutes",
  parseCimDateTime("20261123162950+060") === Date.UTC(2026, 10, 23, 15, 29, 50, 0));
check("explicit negative offset adds minutes",
  parseCimDateTime("20261123162950-030") === Date.UTC(2026, 10, 23, 16, 59, 50, 0));
// The trap this pins: PowerShell stringifies a DateTime in the machine's LOCALE, which is
// ambiguous (is 11/22 month-first or day-first?) and therefore refused. The CIM command
// must format UTC explicitly - if someone "simplifies" it back, ages vanish silently on
// exactly the machines that have no wmic (2026-11-22 bug).
check("locale datetime is refused (ambiguous)", parseCimDateTime("11/22/2026 13:57:20") === null);
check("locale datetime with day-first reading is refused too", parseCimDateTime("22/11/2026 13:57:20") === null);
check("CIM date empty is null", parseCimDateTime("") === null);
check("CIM date partial is null", parseCimDateTime("20261121") === null);
check("CIM date in the future is still a number (no clamp)",
  typeof parseCimDateTime("20991231235959+000") === "number");

// bounded-int parser shared by every numeric knob
check("bounded: default when unset", parseBoundedInt(undefined, { def: 7, min: 1, max: 9 }).ms === 7);
check("bounded: in range", parseBoundedInt("5", { def: 7, min: 1, max: 9 }).ms === 5);
check("bounded: below range refused", parseBoundedInt("0", { def: 7, min: 1, max: 9 }).ok === false);
check("bounded: above range refused", parseBoundedInt("10", { def: 7, min: 1, max: 9 }).ok === false);
check("bounded: staleness default is inside the staleness range",
  parseBoundedInt(undefined, { def: DEFAULT_STALE_MS, min: MIN_STALE_MS, max: MAX_STALE_MS }).ok === true);

// --- 14. classifier building blocks (cycle 42) -----------------------------
// inlineCode and the marker list decide tier 3, which is the only tier that can match a
// process with no script path at all. They had no direct coverage: everything about them
// was tested indirectly through isFixture.
check("inlineCode reads the -e value", inlineCode("node -e CODE") === "CODE");
check("inlineCode reads the --eval value", inlineCode("node --eval CODE") === "CODE");
check("inlineCode reads the -p value", inlineCode("node -p CODE") === "CODE");
check("inlineCode takes the FIRST eval flag", inlineCode("node -e A -e B") === "A");
check("inlineCode is null without an eval flag", inlineCode("node app.js --flag") === null);
check("inlineCode tolerates a missing value", inlineCode("node -e") === "");

// The marker list is the whole of tier 3's evidence, so its edges are worth pinning.
for (const word of ["daemon.log", "DAEMON_HOLDER", "holder-battery", "fake.js"]) {
  check(`marker matches ${word}`, INLINE_MARKER.test("x " + word + " y"));
}
check("marker is case-insensitive", INLINE_MARKER.test("DAEMON.LOG"));
check("marker ignores the directory name alone", !INLINE_MARKER.test("goal-tests"));
check("marker ignores unrelated harness-ish words", !INLINE_MARKER.test("holder.js battery suite.mjs"));

// Vocabulary constants are the contract parseBool enforces; a silent edit here would
// change which env spellings are accepted.
check("TRUE_WORDS is the documented set",
  JSON.stringify([...TRUE_WORDS].sort()) === JSON.stringify(["1", "on", "true", "yes"]));
check("FALSE_WORDS is the documented set",
  JSON.stringify([...FALSE_WORDS].sort()) === JSON.stringify(["0", "false", "no", "off"]));

// scriptToken edges: no script at all, and the `--` end-of-options separator.
check("scriptToken is null when only flags are given", scriptToken("node --version") === null);
check("scriptToken skips a boolean flag", scriptToken("node --enable-source-maps app.js") === "app.js");
check("scriptToken handles the -- separator", scriptToken("node -- app.js") === "app.js");
check("scriptToken handles a value flag before the script",
  scriptToken("node --require h.js app.js") === "app.js");

// --- 15. canonicalisation is gated on short names (cycle 44) ---------------
// Resolving every candidate through realpath costs a syscall per process on every sweep
// (~2x the table size) to handle a spelling that only occurs with 8.3 aliases. The resolver
// must therefore be consulted ONLY when a short name is actually present.
const spy = (ret) => {
  const calls = [];
  const fn = (p) => { calls.push(p); return ret(p); };
  fn.calls = calls;
  return fn;
};
const plain = [{ pid: 1, ppid: 0, cmd: "node d:/work/app/server.js --flag", name: "server.js" }];
let c1 = spy((p) => p);
classify(plain, { harnessDir: "C:/x/goal-tests", canonical: c1 });
check("no canonical calls when no short name is in play", c1.calls.length === 0);

let c2 = spy((p) => p);
classify(plain, { harnessDir: "C:/x/RO-O~1/goal-tests", canonical: c2 });
check("canonical IS consulted when the harness dir is a short name", c2.calls.length === 1);

let c3 = spy((p) => p);
classify([{ pid: 2, ppid: 0, cmd: "node C:/y/RO-O~1/app.js", name: "app.js" }],
  { harnessDir: "C:/x/goal-tests", canonical: c3 });
check("canonical IS consulted when the candidate is a short name", c3.calls.length === 1);

// The pattern must accept real 8.3 names, which keep the extension inside the segment
// ("ROONE~1.DES") - a version that only allowed [0-9a-z]+ after the tilde matched nothing
// it was meant to match and silently disabled the whole alias path.
// The REAL pattern, imported from the core - a copy would drift and then guard nothing.
const shortRe = (s) => looksLikeShortName(s);
check("short-name pattern matches a segment with an extension", shortRe("C:/Users/roone~1.des/appdata/x"));
check("short-name pattern matches a bare ~N directory", shortRe("C:/a/RO-O~1/b.js"));
check("short-name pattern matches a directory passed on its own", shortRe("C:/a/PC-ALI~1"));
check("short-name pattern ignores an ordinary path", !shortRe("d:/work/app/server.js"));
check("short-name pattern ignores a filename argument", !shortRe("node C:/a/fixture-alpha.js"));
check("short-name pattern is case-insensitive", shortRe("c:/a/pc-ali~1/b.js"));

// --- 16. kill plan + escalation (cycle 46) ---------------------------------
// The escalation branch (SIGKILL after a survivor refuses the first kill) has never executed
// on Windows, where TerminateProcess always works. Injected here so the whole matrix is
// pinned: who dies, who survives, and what the caller is told.
const row = (pid, cmd = "node fake.js") => ({ pid, ppid: 0, cmd, name: "fake.js" });
// snapshot() is read twice by the CLI: once at confirmation, once at re-verify. Most cases
// need the table to differ between those reads, so each supplies its own sequence.
const seq = (first, rest = []) => { let n = 0; return () => (n++ === 0 ? first : rest); };
const noSleep = () => {};
const noopKill = () => {};
const targets = (...pids) => pids.map((p) => row(p));

// (a) clean kill: both die on the first pass, no escalation.
const killPlan = targets(1, 2);
const r1 = reapAndVerify({ targets: killPlan, snapshot: seq(killPlan, []), kill: noopKill, sleep: noSleep, verify: () => [] });
check("reap: both targets killed when the table is clean afterwards",
  JSON.stringify(r1.killed) === JSON.stringify([1, 2]) && r1.clean === true && r1.escalated === 0);
check("reap: no failures on the happy path", r1.failed.length === 0);

// (b) a pid recycled between plan and confirmation: identity mismatch must drop it.
const r2 = reapAndVerify({
  targets: targets(5), snapshot: seq([row(5, "node unrelated.js")]),
  kill: noopKill, sleep: noSleep, verify: () => [],
});
check("reap: a recycled pid is dropped, not killed", r2.killed.length === 0 && r2.dropped[0].pid === 5);

// (c) a target vanished before confirmation: dropped as gone.
const r3 = reapAndVerify({
  targets: targets(6), snapshot: seq([]), kill: noopKill, sleep: noSleep, verify: () => [],
});
check("reap: a vanished target is dropped as gone", r3.killed.length === 0 && r3.dropped[0].reason === "gone");

// (d) a kill that throws is a recorded failure, not a silent success.
const r4 = reapAndVerify({
  targets: targets(7), snapshot: seq([row(7)]),
  kill: () => { const e = new Error("EPERM"); e.code = "EPERM"; throw e; },
  sleep: noSleep, verify: () => [],
});
check("reap: a failed kill is recorded with its error code",
  r4.killed.length === 0 && r4.failed.length === 1 && r4.failed[0].error === "EPERM");

// (e) a survivor triggers exactly one escalation, then the run is clean.
const calls = [];
const r5 = reapAndVerify({
  targets: targets(8), snapshot: seq([row(8)]),
  kill: (pid, sig) => calls.push([pid, sig ?? "TERM"]), sleep: noSleep,
  verify: () => (calls.some(([, s]) => s === "SIGKILL") ? [] : [row(8)]),
});
check("reap: a stubborn survivor is escalated once", r5.escalated === 1);
check("reap: escalation kills it and the run is clean", r5.clean === true);
check("reap: the first kill is un-signalled, the escalation is SIGKILL",
  calls.length === 2 && calls[0][1] === "TERM" && calls[1][1] === "SIGKILL");

// (f) a survivor that refuses even SIGKILL fails the run.
const r6 = reapAndVerify({
  targets: targets(9), snapshot: seq([row(9)]), kill: noopKill, sleep: noSleep, verify: () => [row(9)],
});
check("reap: a survivor after escalation fails the run", r6.clean === false && r6.survivors[0].pid === 9);

// (g) no targets: nothing confirmed, nothing escalated, clean.
const r7 = reapAndVerify({ targets: [], snapshot: () => [], kill: noopKill, sleep: noSleep, verify: () => [] });
check("reap: an empty plan is a clean no-op", r7.clean === true && r7.killed.length === 0);

// --- 17. candidate resolution (cycle 48) -----------------------------------
// Bare name first (fast, normal PATH), absolute fallbacks after (restricted PATH), and a
// single-line reason per failure so the CLI error stays readable.
check("firstWorking returns the first candidate that works",
  (() => { const r = firstWorking(["a", "b"], (x) => x.toUpperCase()); return r.ok && r.value === "A" && r.candidate === "a"; })());
check("firstWorking falls through a failing candidate",
  (() => {
    const r = firstWorking(["a", "b", "c"], (x) => { if (x !== "b") throw new Error("nope " + x); return x; });
    return r.ok && r.candidate === "b" && r.value === "b";
  })());
check("firstWorking reports every reason when all fail",
  (() => {
    const r = firstWorking(["a", "b"], (x) => { throw new Error("boom " + x); });
    return !r.ok && r.errors.length === 2 && r.errors[0] === "a: boom a";
  })());
check("firstWorking prefers the errno code over a long message",
  (() => {
    const NL = String.fromCharCode(10);
    const e = new Error("Command failed: ps" + NL + "ps: unknown option -- o");
    e.code = "ENOENT";
    const r = firstWorking(["x"], () => { throw e; });
    return r.errors[0] === "x: ENOENT";
  })());
check("firstWorking reduces a multi-line stderr to its first line",
  (() => {
    const e = new Error("Command failed: ps");
    e.stderr = "ps: unknown option -- o" + String.fromCharCode(10) + "Try `ps --help'.";
    const r = firstWorking(["x"], () => { throw e; });
    return r.errors[0] === "x: ps: unknown option -- o";
  })());
check("firstWorking with no candidates fails cleanly",
  (() => { const r = firstWorking([], () => 1); return !r.ok && r.errors.length === 0; })());

// --- 18. disposition matrix (cycle 50) -------------------------------------
// Three views decide a fixture's fate - classify() (is it ours, is it an orphan, is it
// reapable), staleFixtures() (has it outlived its budget) and auditOrphans() (scope) - and
// their pairwise cases were tested, never the whole SPACE. A cell where two views disagree
// is how a user gets contradictory advice ("reapable" here, "never reaped" there), so all
// 16 combinations of inScope x orphan x childless x stale are checked at once.
{
  const NOW2 = 1789000000000;
  const fresh = NOW2 - 1000;
  const old = NOW2 - 600000;
  const probe = [];
  const cells = [];
  let n = 100;
  for (const inScope of [true, false]) {
    for (const orphan of [true, false]) {
      for (const childless of [true, false]) {
        for (const stale of [true, false]) {
          const self = n++;
          const parent = n++;
          const child = n++;
          probe.push({
            pid: self, ppid: orphan ? 999999 : parent,
            cmd: inScope ? "node " + DIR + "/fake.js" : "node C:/me/app.js --config x",
            name: inScope ? "fake.js" : "app.js",
            startedAt: stale ? old : fresh,
          });
          if (!orphan) probe.push({ pid: parent, ppid: 1, cmd: "node holder.mjs", name: "holder.mjs", startedAt: fresh });
          if (!childless) probe.push({ pid: child, ppid: self, cmd: "node work.js", name: "work.js", startedAt: fresh });
          cells.push({ self, inScope, orphan, childless, stale });
        }
      }
    }
  }
  probe.push({ pid: 1, ppid: 0, cmd: "init", name: "init", startedAt: fresh });

  const cls2 = classify(probe, { harnessDir: DIR });
  const staleSet = new Set(staleFixtures(probe, { harnessDir: DIR, staleMs: 300000, now: NOW2 }).map((f) => f.pid));
  const audMap = new Map(auditOrphans(probe, { harnessDir: DIR }).map((o) => [o.pid, o]));
  const orphanMap = new Map(cls2.orphans.map((o) => [o.pid, o]));

  for (const c of cells) {
    const tag = `inScope=${c.inScope} orphan=${c.orphan} childless=${c.childless} stale=${c.stale}`;
    const orph = orphanMap.get(c.self);
    check(`matrix: fixture verdict is scope-derived (${tag})`,
      cls2.fixtures.some((f) => f.pid === c.self) === c.inScope);
    check(`matrix: orphan verdict needs scope AND a dead parent (${tag})`,
      Boolean(orph) === (c.inScope && c.orphan));
    check(`matrix: reapable only when orphan AND childless (${tag})`,
      !orph || orph.reapable === c.childless);
    check(`matrix: staleness is scope-limited, independent of orphanage (${tag})`,
      staleSet.has(c.self) === (c.inScope && c.stale));
    const au = audMap.get(c.self);
    if (au) check(`matrix: audit scope agrees with classify (${tag})`, au.inScope === c.inScope);
  }
  // The views must never contradict each other on the same process.
  const contradictory = cells.filter((c) => {
    const orph = orphanMap.get(c.self);
    const stale = staleSet.has(c.self);
    // A process reported stale but not in scope would get "clear it with --reap" advice the
    // reap path can never honour.
    return stale && !orph && !cls2.fixtures.some((f) => f.pid === c.self);
  });
  check("matrix: no cell is stale-reported while out of scope", contradictory.length === 0);
}

if (bad) {
  console.error(`pidcheck-battery: ${run - bad}/${run} passed, ${bad} FAILED`);
  process.exit(1);
}
console.log(`pidcheck-battery: ${run}/${run} PASS`);
process.exit(0);
