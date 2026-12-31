# Depth platform matrix (Track 6)

This file says which depth checks must run on each platform before a depth flag can be on by default there. It also
says what the GitHub CI in `.github/workflows` runs today, and what it does not run. Track 6 does not edit the
workflows: the changes that the matrix needs are in "CI changes to make" at the end.

The design is `pocket-malleable/depth-design.md` (§5 flags, §7 remaining checks). The contracts are `depth-contracts.md`.

## The acceptance tests

Each test turns its flags on with the `PI_POCKET_DEPTH_*` variables (`test/fixtures/depth-kit.ts`). A test whose track
has not landed skips, and its skip reason names the track and the missing part. A skip is never a pass.

| File                              | Design test                                                                                                                                           | Track | Flags                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ----------------------------- |
| `test/depth-off.test.ts`          | All flags off = 1.0.0-beta.3; a data folder used with all flags on opens with all flags off (§5 rollback)                                             | 0     | none, then all                |
| `test/depth-records.test.ts`      | Part 1 test 1: multi-join live query, exact deltas per audience, `remove` with no field data, no hidden data leaked                                   | 1     | `recordsV2`                   |
| `test/depth-owned-store.test.ts`  | Part 1 test 2: quota 507, failed migration rollback with the write fence, Undo across a migration, WAL barrier, crash recovery with the extension off | 2     | `ownedStores`                 |
| `test/depth-store-ledger.test.ts` | Part 1 test 3: 1,024-op window boundary, snapshot pin race (S0 and S1), Case 1 and Case 4 restores, FIFO order, the 4-case rule                       | 2     | `ownedStores`                 |
| `test/depth-agent-facets.test.ts` | Part 2 test 1: mid-turn live edit, hang containment and Stop, Undo, isolated exclusion, SQLite import lint                                            | 3     | `agentFacets`                 |
| `test/depth-dep-builder.test.ts`  | Part 3 tests 1 and 2: locked npm build with a native addon, tamper refusal, 1 card and 2 cards, offline Undo; git pin, symlink, hooks                 | 4     | `depBuilder`                  |
| `test/depth-knots.test.ts`        | Part 4 tests 1, 2 and 3: roles, downward cap, 404, agent cap, Mesh reader, fallback, widget adapter, KnotRolesDoc revocation                          | 5     | `universalKnots`, `recordsV2` |

The design's timing benchmarks (16 ms event-loop block at 50,000 rows, 5 ms indexed page) are not in these tests. They
are the tracks' benchmarks. The agent-facet test keeps two bounds that the design names as safety: Stop in less than
1 s, and `GET /api/me` in less than 200 ms while a facet spins.

## Required checks by platform

`R` = must pass on this platform before the flag is on by default there. `R*` = must pass, and has a platform-specific
part (see the notes). `-` = not needed: the code is plain JavaScript with no platform path, and `R` on 2 platforms covers
it.

| Check                                                                             | darwin-arm64 | darwin-x64 | linux-x64 | linux-arm64 | win32-x64 |
| --------------------------------------------------------------------------------- | ------------ | ---------- | --------- | ----------- | --------- |
| `depth-off`: flags off = beta 3, and rollback                                     | R            | R          | R         | R           | R         |
| `depth-records`: joins, deltas, no leak (`recordsV2`)                             | R            | -          | R         | -           | R         |
| `depth-owned-store`: quota, migration fence and rollback, Undo (`ownedStores`)    | R            | R          | R         | R           | R\* (1)   |
| `depth-owned-store`: crash recovery with SIGKILL (`ownedStores`)                  | R            | R          | R         | R           | R\* (2)   |
| `depth-store-ledger`: window, pin race, Case 1 and 4, FIFO (`ownedStores`)        | R            | R          | R         | R           | R         |
| Track 2 unit checks: reserved device names, `statfs` headroom, `synchronous=FULL` | -            | -          | R         | -           | R\* (1)   |
| `depth-agent-facets`: live edit, Stop < 1 s, isolated, lint (`agentFacets`)       | R            | R          | R         | R           | R\* (3)   |
| `depth-dep-builder` test 1: sandbox mode, native addon load (`depBuilder`)        | R\* (4)      | R\* (4)    | R\* (5)   | R\* (5)     | R\* (6)   |
| `depth-dep-builder` test 2: git pin, symlink, hooks (`depBuilder`)                | R            | -          | R         | -           | R\* (7)   |
| `depth-knots`: roles, revocation, widgets (`universalKnots`)                      | R            | -          | R         | -           | R         |

Notes:

1. Windows restore (design §7): the store and its `NodeSqliteDatabase` must release the file before `renameSync` or
   `copyFileSync`. A held file fails the restore with `EBUSY`/`EPERM`. Module names `con`, `nul`, `aux`, `com1` to
   `com9`, `lpt1` to `lpt9`, and names that end in a dot or a space, must be refused before a folder is made.
