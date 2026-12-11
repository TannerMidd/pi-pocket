// Tear model of worktree sessions in a whole Pocket app (scratch, not for a PR).
// A person's worktree sessions, forks (with and without a worktree), linked sessions with `worktree: true` (repeated
// keys too), Remove worktree (force or not), archive, clean up, remove session, dirty edits, commits, clean restarts,
// and unclean crashes (a child server killed with SIGKILL right after a git command).
import { context, home, openApp, owner, root, say, scriptedModel } from "../../helpers.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { gen } from "@anomaly/tear/pbt";
import { DeletedDoc } from "../../../src/server/docs.ts";
import { crashAt } from "./crash.ts";
import { git as runGit } from "../../../src/server/git.ts";
import { setWorktreeGitForTest } from "../../../src/server/worktrees.ts";
import { CLOSED, Coverage, type ExpectedError, whole } from "../shared/harness.ts";
export const coverage = new Coverage("worktrees-app", [
    "cwd-missing",
    "main-moved",
    "orphan-branch",
    "orphan-folder",
    "orphan-git-entry",
    "owner-dup",
    "remove-dirty",
    "tracked-missing",
    "tracked-not-in-git",
]);
const stat = (name: string, n = 1): void => coverage.stat(name, n);
const check = (holds: boolean, name: string, detail: string): void =>
    coverage.check(holds, name, detail);

// `git worktree remove` can take a while on a big checkout: the model makes it slow (SLOW_REMOVE_MS) so other
// actions of a round can land while it runs.
const slowRemove = Number(process.env.SLOW_REMOVE_MS ?? 0);

if (slowRemove > 0) {
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove") {
            await sleep(slowRemove);
        }

        return runGit(cwd, args, options);
    });
}

type App = Awaited<ReturnType<typeof openApp>>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const yields = async (n: number) => {
    for (let i = 0; i < n; i++) {
        await new Promise((r) => setImmediate(r));
    }
};

const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LC_ALL: "C" },
    }).trim();

const s = gen.int({ min: 0, max: 5 });
const delay = gen.int({ min: 0, max: 8 });

const action = gen.frequency([
    [4, gen.record({ t: gen.constant("create"), delay })],
    [
        2,
        gen.record({
            t: gen.constant("linked"),
            key: gen.int({ min: 0, max: 2 }),
            wt: gen.constant(true),
            delay,
        }),
    ],
    [
        1,
        gen.record({
            t: gen.constant("linked"),
            key: gen.int({ min: 3, max: 6 }),
            wt: gen.constant(false),
            s,
            delay,
        }),
    ],
    [2, gen.record({ t: gen.constant("fork"), s, wt: gen.bool(), delay })],
    [Number(process.env.FORK_TREE_W ?? 1), gen.record({ t: gen.constant("forkTree"), s, delay })],
    [3, gen.record({ t: gen.constant("remove"), s, force: gen.bool(), delay })],
    [2, gen.record({ t: gen.constant("dirty"), s, delay })],
    [1, gen.record({ t: gen.constant("commit"), s, delay })],
    [2, gen.record({ t: gen.constant("archive"), s, delay })],
    [1, gen.record({ t: gen.constant("cleanUp"), s, delay })],
    [1, gen.record({ t: gen.constant("removeSession"), s, delay })],
    [1, gen.record({ t: gen.constant("move"), s, delay })],
    [2, gen.record({ t: gen.constant("say"), s, delay })],
    [1, gen.record({ t: gen.constant("restart"), delay })],
    ...(process.env.CRASH_W === "0"
        ? []
        : [
              [
                  Number(process.env.CRASH_W ?? 1),
                  gen.record({
                      t: gen.constant("crash"),
                      at: gen.constantFrom(
                          "create:worktree add",
                          "create:stash",
                          "remove:worktree remove",
                      ),
                      s,
                      delay,
                  }),
              ] as const,
          ]),
] as never) as never;

export type Action = {
    t: string;
    s?: number;
    key?: number;
    wt?: boolean;
    force?: boolean;
    at?: string;
    delay: number;
};

export const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 3) }),
    {
        minLength: 1,
        maxLength: Number(process.env.STEPS ?? 8),
    },
);

/** Errors a person or Pi gets by design for these actions, each in full. */
const EXPECTED: readonly ExpectedError[] = [
    { name: "dirty", status: 409, message: "The worktree has uncommitted changes." },
    {
        name: "shared",
        status: 409,
        message: whole(/^“[^”]*” works in this worktree too\. Move it to another folder first\.$/),
    },
    { name: "busy", status: 409, message: "Pi is working in the worktree: stop it first." },
    { name: "no-worktree", status: 404, message: "This session has no worktree" },
    {
        name: "linked-cannot-start",
        status: 403,
        message: "A linked session cannot start sessions.",
    },
    // A session made in a worktree that Remove worktree takes away now, and the reverse (#559).
    {
        name: "removing",
        status: 409,
        message: "This worktree is being removed. Try again in another folder.",
    },
    {
        name: "placing",
        status: 409,
        message: "A session is being made in this worktree. Try again.",
    },
];

