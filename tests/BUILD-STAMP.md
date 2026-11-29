# Build stamp - long-horizon-work 1.0.0

This `tests/` tree is not a snapshot that someone remembered to refresh: it is a
**mirror** of the live `goal-tests/` tree, checked by content in both directions.

## The invariant

`tests/` contains exactly the files listed in `mirror-set.mjs` (`MIRROR_FILES`),
byte-identical to their live counterparts with CRLF folded to LF, plus this file
and the backup guard's own `suite.mjs.bak`. Nothing else may live here - a stale
`.bak` or an old battery is drift, and the suite gate says so by name.

The live suite enforces it: section **"package test mirror in sync (cycle 606)"**
compares the two trees, refuses extras, and also asserts that
`extensions/goal.ts` here is the live `goal.ts` (a package whose tests are newer
than its extension is the same lie in the other direction). When this run happens
inside the package tree the section skips itself - drift is gated from the live
tree, where the difference is meaningful.

```bash
node ~/.pi/agent/extensions/goal-tests/sync-mirror.mjs          # copy live -> here
node ~/.pi/agent/extensions/goal-tests/sync-mirror.mjs --check  # exit 1 on drift
node tests/suite.mjs                                            # gate this tree
node tests/suite.mjs --reverse                                  # order independence
```

## Gates measured on this tree (package layout, `tests/../extensions/`)

- `node tests/suite.mjs` - **104 passed / 0 failed**
  (105 sections; the mirror gate skips here by design)
- Live tree, dev layout: **105 passed / 0 failed**, forward and `--reverse`

## Why the two batteries changed (cycle 606)

`holder-battery.mjs` and `bg-battery.mjs` used to resolve the extension as
`../goal.ts`, which only exists in the dev layout. Run from the package they died
with ENOENT before a single check - the whole package suite was red (102 pass /
4 fail) for a path, not for a defect. Both now use the dual-layout rule
(`../<file>` if present, else `../extensions/<file>`), the same rule the suite
itself and `perf-probe.mjs` already used.

The suite bootstrap resolves pi + jiti from the LIVE `~/.pi/agent/install`
release (current-version discovery), so these gates run against the exact runtime
the extension loads under, not a bundled copy.

Built: 2026-11-29, cycle 606 (CODE QUALITY / maintainability).
