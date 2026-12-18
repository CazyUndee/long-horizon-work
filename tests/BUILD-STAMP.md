# Build stamp - long-horizon-work 2.0.0

This `tests/` tree is a content-checked mirror of the live `goal-tests/` tree.
The package itself has one extension entry: `extensions/work/index.ts`.

## The invariant

`tests/` contains exactly the files listed in `mirror-set.mjs` (`MIRROR_FILES`),
byte-identical to their live counterparts with CRLF folded to LF, plus this file
and the backup guard's own `suite.mjs.bak`. Nothing else may live here.

The live suite enforces it: section **"package test mirror in sync (cycle 606)"**
compares the two trees, refuses extras, and checks that the shipped goal, memory,
background-jobs, session-fleet, and speed modules are byte-identical to the live
`extensions/work/modules/` copies. When this run happens inside the package tree
that section skips itself; drift is gated from the live tree.

Standalone batteries use the same layout-agnostic lookup, finding modules under
either the live `extensions/work/modules/` tree or the package
`extensions/work/modules/` tree.

## Gates measured on this tree (package layout)

- `node tests/work-battery.mjs` - **8 passed / 0 failed**
- `node tests/peers-battery.mjs` - **9 passed / 0 failed**
- `node tests/bg-battery.mjs` - **92 passed / 0 failed**
- `node tests/suite.mjs` - **113 passed / 0 failed**
  (the package-mirror gate skips inside the package by design)
- `node tests/holder-battery.mjs` - **5/5**
- Fleet's upstream core suite was run before vendoring its current source:
  **265 passed / 0 failed**.

The suite bootstrap resolves pi + jiti from the live `~/.pi/agent/install`
release (current-version discovery), so these gates run against the exact runtime
the extension loads under, not a bundled copy.

Built: 2026-12-18, work-extension consolidation (long-horizon-work 2.0.0).
