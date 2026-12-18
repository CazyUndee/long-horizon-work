// The package mirror contract (cycle 606, CODE QUALITY).
//
// The npm package ships a tests/ tree so an operator can verify the extension they
// installed, but it had drifted into a SNAPSHOT: 176KB vs the live 252KB suite, its own
// #sections out of date, two batteries pointing at ../goal.ts (a path the package layout
// does not have), and BUILD-STAMP.md claiming "97/97 passed" for a tree that could not
// pass at all. A newcomer's first `node tests/suite.mjs` in the package failed - and the
// failure said nothing about the extension, only about the copy.
//
// So the mirror is now a CONTRACT, not a copy someone remembered to refresh:
//   - MIRROR_FILES is the suite's own file closure (suite + the batteries it spawns +
//     their imports + the standalone harnesses shipped as evidence). One declaration,
//     used by the sync script AND by the suite gate.
//   - The comparison is content, not timestamps: bytes with CRLF folded to LF, so a
//     checkout on another platform or with different git attributes is not "drift".
//   - PACKAGE_ONLY names the files the package may keep that the live tree does not have.
//     Anything else in the package tests dir is drift too (a stale .bak, an old battery).
//   - The live suite gate SKIPS (does not fail) when there is no package tree beside the
//     checkout: an npm-installed copy has no ../../pi-goal-package and must still run.
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

export const MIRROR_FILES = [
	"README.pidcheck.md",
	"bg-battery.mjs",
	"conform-battery.mjs",
	"conform-diary.mjs",
	"crlf-install.cjs",
	"daemon-lock-worker.mjs",
	"holder-battery.mjs",
	"mirror-set.mjs",
	"peers-battery.mjs",
	"perf-probe.mjs",
	"pidcheck-battery.mjs",
	"pidcheck-core.mjs",
	"pidcheck.mjs",
	"race226.mjs",
	"race250.mjs",
	"suite.mjs",
	"work-battery.mjs",
];

// BUILD-STAMP.md documents the mirror itself; suite.mjs.bak is the backup guard's own
// run artifact (gitignored) - running the package suite legitimately creates it, so it
// must not read as drift.
export const PACKAGE_ONLY = ["BUILD-STAMP.md", "suite.mjs.bak"];

// CRLF-folded content hash: the mirror is about what the file SAYS, not the line
// ending the checkout happened to give it.
export function contentHash(file) {
	const text = fs.readFileSync(file).toString("utf8").replace(/\r\n/g, "\n");
	return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function mirrorState(liveDir, pkgDir) {
	const missing = [];
	const changed = [];
	const extra = [];
	for (const f of MIRROR_FILES) {
		const live = path.join(liveDir, f);
		const pkg = path.join(pkgDir, f);
		if (!fs.existsSync(live)) {
			missing.push("live:" + f);
			continue;
		}
		if (!fs.existsSync(pkg)) {
			missing.push(f);
			continue;
		}
		if (contentHash(live) !== contentHash(pkg)) changed.push(f);
	}
	for (const name of fs.readdirSync(pkgDir)) {
		if (MIRROR_FILES.includes(name) || PACKAGE_ONLY.includes(name)) continue;
		extra.push(name);
	}
	return { missing, changed, extra, ok: missing.length === 0 && changed.length === 0 && extra.length === 0 };
}

// Where the package tree sits relative to a live checkout is layout knowledge, not a
// constant: the live install is ~/.pi/agent/extensions/goal-tests while the package repo
// is ~/pi-goal-package (four levels up, not two). Walk UP to the first ancestor that has
// a pi-goal-package dir, bounded so a stray checkout cannot make this scan the disk; an
// explicit PI_GOAL_PACKAGE wins for odd layouts.
export function packageTestsDir(liveDir) {
	if (process.env.PI_GOAL_PACKAGE) return path.join(process.env.PI_GOAL_PACKAGE, "tests");
	let dir = liveDir;
	for (let i = 0; i < 6; i++) {
		dir = path.dirname(dir);
		if (fs.existsSync(path.join(dir, "pi-goal-package"))) return path.join(dir, "pi-goal-package", "tests");
	}
	return path.resolve(liveDir, "..", "..", "pi-goal-package", "tests");
}