let counter = 0;

export async function runPlan(plan: Action[][]): Promise<void> {
    const dataDir = join(root, `wtapp-${String(counter)}`);
    const repo = join(root, `wtrepo-${String(counter++)}`);
    const worktrees = join(dataDir, "worktrees");
    let app: App = undefined as never;

    const open = async () => {
        app = await openApp(scriptedModel(), dataDir);
        app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    };

    /** Sessions the model made (ids), in order. */
    const made: number[] = [];
    let crashedCreate = false;
    /** Branches of worktrees that a session owned once: they stay by design when the folder goes. */
    const owned = new Set<string>();
    let restarting: Promise<void> | undefined;

    mkdirSync(repo, { recursive: true });
    g(repo, "init", "-q", "-b", "main");
    g(repo, "config", "user.email", "t@e");
    g(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "a\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    g(repo, "add", "-A");
    g(repo, "commit", "-qm", "init");
    const mainHead = g(repo, "rev-parse", "HEAD");

    mkdirSync(dataDir);
    await open();
    const lead = (await app.commands.createSession(owner(app), { cwd: repo })).id;

    made.push(Number(lead));
    await say(app, lead, "hello");

    try {
        for (const [roundIndex, round] of plan.entries()) {
            // At most one restart or crash in a round, last.
            const stops = round.filter((a) => a.t === "restart" || a.t === "crash");

            if (stops.length > 0) {
                round.splice(
                    0,
                    round.length,
                    ...round.filter((a) => a.t !== "restart" && a.t !== "crash"),
                    stops[0]!,
                );
            }

            const pick = (i = 0): ConversationId | undefined => {
                const alive = made.filter((id) => app.sessionMeta(id as never) !== undefined);

                return alive.length === 0 ? undefined : (alive[i % alive.length] as never);
            };

            const claimed = new Set<number>();

            /** A worktree session for one action of this round: two actions of a round never take the same one. */
            const pickTree = (i = 0): ConversationId | undefined => {
                const trees = made.filter(
                    (id) => app.sessionMeta(id as never)?.worktree !== undefined,
                );
                const id = trees.length === 0 ? undefined : trees[i % trees.length];

                if (id === undefined || claimed.has(id)) {
                    stat("pick-claimed");

                    return undefined;
                }

                claimed.add(id);

                return id as never;
            };

            const run = async (a: Action): Promise<void> => {
                await yields(a.delay);
                await sleep(a.delay % 4);

                if (restarting !== undefined) {
                    await restarting;
                }

                const me = owner(app);

                switch (a.t) {
                    case "create": {
                        const { id } = await app.commands.createSession(me, {
                            cwd: repo,
                            worktree: true,
                        });

                        made.push(Number(id));
                        owned.add(app.sessionMeta(id)!.worktree!.branch);
                        stat("create");

                        if (process.env.CREATE_SAY === "1") {
                            await say(app, id, "hello");
                        }

                        return;
                    }

                    case "linked": {
                        const source = a.wt ? lead : (pick(a.s) ?? lead);
                        let started;

                        try {
                            started = await app.linkedSessions.start(
                                source,
                                { message: "TASK hello", ...(a.wt ? { worktree: true } : {}) },
                                `k${String(a.key)}`,
                            );
                        } catch (error) {
                            // Exact, and only for a source no person has talked in yet.
                            if (
                                source !== lead &&
                                (error as Error).message ===
                                    "Linked sessions need a session where Pi works for someone."
                            ) {
                                stat("expected-linked-no-person");

                                return;
                            }

                            throw error;
                        }

                        if (!made.includes(Number(started.session))) {
                            made.push(Number(started.session));
                        }

                        const tree = app.sessionMeta(started.session)?.worktree;

                        if (tree !== undefined) {
                            owned.add(tree.branch);
                        }

                        stat(`linked-${String(a.wt)}`);

                        return;
                    }

                    case "fork":

                    case "forkTree": {
                        // forkTree: a fork without a worktree of its own, of a session in a worktree (it shares it).
                        const id =
                            a.t === "forkTree"
                                ? (made.filter(
                                      (m) => app.sessionMeta(m as never)?.worktree !== undefined,
                                  )[
                                      (a.s ?? 0) %
                                          Math.max(
                                              1,
                                              made.filter(
                                                  (m) =>
                                                      app.sessionMeta(m as never)?.worktree !==
                                                      undefined,
                                              ).length,
                                          )
                                  ] as never)
                                : pick(a.s);

                        if (id === undefined) {
                            return;
                        }

                        const page = await (await app.harness.conversation(id, context))!.entries(
                            {},
                            50,
                            undefined,
                            context,
                        );
                        const reply = page.items.find((e) => e.kind === "pi.assistant");

                        if (reply === undefined) {
                            // Fork needs a reply: send one first (the faux model answers).
                            stat("fork-no-reply");

                            return;
                        }

                        const { id: fork } = await app.commands.fork(id, me, {
                            entryId: Number(reply.id),
                            worktree: a.t === "fork" && a.wt === true,
                        });

                        made.push(Number(fork));

                        if (a.t === "fork" && a.wt === true) {
                            owned.add(app.sessionMeta(fork)!.worktree!.branch);
                        }

                        stat(a.t === "forkTree" ? "forkTree" : `fork-${String(a.wt)}`);

                        return;
                    }

                    case "remove": {
                        const id = pickTree(a.s);

                        if (id === undefined) {
                            return;
                        }

                        const tree = app.sessionMeta(id)!.worktree!;
                        const status = existsSync(tree.path)
                            ? g(tree.path, "status", "--porcelain")
                            : "";

                        await app.commands.removeWorktree(id, me, a.force);
                        // Not forced: only a clean worktree goes (as git saw it just before).
                        check(
                            a.force === true || status === "",
                            "remove-dirty",
                            `removed without force with ${status}`,
                        );
                        stat(`remove-${String(a.force)}`);

                        return;
                    }

                    case "dirty":

                    case "commit": {
                        const id = pickTree(a.s);
                        const tree = id === undefined ? undefined : app.sessionMeta(id)?.worktree;

                        if (tree === undefined || !existsSync(tree.path)) {
                            return;
                        }

                        writeFileSync(join(tree.path, `f-${String(roundIndex)}.txt`), "work\n");

                        if (a.t === "commit") {
                            g(tree.path, "add", "--", `f-${String(roundIndex)}.txt`);
                            g(tree.path, "commit", "-qm", "work");
                        }

                        stat(a.t);

                        return;
                    }

                    case "archive": {
                        const id = pick(a.s);

                        if (id === undefined || id === lead) {
                            return;
                        }

                        await app.commands.updateSession(id, me, { archived: true });
                        stat("archive");

                        return;
                    }

                    case "cleanUp": {
                        const id = pick(a.s);

                        if (id === undefined) {
                            return;
                        }

                        const out = await app.sessionCleanup.cleanUp(me.id, [Number(id)]);

                        stat(
                            `cleanUp-${out[0]?.done ? "done" : (out[0]?.why ?? "?").slice(0, 30)}`,
                        );

                        return;
                    }

                    case "removeSession": {
                        const id = pick(a.s);

                        if (
                            id === undefined ||
                            id === lead ||
                            app.sessionMeta(id)?.archived !== true
                        ) {
                            return;
                        }

                        const out = await app.sessionCleanup.remove(me.id, [Number(id)]);

                        stat(
                            `removeSession-${out[0]?.done ? "done" : (out[0]?.why ?? "?").slice(0, 30)}`,
                        );

                        return;
                    }

                    case "move": {
                        // A person moves a session back to the repository (Working directory).
                        const id = pick(a.s);

                        if (id === undefined || app.sessionMeta(id)?.worktree !== undefined) {
                            return;
                        }

                        await app.commands.configure(id, me, { cwd: repo });
                        stat("move");

                        return;
                    }

                    case "say": {
                        const id = pick(a.s);

                        if (id === undefined || app.sessionMeta(id)?.archived === true) {
                            return;
                        }

                        await app.commands.submit(id, me, {
                            text: "hello",
                            requestId: `say-${String(roundIndex)}-${String(a.s)}-${String(a.delay)}`,
                        });
                        stat("say");

                        return;
                    }

                    case "restart": {
                        const old = app;

                        restarting = (async () => {
                            await old.close();
                            await open();
                        })();
                        await restarting;
                        restarting = undefined;
                        stat("restart");

                        return;
                    }

                    case "crash": {
                        const [op, at] = a.at!.split(":") as [string, string];
                        const id = op === "remove" ? pickTree(a.s) : undefined;

                        if (op === "remove" && id === undefined) {
                            return;
                        }

                        const old = app;

                        restarting = (async () => {
                            await old.close();
                            const out = await crashAt(
                                {
                                    DATA: dataDir,
                                    CWD: repo,
                                    HOME_DIR: home,
                                    OP: op,
                                    AT: at === "stash" ? "stash apply" : at,
                                    ...(id === undefined ? {} : { SESSION: String(id) }),
                                },
                                root,
                            );

                            if (op === "create" && out.includes("HIT")) {
                                crashedCreate = true;
                            }

                            stat(`crash-${a.at!}-${out.includes("HIT") ? "hit" : "miss"}`);

                            if (process.env.V) {
                                console.log("CRASH", a.at, out.replace(/\n/g, " | "));
                            }

                            await open();
                        })();
                        await restarting;
                        restarting = undefined;

                        return;
                    }
                }
            };

            if (process.env.DIRTY_MAIN === "1" && roundIndex === 0) {
                writeFileSync(join(repo, "a.txt"), "dirty main\n");
            }

            // Only an action that a restart or a crash overlaps may meet a closed app.
            const expectedNow = round.some((a) => a.t === "restart" || a.t === "crash")
                ? [...EXPECTED, ...CLOSED]
                : EXPECTED;
            const results = await Promise.allSettled(round.map((a) => run(a)));

            for (const r of results) {
                if (r.status === "rejected") {
                    coverage.expected(r.reason, expectedNow, "action");
                }
            }

            // Quiet: no session busy, so records are settled.
            const started = Date.now();

            while (made.some((id) => app.isBusy(id as never)) && Date.now() - started < 10_000) {
                await sleep(20);
            }

            await sleep(Number(process.env.SETTLE_MS ?? 0));
            await verify(roundIndex);
        }
    } finally {
        await app.close().catch(() => {});
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(repo, { recursive: true, force: true });
    }

    async function verify(roundIndex: number): Promise<void> {
        for (const each of app.sessions()) {
            if (!made.includes(each.id)) {
                made.push(each.id);
            }
        }

        const metas = made
            .map((id) => ({ id, meta: app.sessionMeta(id as never) }))
            .filter((m) => m.meta !== undefined);
        const deleted =
            (await app.harness.snapshot(DeletedDoc, context).catch(() => undefined))?.items ?? {};
        const pendingRemoval = new Set(
            Object.values(deleted)
                .filter((r) => (r as { done?: unknown }).done === undefined)
                .flatMap((r) =>
                    (r as { worktree?: { path: string } }).worktree === undefined
                        ? []
                        : [(r as { worktree: { path: string } }).worktree.path],
                ),
        );
        const trees = metas.flatMap((m) =>
            m.meta!.worktree === undefined ? [] : [{ id: m.id, ...m.meta!.worktree }],
        );
        const list = g(repo, "worktree", "list", "--porcelain")
            .split("\n")
            .filter((l) => l.startsWith("worktree "))
            .map((l) => l.slice(9))
            .filter((p) => p !== repo);
        const folders = existsSync(worktrees)
            ? readdirSync(worktrees).map((n) => join(worktrees, n))
            : [];

        // No two sessions own one worktree.
        check(
            new Set(trees.map((t) => t.path)).size === trees.length,
            "owner-dup",
            JSON.stringify(trees),
        );

        // Each tracked worktree exists, and git knows it.
        for (const t of trees) {
            check(
                existsSync(t.path),
                "tracked-missing",
                `round ${String(roundIndex)}: session ${String(t.id)} tracks ${t.path}, not on disk`,
            );
            check(
                list.includes(t.path),
                "tracked-not-in-git",
                `${t.path} not in git worktree list`,
            );
        }

        // Each worktree on disk (and in git) is tracked by a session, or waits for a removal that goes on.
        for (const f of folders) {
            check(
                trees.some((t) => t.path === f) || pendingRemoval.has(f),
                "orphan-folder",
                `round ${String(roundIndex)}: ${f} on disk, no session owns it${crashedCreate ? " (after a crash mid-create)" : ""}`,
            );
        }

        for (const p of list) {
            check(
                trees.some((t) => t.path === p) || pendingRemoval.has(p),
                "orphan-git-entry",
                `round ${String(roundIndex)}: git lists ${p}, no session owns it`,
            );
        }

        // No session works in a folder that is gone.
        for (const m of metas) {
            const cwd = app.cwdOf(m.id as never);

            check(
                existsSync(cwd),
                "cwd-missing",
                `round ${String(roundIndex)}: session ${String(m.id)} works in ${cwd}, which is gone`,
            );
        }

        // Branches: each pocket/* branch belongs to a worktree a session owned (they stay by design).
        const branches = g(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/pocket/")
            .split("\n")
            .filter((b) => b !== "");

        for (const t of trees) {
            owned.add(t.branch);
        }

        check(
            branches.every((b) => owned.has(b)),
            "orphan-branch",
            `round ${String(roundIndex)}: ${branches.filter((b) => !owned.has(b)).join(",")}${crashedCreate ? " (after a crash mid-create)" : ""}`,
        );

        // Main checkout: Pocket never moves it.
        check(
            g(repo, "rev-parse", "HEAD") === mainHead &&
                g(repo, "symbolic-ref", "HEAD") === "refs/heads/main",
            "main-moved",
            "main HEAD or branch changed",
        );
        void sep;
    }
}
