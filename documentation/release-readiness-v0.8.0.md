# SencilloDB 0.8.0 Release Readiness

Validated on 2026-08-28 from commit `ae80764` plus the documented 0.8.0 working-tree changes.

## Automated verification

- `npm ci`: clean lockfile installation, zero audit findings.
- `npm run validate`: typecheck, public type tests, ESLint, Prettier and coverage gates passed.
- Tests: 102 passed on the current Node runtime and on the declared Node 18 minimum.
- Coverage: 80.43% statements, 68.62% branches, 80.88% functions and 84.13% lines.
- `npm run build`: ESM output and declarations compiled successfully.
- `npm run audit:prod`: zero production vulnerabilities.
- Packed-package smoke test: fresh ESM runtime import, persistence/reopen, integrity validation and strict TypeScript consumer compile passed.
- Package contents: 60 files; source, tests, fixtures and benchmark data are excluded.

## Benchmark snapshot

Three samples per configuration; values below are p50 milliseconds for 10,000 documents on the validation host.

| Mode              | Insert | Point read | Indexed read | Scan | Single update | Reopen |
| ----------------- | -----: | ---------: | -----------: | ---: | ------------: | -----: |
| Single file       | 108.37 |       0.02 |         0.02 | 5.08 |         15.10 |  10.06 |
| Single file + AOF |  96.18 |       0.02 |         0.02 | 4.91 |          0.33 | 201.10 |
| Sharded           | 118.24 |       0.02 |         0.02 | 5.27 |         12.97 |   4.39 |

These measurements are a regression baseline, not a cross-machine performance guarantee. AOF prioritizes fast durable commits and requires periodic compaction to bound replay time.

## Availability checks

- npm currently reports 0.7.0 as latest; 0.8.0 is unused.
- The remote repository has no `v0.8.0` tag.
- CI covers Node 18, 20 and 22; Node 18 was also verified locally.

## Manual release boundary

The candidate is prepared but not published, tagged, committed or pushed. Before publishing, review the working-tree diff, merge through CI, then follow [the release checklist](release-checklist.md). After publishing, install from npm and record the registry tarball checksum in the GitHub release notes.
