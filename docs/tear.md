# Tear: the bug-hunting suite

[Tear](https://github.com/anomalyco/tear) (`@anomaly/tear`) is a property-based test library. Each model in `test/tear/` drives the whole app with random plans: rounds of actions that run at the same time (messages, Stops, restarts, crashes, clock jumps). After each round, the model checks invariants against what the app stored. When an invariant breaks, tear shrinks the plan to a small one that still fails and prints a replay token.

The suite is not part of `npm test`, and its failures block no pull request. A GitHub Actions workflow (`.github/workflows/tear.yml`) runs it every night on Linux and on demand. The nightly run uses `RUNS=40`: at the default of 10, some invariants get no check in a run (the coverage tables show which).

## The areas

| Area         | Files in `test/tear/`                                                                           | What it checks                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `queue`      | `queue/`                                                                                        | The run queue: no queued message is lost or delivered twice, and no run stays stuck, across Stops, held messages, and restarts.                                                      |
| `recall`     | `recall/`                                                                                       | Total Recall: search and read never return what storage withholds (omitted, replaced, other lineage, other provider), and pages are lossless and in order.                           |
| `compaction` | `compaction/`                                                                                   | Compaction citations: each stored `[src: e#id]` is in the lineage, citable, not omitted or reset, and below the kept tail, and none is stored with citations off.                    |
| `teams`      | `teams/teams-*`, `teams/subagents-*`                                                            | Linked sessions and subagents: each run's end reaches its lead or parent once and in order, and a Stop stops.                                                                        |
| `background` | `background/`                                                                                   | Background jobs: one live attempt for each job, guarded controls, Stops stop, one notice for each end, heavy jobs one at a time. `crash.test.ts` kills a real server with `SIGKILL`. |
| `schedules`  | `schedules/`                                                                                    | Scheduled messages: each goes out at its times (an oracle computes them, across DST), once a slot, in its session, never after a cancel. Crashes kill a real child server.           |
| `worktrees`  | `worktrees/core-*` (`worktrees.ts` on a real git repository), `worktrees/app-*` (the whole app) | Records, disk, and git agree; nothing is orphaned; no session works in a folder that is gone. Crashes kill a real child server in the middle of a git command.                       |

`shared/harness.ts` has the parts that every model uses: `Coverage` (invariants, exemptions, and expected errors, each counted), `tearProperty`, and `replayPlan`. `run.ts` runs the areas.

## Run it

```sh
npm run test:tear                       # every area, RUNS=10 plans for each property
npm run test:tear -- background         # one area
npm run test:tear -- teams/subagents    # one file of an area
RUNS=50 WIDTH=4 npm run test:tear -- queue
```

- `RUNS`: the plans for each property (default 10).
- `WIDTH`: the most actions in one round (the default is in each model, mostly 3).
- `TEAR_LOG_DIR`: where each area's log goes (default `.tear-logs/`).

At the end, `run.ts` prints a table with the time of each area. For each failure, it prints the property, the broken invariant, the shrunk plan, and its token. In CI, the same text goes in the job summary, and the logs are uploaded. Each property file prints its coverage table to stderr when it ends: how often each invariant was checked (a `0` is marked `never checked`), each exemption, each expected error, and each event of the plans.

## Replay a failure

Tear saves each failure in `.tear-failures/`, and prints a token. Replay it on one file:

```sh
PBT_REPLAY=tpbt1_... npm run test:tear -- schedules
PBT_REPLAY=tpbt1_... node --test test/tear/schedules/schedules.prop.test.ts
```

A model with a `repro.ts` (or `*-repro.ts`) runs one plan, as JSON, several times, which shows a flaky failure: `PLAN='[[...]]' N=5 V=1 node test/tear/queue/repro.ts`. The plan is the "Minimal counterexample" that tear prints, written as JSON.

`background/crash.test.ts` runs alone too: `node --test test/tear/background/crash.test.ts`.

## Add an area

1. Make a folder `test/tear/<area>/`. Put the model in `model.ts`: a generator of plans (`gen` from `@anomaly/tear/pbt`) and `runPlan(plan)`, which opens an app in a temporary data folder, runs each round, checks the invariants, and deletes its data folder at the end.
2. Make one `new Coverage("<area>", [...invariants])` and use its `check`, `exempt`, and `expected` for all checks and errors.
3. Add `<area>.prop.test.ts`, which calls `tearProperty(title, coverage, plans, runPlan)`, and a `repro.ts`, which calls `replayPlan(coverage, runPlan)`.
4. Add the area to `AREAS` in `run.ts`, and to the table above.
5. Run it at the base of the release and on a tree with the fixes that it models. Check every failure against the stored rows before you call it a bug.

## The checklist

These rules come from the review of the first models. Each model in the suite keeps them.

- [ ] **Exemptions are narrow.** An exemption is for one item that the model names (one schedule, one attempt), never for a whole check or a run. Each one goes through `coverage.exempt(name)`, with a comment that says why.
- [ ] **Expected errors are exact.** Each error that an action may meet is in a list with its full message (and its status, when it has one). A message with a name or a number in it uses `whole(/^...$/)`, which must match the whole message. Nothing swallows an error by a part of its words. An error that is not in the list fails the run. `CLOSED` (a closed app) is expected only for an action that a restart or a crash overlapped.
- [ ] **Every check counts.** Each invariant is declared in `new Coverage(...)`, and `check` throws for one that is not. The coverage table shows how often each was checked. An invariant at `0` checks nothing: make the plans reach it.
- [ ] **Real crashes where the area has them.** A restart that closes the app cleanly does not find what a `SIGKILL` finds. Background jobs, schedules, and worktrees kill a real child server.
- [ ] **The model follows the fixed behaviour.** A model has no switch that skips a known bug. When a bug is found, fix the code, and keep the invariant that found it.
- [ ] **A failure is checked against the stored rows** before it is called a bug. The model can be wrong.
