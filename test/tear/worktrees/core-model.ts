// Tear model of worktrees.ts on throwaway repositories (scratch, not for a PR).
// Drives createWorktree, discardWorktree, removeWorktree, and worktreeReportFacts in parallel rounds, with the
// git work an agent or a lead does beside them (commits, dirty edits, merges, pack-refs), and checks git's state.
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gen } from "@anomaly/tear/pbt";
import {
    createWorktree,
    discardWorktree,
    removeWorktree,
    worktreeReportFacts,
    type Worktree,
} from "../../../src/server/worktrees.ts";
import { Coverage, Failure } from "../shared/harness.ts";
export const coverage = new Coverage("worktrees-core", [
    "branch-dup",
    "create-content",
    "create-cwd",
    "create-ignored",
    "discard-folder",
    "facts-files",
    "facts-missing",
    "list-vs-live",
    "live-branch",
    "live-missing",
    "main-modified",
    "merge-abort",
    "merge-abort-state",
    "merge-lost",
    "merge-note",
    "merge-refused-head",
    "merge-tree",
    "merge-unclear",
    "orphan-branch",
    "orphan-folder",
    "path-dup",
    "prunable",
    "remove-branch",
    "remove-dirty",
    "remove-error",
    "remove-folder",
    "remove-kept",
]);
const stat = (name: string, n = 1): void => coverage.stat(name, n);
const check = (holds: boolean, name: string, detail: string): void =>
    coverage.check(holds, name, detail);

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

const gTry = (cwd: string, ...args: string[]): { ok: boolean; out: string } => {
    try {
        return { ok: true, out: g(cwd, ...args) };
    } catch (error) {
        return { ok: false, out: String((error as { stderr?: string }).stderr ?? error) };
    }
};

const idx = gen.int({ min: 0, max: 3 });
const delay = gen.int({ min: 0, max: 6 });
const file = gen.constantFrom("a.txt", "sub/b.txt", "new.txt");

const action = gen.frequency([
    [
        4,
        gen.record({
            t: gen.constant("create"),
            label: gen.constantFrom("w", "w", "x", "Fix bug!"),
            sub: gen.bool(),
            delay,
        }),
    ],
    [1, gen.record({ t: gen.constant("discard"), i: idx, delay })],
    [2, gen.record({ t: gen.constant("remove"), i: idx, force: gen.bool(), delay })],
    [
        3,
        gen.record({
            t: gen.constant("commitIn"),
            i: idx,
            file,
            v: gen.int({ min: 0, max: 2 }),
            delay,
        }),
    ],
    [2, gen.record({ t: gen.constant("dirtyIn"), i: idx, file, untracked: gen.bool(), delay })],
    [1, gen.record({ t: gen.constant("dirtyMain"), file, v: gen.int({ min: 0, max: 2 }), delay })],
    [2, gen.record({ t: gen.constant("commitMain"), file, v: gen.int({ min: 0, max: 2 }), delay })],
    [1, gen.record({ t: gen.constant("cleanMain"), delay })],
    [3, gen.record({ t: gen.constant("merge"), i: idx, delay })],
    [2, gen.record({ t: gen.constant("facts"), i: idx, delay })],
    [1, gen.record({ t: gen.constant("packRefs"), delay })],
    [1, gen.record({ t: gen.constant("unreadable"), on: gen.constant(true), delay })],
    [2, gen.record({ t: gen.constant("unreadable"), on: gen.constant(false), delay })],
]);

export type Action = {
    t: string;
    label?: string;
    sub?: boolean;
    i?: number;
    force?: boolean;
    file?: string;
    v?: number;
    untracked?: boolean;
    on?: boolean;
    delay: number;
};

export const setup = gen.record({
    autocrlf: gen.constantFrom("false", "true", "input", "unset"),
    include: gen.bool(),
});
export const rounds = gen.array(
    gen.array(action, { minLength: 1, maxLength: Number(process.env.WIDTH ?? 3) }),
    {
        minLength: 1,
        maxLength: Number(process.env.STEPS ?? 10),
    },
);

type Live = { w: Worktree; dirty: boolean; created: number };