2. On Windows, `child.kill("SIGKILL")` is `TerminateProcess`. It is the same "no cleanup" crash, but the data-folder
   lock (`lock.ts`) must then be taken over from a dead process on Windows too. `test/lock.test.ts` already runs on
   Windows CI; the crash test adds the store files to it.
3. Stop must end the facet's worker process tree on Windows (no process group there). The 1 s bound applies.
4. macOS: `sandboxMode` must be `macos-seatbelt` (`sandbox-exec`) on both arm64 and x64. The addon is
   `@earendil-works/pi-tui` `darwin-<arch>/darwin-platform.node`, a real N-API prebuild. darwin-x64 also covers Intel
   Node under Rosetta on Apple silicon only if run there; the x64 runner is the real check.
5. Linux: `sandboxMode` is `linux-unshare` when unprivileged user namespaces work, else `env-only-fallback`, and the
   approval card must then say so. Both paths must be checked: one run with userns, one without. The addon is
   `linux-platform-x11.node`; it names `libxcb.so.1`, so the runner must have `libxcb1` (Ubuntu runners have it).
6. Windows: `sandboxMode` must be `env-only-fallback` (Job object, scrubbed environment), with the disclosure on the
   card. The addon is `win32-x64/win32-platform.node`.
7. Windows: the test makes a symlink in a git work tree. That needs Developer Mode or the
   `SeCreateSymbolicLinkPrivilege`; GitHub's Windows runners have it. The hook trap is a `sh` script, which Git for
   Windows runs through its own `sh`.

## What CI runs today

| Workflow                                   | Runner                           | Platform          | Tests                                                 | Depth tests                          |
| ------------------------------------------ | -------------------------------- | ----------------- | ----------------------------------------------------- | ------------------------------------ |
| `linux.yml` checks                         | `ubuntu-latest`                  | linux-x64         | `test/*.test.ts`, the whole suite, Node 26            | Yes: all `depth-*` files             |
| `macos.yml` checks                         | `macos-latest`                   | darwin-arm64      | `test/*.test.ts` with named skips, Node 26            | Yes: all `depth-*` files             |
| `macos.yml` installer                      | `macos-latest`, `macos-15-intel` | darwin-arm64, x64 | Installer and app start only                          | No                                   |
| `windows.yml` checks                       | `windows-latest`                 | win32-x64         | An explicit list of 33 files known to pass on Windows | No: no `depth-*` file is in the list |
| `windows.yml` installer, update            | `windows-latest`                 | win32-x64         | Installer, app start, synthetic npm update            | No                                   |
| `publish.yml`                              | `ubuntu-latest`                  | linux-x64         | `npm run check` and `npm run lint` only, Node 24      | No                                   |
| `docs.yml`, `pages.yml`, `*-installer.yml` | various                          | -                 | Docs and packages                                     | No                                   |

Facts that matter for depth:

- `linux.yml` runs `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` for Chrome. Then `unshare` works,
  so the Linux job checks `linux-unshare` only. It never checks `env-only-fallback`.
- No workflow runs tests on darwin-x64 or linux-arm64.
- No workflow runs any test on win32-x64 that is not in the explicit list.
- CI runs with every depth flag off by default. The depth tests set their own flags, so no workflow variable is needed.
- `publish.yml` uses Node 24. `node:sqlite` and the depth tests are checked on Node 26 only.

## Gaps against the matrix

| Platform     | Gap                                                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| darwin-arm64 | None for the tests. The default-on decision for `ownedStores` on darwin-arm64 needs the Track 2 tests to pass here.    |
| darwin-x64   | No test job. Owned stores, agent facets, the dep builder sandbox and the native addon are not checked.                 |
| linux-x64    | `env-only-fallback` is not checked (userns is always on in the job).                                                   |
| linux-arm64  | No runner. Owned stores, agent facets and the native addon are not checked.                                            |
| win32-x64    | No depth test runs. Owned-store restore (file locks, reserved names), facet Stop, and the dep builder are not checked. |

## CI changes to make (for the lead; Track 6 does not edit workflows)

1. `windows.yml` checks: add `test/depth-off.test.ts`, `test/depth-owned-store.test.ts`, `test/depth-store-ledger.test.ts`,
   `test/depth-agent-facets.test.ts`, `test/depth-dep-builder.test.ts`, `test/depth-records.test.ts` and
   `test/depth-knots.test.ts` to the explicit list, once each passes there.
2. A test job on `macos-15-intel` (darwin-x64) that runs `test/depth-*.test.ts`.
3. A test job on `ubuntu-24.04-arm` (linux-arm64) that runs `test/depth-*.test.ts`.
4. In `linux.yml`, or in a second Linux job, run `test/depth-dep-builder.test.ts` once more without the userns sysctl,
   to check `env-only-fallback` and its disclosure.
5. Keep the skip report step of `linux.yml` (`grep -E '^\s*﹣'`): it lists depth skips by track. Before a flag is on by
   default, no skip may name its track.