const MAIN_FILES = ["a.txt", "sub/b.txt", ".gitignore"];

/** What the main checkout looks like: HEAD, its branch, status, and the bytes of its files. */
function mainState(repo: string): string {
    const files = [...MAIN_FILES, "new.txt", "sub/untracked.txt", "unreadable.txt", ".env"].map(
        (f) => {
            const p = join(repo, f);

            try {
                return `${f}=${existsSync(p) ? readFileSync(p, "utf8") : "-"}`;
            } catch {
                return `${f}=?`;
            }
        },
    );

    return JSON.stringify([
        g(repo, "rev-parse", "HEAD"),
        g(repo, "symbolic-ref", "-q", "HEAD"),
        g(repo, "status", "--porcelain=v1", "-uall"),
        files,
    ]);
}

function worktreeList(repo: string): { path: string; branch?: string; prunable: boolean }[] {
    const out = g(repo, "worktree", "list", "--porcelain");

    return out
        .split("\n\n")
        .filter((b) => b.trim() !== "")
        .map((block) => {
            const lines = block.split("\n");

            return {
                path: lines.find((l) => l.startsWith("worktree "))!.slice(9),
                branch: lines
                    .find((l) => l.startsWith("branch "))
                    ?.slice(7)
                    .replace(/^refs\/heads\//, ""),
                prunable: lines.some((l) => l.startsWith("prunable")),
            };
        });
}

function branches(repo: string): string[] {
    return g(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/pocket/")
        .split("\n")
        .filter((b) => b !== "");
}

let counter = 0;

export async function runPlan(
    cfg: { autocrlf: string; include: boolean },
    plan: Action[][],
): Promise<void> {
    const base = mkdtempSync(join(process.env.WT_TMP ?? tmpdir(), `wt-core-${String(counter++)}-`));
    const repo = join(base, "repo");
    const out = join(base, "worktrees");
    const live: Live[] = [];
    const removed: Worktree[] = [];
    const discarded: Worktree[] = [];
    let created = 0;

    try {
        mkdirSync(join(repo, "sub"), { recursive: true });
        g(repo, "init", "-q", "-b", "main");
        g(repo, "config", "user.email", "t@example.com");
        g(repo, "config", "user.name", "T");
        g(repo, "config", "commit.gpgsign", "false");
        g(repo, "config", "gc.auto", "0");

        if (cfg.autocrlf !== "unset") {
            g(repo, "config", "core.autocrlf", cfg.autocrlf);
        }

        writeFileSync(join(repo, "a.txt"), "a0\nline2\n");
        writeFileSync(join(repo, "sub", "b.txt"), "b0\n");
        writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\nunreadable.txt\n");
        g(repo, "add", "-A");
        g(repo, "commit", "-qm", "init");
        mkdirSync(join(repo, "node_modules"));
        writeFileSync(join(repo, "node_modules", "x.js"), "x\n");
        writeFileSync(join(repo, ".env"), "SECRET=1\n");

        if (cfg.include) {
            writeFileSync(join(repo, ".worktreeinclude"), "node_modules\n.env\n");
        }

        // Pocket's own actions must leave main as the model's actions left it.
        let expectedMain = mainState(repo);

        for (const [roundIndex, round] of plan.entries()) {
            const touchesMain = round.some((a) =>
                ["dirtyMain", "commitMain", "cleanMain", "merge", "unreadable"].includes(a.t),
            );
            const mainBefore = mainState(repo);
            const pending: Promise<void>[] = [];
            const claimed = new Set<Live>();

            const run = async (a: Action): Promise<void> => {
                await yields(a.delay);
                await sleep(a.delay % 3);
                const picked = live.length === 0 ? undefined : live[(a.i ?? 0) % live.length];
                const target = picked === undefined || claimed.has(picked) ? undefined : picked;

                if (target !== undefined) {
                    claimed.add(target);
                }

                switch (a.t) {
                    case "create": {
                        const cwd = a.sub ? join(repo, "sub") : repo;
                        const unreadable = existsSync(join(repo, "unreadable.txt"));

                        try {
                            const made = await createWorktree(cwd, out, a.label!);

                            check(
                                made.cwd ===
                                    (a.sub ? join(made.worktree.path, "sub") : made.worktree.path),
                                "create-cwd",
                                `${made.cwd} for ${cwd}`,
                            );
                            live.push({ w: made.worktree, dirty: false, created: created++ });
                            stat("create-ok");

                            if (!touchesMain) {
                                // The worktree starts as main is: its tracked files and new files, not ignored ones.
                                for (const f of [...MAIN_FILES, "new.txt"]) {
                                    const m = join(repo, f);
                                    const w = join(made.worktree.path, f);
                                    const want = existsSync(m)
                                        ? readFileSync(m, "utf8").replace(/\r\n/g, "\n")
                                        : undefined;
                                    const got = existsSync(w)
                                        ? readFileSync(w, "utf8").replace(/\r\n/g, "\n")
                                        : undefined;

                                    check(
                                        want === got,
                                        "create-content",
                                        `${f}: main ${JSON.stringify(want)} worktree ${JSON.stringify(got)} (autocrlf ${cfg.autocrlf})`,
                                    );
                                }

                                check(
                                    existsSync(join(made.worktree.path, ".env")) === cfg.include,
                                    "create-ignored",
                                    `.env in worktree: ${String(existsSync(join(made.worktree.path, ".env")))}, include ${String(cfg.include)}`,
                                );
                                stat("create-content-checked");
                            }
                        } catch (error) {
                            const message = String((error as Error).message);

                            // An unreadable new file in main is a real reason to fail; anything else is not.
                            if (!(unreadable || existsSync(join(repo, "unreadable.txt")))) {
                                throw new Failure(`create-failed: ${message}`);
                            }

                            stat("create-failed-expected");
                        }

                        return;
                    }

                    case "discard": {
                        if (target === undefined) {
                            return;
                        }

                        live.splice(live.indexOf(target), 1);
                        await discardWorktree(target.w);
                        discarded.push(target.w);
                        stat("discard");

                        return;
                    }

                    case "remove": {
                        if (target === undefined) {
                            return;
                        }

                        live.splice(live.indexOf(target), 1);
                        const status = gTry(target.w.path, "status", "--porcelain").out;

                        try {
                            await removeWorktree(target.w, a.force!);
                            check(
                                a.force! || status === "",
                                "remove-dirty",
                                `removed a dirty worktree without force: ${status}`,
                            );
                            removed.push(target.w);
                            stat(`remove-${a.force ? "force" : "clean"}`);
                        } catch (error) {
                            const e = error as { status?: number; message: string };

                            check(
                                e.status === 409 && !a.force && status !== "",
                                "remove-error",
                                `${e.message} (force ${String(a.force)}, status ${JSON.stringify(status)})`,
                            );
                            check(
                                existsSync(target.w.path),
                                "remove-kept",
                                "refused, but the folder is gone",
                            );
                            live.push(target);
                            stat("remove-refused");
                        }

                        return;
                    }

                    case "commitIn": {
                        if (target === undefined || !existsSync(target.w.path)) {
                            return;
                        }

                        const p = join(target.w.path, a.file!);

                        writeFileSync(p, `wt${String(target.created)}-${String(a.v)}\n`);
                        g(target.w.path, "add", "--", a.file!);
                        gTry(target.w.path, "commit", "-qm", `wt change ${String(a.v)}`);
                        target.dirty = g(target.w.path, "status", "--porcelain") !== "";
                        stat("commitIn");

                        return;
                    }

                    case "dirtyIn": {
                        if (target === undefined || !existsSync(target.w.path)) {
                            return;
                        }

                        writeFileSync(
                            join(target.w.path, a.untracked ? "sub/untracked.txt" : a.file!),
                            "dirty\n",
                        );
                        target.dirty = true;
                        stat("dirtyIn");

                        return;
                    }

                    case "dirtyMain":
                        writeFileSync(join(repo, a.file!), `main-dirty-${String(a.v)}\n`);
                        stat("dirtyMain");

                        return;
                    case "commitMain":
                        writeFileSync(join(repo, a.file!), `main-${String(a.v)}\n`);
                        gTry(repo, "add", "--", a.file!);
                        gTry(repo, "commit", "-qm", `main change ${String(a.v)}`, "--", a.file!);
                        stat("commitMain");

                        return;
                    case "cleanMain":
                        gTry(repo, "checkout", "--", ".");
                        rmSync(join(repo, "new.txt"), { force: true });
                        stat("cleanMain");

                        return;
                    case "unreadable":
                        if (a.on && existsSync(join(repo, "unreadable.txt"))) {
                            return;
                        }

                        if (a.on) {
                            writeFileSync(join(repo, "unreadable.txt"), "no\n");
                            // Not ignored for this action: drop the ignore line so the file counts as new.
                            writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\n");
                            chmodSync(join(repo, "unreadable.txt"), 0o000);
                        } else if (existsSync(join(repo, "unreadable.txt"))) {
                            chmodSync(join(repo, "unreadable.txt"), 0o644);
                            rmSync(join(repo, "unreadable.txt"));
                            writeFileSync(
                                join(repo, ".gitignore"),
                                "node_modules/\n.env\nunreadable.txt\n",
                            );
                        }

                        stat(`unreadable-${String(a.on)}`);

                        return;
                    case "facts":

                    case "merge": {
                        if (target === undefined || !existsSync(target.w.path)) {
                            return;
                        }

                        const headBefore = g(repo, "rev-parse", "HEAD");
                        const facts = await worktreeReportFacts(target.w);
                        const tip = gTry(target.w.path, "rev-parse", "HEAD").out;
                        const head = g(repo, "rev-parse", "HEAD");
                        const steady = head === headBefore;

                        if (facts === undefined) {
                            check(
                                tip === target.w.base,
                                "facts-missing",
                                `no facts, but tip ${tip} is not base ${String(target.w.base)}`,
                            );
                        } else {
                            const files = g(
                                target.w.path,
                                "diff",
                                "--name-only",
                                `${target.w.base!}..${tip}`,
                            )
                                .split("\n")
                                .filter((f) => f !== "");

                            check(
                                JSON.stringify([...facts.files].sort()) ===
                                    JSON.stringify(files.sort()),
                                "facts-files",
                                `${facts.files.join(",")} vs ${files.join(",")}`,
                            );

                            if (steady && head !== tip) {
                                let conflicts: string[] = [];

                                try {
                                    execFileSync(
                                        "git",
                                        [
                                            "merge-tree",
                                            "--write-tree",
                                            "--name-only",
                                            "--no-messages",
                                            head,
                                            tip,
                                        ],
                                        {
                                            cwd: repo,
                                            encoding: "utf8",
                                            stdio: ["ignore", "pipe", "pipe"],
                                        },
                                    );
                                } catch (error) {
                                    conflicts = String((error as { stdout?: string }).stdout ?? "")
                                        .split("\n")
                                        .slice(1)
                                        .map((l) => l.trim())
                                        .filter((l) => l !== "");
                                    check(conflicts.length > 0, "merge-tree", String(error));
                                }

                                const want =
                                    conflicts.length === 0
                                        ? "Clean merge."
                                        : `Merge conflict on: ${[...new Set(conflicts)].join(", ")}.`;

                                check(
                                    facts.mergeNote === want,
                                    "merge-note",
                                    `note ${JSON.stringify(facts.mergeNote)}, git says ${JSON.stringify(want)} (base ${String(target.w.base)}, head ${head}, tip ${tip})`,
                                );
                                stat(
                                    conflicts.length === 0
                                        ? "facts-note-clean"
                                        : "facts-note-conflict",
                                );
                            }
                        }

                        stat("facts");

                        if (a.t === "facts" || tip === head) {
                            return;
                        }

                        // A lead merges the branch back into main (only when main is clean, as a person would).
                        if (g(repo, "status", "--porcelain", "-uno") !== "") {
                            stat("merge-skip-dirty");

                            return;
                        }

                        const m = gTry(repo, "merge", "--no-edit", "-q", target.w.branch);

                        if (m.ok) {
                            check(
                                gTry(repo, "merge-base", "--is-ancestor", tip, "HEAD").ok,
                                "merge-lost",
                                `tip ${tip} not in main after merge`,
                            );
                            stat("merge-ok");
                        } else {
                            if (/untracked working tree files would be overwritten/.test(m.out)) {
                                // The worker committed a file main has as a new file: git refuses; nothing changed.
                                check(
                                    g(repo, "rev-parse", "HEAD") === head,
                                    "merge-refused-head",
                                    "HEAD moved",
                                );
                                stat("merge-refused-untracked");

                                return;
                            }

                            const unmerged = g(repo, "diff", "--name-only", "--diff-filter=U")
                                .split("\n")
                                .filter((f) => f !== "");

                            check(
                                unmerged.length > 0,
                                "merge-unclear",
                                `merge failed with no conflict: ${m.out}`,
                            );
                            g(repo, "merge", "--abort");
                            check(
                                g(repo, "rev-parse", "HEAD") === head,
                                "merge-abort",
                                "HEAD moved after abort",
                            );
                            check(
                                g(repo, "status", "--porcelain", "-uno") === "",
                                "merge-abort-state",
                                "main not clean after abort",
                            );
                            stat("merge-conflict");
                        }

                        return;
                    }

                    case "packRefs":
                        gTry(repo, "pack-refs", "--all");
                        stat("packRefs");

                        return;
                }
            };

            const results = await Promise.allSettled(round.map((a) => run(a)));

            for (const r of results) {
                if (r.status === "rejected") {
                    throw r.reason;
                }
            }

            for (const r of await Promise.allSettled(pending)) {
                if (r.status === "rejected") {
                    throw r.reason;
                }
            }

            // Main: Pocket's actions change nothing there.
            if (!touchesMain) {
                check(
                    mainState(repo) === mainBefore,
                    "main-modified",
                    `round ${String(roundIndex)}: ${mainBefore} -> ${mainState(repo)}`,
                );
            }

            expectedMain = mainState(repo);
            void expectedMain;

            // Records and git agree.
            const list = worktreeList(repo).filter((w) => w.path !== repo);
            const paths = live.map((l) => l.w.path);

            check(new Set(paths).size === paths.length, "path-dup", paths.join(","));
            check(
                new Set(live.map((l) => l.w.branch)).size === live.length,
                "branch-dup",
                live.map((l) => l.w.branch).join(","),
            );
            check(
                list.every((w) => !w.prunable),
                "prunable",
                JSON.stringify(list),
            );
            check(
                JSON.stringify(list.map((w) => w.path).sort()) ===
                    JSON.stringify([...paths].sort()),
                "list-vs-live",
                `git ${list.map((w) => w.path).join(",")} live ${paths.join(",")}`,
            );

            for (const l of live) {
                check(existsSync(l.w.path), "live-missing", l.w.path);
                check(
                    list.find((w) => w.path === l.w.path)?.branch === l.w.branch ||
                        gTry(l.w.path, "symbolic-ref", "-q", "HEAD").out === "",
                    "live-branch",
                    `${l.w.path} not on ${l.w.branch}`,
                );
            }

            const all = branches(repo);
            const known = new Set([
                ...live.map((l) => l.w.branch),
                ...removed.map((w) => w.branch),
            ]);

            check(
                all.every((b) => known.has(b)),
                "orphan-branch",
                all.filter((b) => !known.has(b)).join(","),
            );

            for (const w of discarded) {
                check(!existsSync(w.path), "discard-folder", w.path);
            }

            for (const w of removed) {
                check(!existsSync(w.path), "remove-folder", w.path);
                check(
                    all.includes(w.branch),
                    "remove-branch",
                    `removed ${w.branch} lost its branch`,
                );
            }

            const folders = existsSync(out) ? readdirSync(out) : [];

            check(
                folders.length === live.length,
                "orphan-folder",
                `${folders.join(",")} vs ${live.map((l) => l.w.path).join(",")}`,
            );
        }
    } finally {
        try {
            chmodSync(join(repo, "unreadable.txt"), 0o644);
        } catch {
            // Not there.
        }

        rmSync(base, { recursive: true, force: true });
    }
}
