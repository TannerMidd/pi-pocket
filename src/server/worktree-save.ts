/**
 * Saves what a worktree holds and no branch has, before the worktree goes. Changed, untracked, and staged files, and
 * commits of a detached HEAD, go into one commit under `refs/pocket/saved/`, on top of HEAD; no branch, no file, and not
 * the worktree's own index changes. `settleReleasedBranch` puts it on the branch once the folder is gone. Files that git
 * ignores are not saved, and neither are env files that nobody committed: they can hold secrets. The same content gives
 * the same answer, so a second save tells whether anything changed since the first.
 */
import { createHash } from "node:crypto";
import { constants, copyFileSync, rmSync } from "node:fs";
import { access, copyFile, readdir, readFile, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { folders } from "./folders.ts";
import { git, type GitOptions } from "./git.ts";

/** A large file is saved as any other, so it takes its size again in the repository; a save that takes longer fails. */
const SAVE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_LIST_BYTES = 512 * 1024 * 1024;
/** The files in the git folder that name the work that a rebase or merge put aside. */
const AUTOSTASH = ["rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH"];

export type SavedWork = {
    /** The refs of what no branch has: the files and commits, and the work that a stopped rebase or merge put aside. */
    refs: string[];
    /** Whether env files that nobody committed, and that git does not ignore, are left out. */
    envLeft?: true;
    /** The files as they were before the save read them (`filesOf`). */
    files: string;
};

/** The ones of these paths that are there. */
async function present(folder: string, paths: string[]): Promise<string[]> {
    const there = await folders.read(folder, "present", paths);

    return paths.filter((_, at) => there[at]);
}

const lines = (output: string) => output.split("\0").filter((line) => line !== "");

/**
 * Git gets none of these from here, unless a commit has them already. An exact list, with the names that `isEnvFile` knows
 * from use: any other name is a file to save.
 */
const ENV_NAME =
    /^(?:\.env(?:rc|(?:\.(?:local|development|production|test|staging))?(?:\.local)?)|\.plane\.env|prod\.env)$/;
const isEnv = (path: string) => ENV_NAME.test(basename(path));

/**
 * Throws why the worktree at `folder` cannot be saved, as far as a look tells: a folder in it, ignored or not, that cannot
 * be read. Follows no link and writes nothing. A repository inside it holds nothing back. Gives the folders in it with a
 * `.git` file, the deepest last.
 */
export async function requireSavable(folder: string, signal?: AbortSignal): Promise<string[]> {
    const waiting = [""];
    const pointers: string[] = [];

    for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
        signal?.throwIfAborted();
        const dir = join(folder, path);
        let entries;

        try {
            await access(dir, constants.R_OK | constants.X_OK);
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            throw new Error(`the folder ${path === "" ? "itself" : path} cannot be read`);
        }

        for (const entry of entries) {
            if (entry.isDirectory() && entry.name !== ".git") {
                waiting.push(path === "" ? entry.name : `${path}/${entry.name}`);
            } else if (path !== "" && entry.isFile() && entry.name === ".git") {
                pointers.push(path);
            }
        }
    }

    return pointers;
}

/** The files that a save takes, with their size and times: something wrote to them when this changes. */
export async function filesOf(folder: string, signal?: AbortSignal): Promise<string> {
    const listed = await git(
        folder,
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { safeReadOnly: true, timeoutMs: SAVE_TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES, signal },
    );
    const hash = createHash("sha256");

    // The size and time of a folder (a repository) say nothing of what is in it.
    for (const mark of await folders.read(
        folder,
        "fileMarks",
        folder,
        [...new Set(lines(listed))].sort(),
    )) {
        hash.update(JSON.stringify(mark));
    }

    return hash.digest("hex");
}

/** The branches that surely keep the commits of the worktree: its own, and the one that it is on, if Pi Pocket did not make it. */
async function branchesOf(folder: string, branch: string, signal?: AbortSignal): Promise<string[]> {
    const own = `refs/heads/${branch}`;
    const on = await git(folder, ["symbolic-ref", "-q", "HEAD"], {
        safeReadOnly: true,
        allowExit: [1],
        signal,
    });

    return /^refs\/heads\/(?!pocket\/)/.test(on) ? [own, on.trim()] : [own];
}

/** Throws unless git can read back all that the worktree at `folder` has: its commits on its branch or in `refs`, and `refs`. */
export async function requireSaved(
    folder: string,
    branch: string,
    refs: readonly string[],
    signal?: AbortSignal,
): Promise<void> {
    const options = { safeReadOnly: true, timeoutMs: SAVE_TIMEOUT_MS, signal };
    const holders = [...(await branchesOf(folder, branch, signal)), ...refs];
    const holder = await git(
        folder,
        ["for-each-ref", "--count=1", "--contains=HEAD", ...holders],
        options,
    );

    if (holder === "") {
        throw new Error("its commits are on no branch");
    }

    if (refs.length > 0) {
        await git(folder, ["rev-list", "--objects", "--quiet", ...refs, "--not", "HEAD"], options);
    }
}

/** Save the worktree at `folder`. Throws when anything cannot be read or saved. */
export async function saveWorktree(
    folder: string,
    options: {
        branch: string;
        wtAdmin: string;
        at: number;
        /** What an earlier save has, when a removal began after it: files that are gone since are no change. */
        earlier?: readonly string[];
        signal?: AbortSignal;
    },
): Promise<SavedWork> {
    const { branch, wtAdmin, at, earlier = [], signal } = options;
    const index = join(wtAdmin, "pocket-save-index");
    const stagedIndex = join(wtAdmin, "pocket-save-staged");
    const written = join(wtAdmin, "pocket-save-files");
    const date = `${String(Math.floor(at / 1000))} +0000`;
    const settings = [
        "core.hooksPath=/dev/null",
        "core.sparseCheckout=false",
        "core.ignoreStat=false",
        "core.untrackedCache=false",
        "core.safecrlf=false",
        "add.ignoreErrors=false",
    ].flatMap((setting) => ["-c", setting]);
    const run = (args: string[], more: GitOptions = {}) =>
        git(folder, [...settings, ...args], {
            timeoutMs: SAVE_TIMEOUT_MS,
            maxBuffer: MAX_LIST_BYTES,
            signal,
            ...more,
            env: {
                GIT_INDEX_FILE: index,
                GIT_AUTHOR_NAME: "Pi Pocket",
                GIT_AUTHOR_EMAIL: "pi-pocket@localhost",
                GIT_AUTHOR_DATE: date,
                GIT_COMMITTER_NAME: "Pi Pocket",
                GIT_COMMITTER_EMAIL: "pi-pocket@localhost",
                GIT_COMMITTER_DATE: date,
                ...more.env,
            },
        });
    const updateIndex = (option: string, paths: string[], more: GitOptions = {}) =>
        paths.length === 0
            ? undefined
            : run(["update-index", option, "-z", "--stdin"], {
                  ...more,
                  input: `${paths.join("\0")}\0`,
              });
    const commit = async (tree: string, parents: string[], message: string) =>
        (
            await run([
                "commit-tree",
                tree,
                ...parents.flatMap((parent) => ["-p", parent]),
                "-m",
                `${message}\n\nPi Pocket saved it before it removed the worktree.`,
            ])
        ).trim();

    /**
     * A filter of the repository can take lines out of a file before git gets it (the output of a notebook). Where git
     * would write another file back than the one on the disk, the save gets the file from the disk.
     */
    const addRawFiles = async () => {
        const entries = new Map(
            lines(await run(["ls-files", "-s", "-z"]))
                .filter((line) => line.startsWith("100"))
                .map((line) => [
                    line.slice(line.indexOf("\t") + 1),
                    { mode: line.slice(0, 6), blob: line.split(" ")[1]! },
                ]),
        );

        if (entries.size === 0) {
            return;
        }

        // Path, attribute, and value, again and again.
        const attributes = (
            await run(["check-attr", "-z", "--stdin", "filter"], {
                input: `${[...entries.keys()].join("\0")}\0`,
            })
        ).split("\0");
        const named = attributes.filter(
            (path, at) =>
                at % 3 === 0 &&
                path !== "" &&
                attributes[at + 2] !== "unspecified" &&
                attributes[at + 2] !== "unset",
        );
        const there = await folders.read(
            folder,
            "present",
            named.map((path) => join(folder, path)),
        );
        const filtered = named.filter((_, at) => there[at]);

        // One path on each line.
        if (filtered.some((path) => path.includes("\n") || path.startsWith('"'))) {
            throw new Error("a file with a git filter has a name that cannot be saved");
        }

        const raw = async (paths: string[], ...more: string[]) =>
            (
                await run(["hash-object", "--no-filters", "--stdin-paths", ...more], {
                    input: paths.map((path) => `${path}\n`).join(""),
                })
            )
                .trim()
                .split("\n");
        const blobs = await raw(filtered);
        const changed = filtered.filter((path, at) => blobs[at] !== entries.get(path)!.blob);

        if (changed.length === 0) {
            return;
        }

        rmSync(written, { recursive: true, force: true });
        await run(["checkout-index", "-f", "-z", "--stdin", `--prefix=${written}/`], {
            input: `${changed.join("\0")}\0`,
        });

        for (const path of changed) {
            const blob = blobs[filtered.indexOf(path)]!;
            const back = join(written, path);

            if ((await present(folder, [back])).length === 0 || (await raw([back]))[0] !== blob) {
                await raw([path], "-w");
                await run([
                    "update-index",
                    "--cacheinfo",
                    `${entries.get(path)!.mode},${blob},${path}`,
                ]);
            }
        }
    };

    try {
        await requireSavable(folder, signal);
        const files = await filesOf(folder, signal);
        const saved: SavedWork = { refs: [], files };

        const keep = async (commitId: string) => {
            const ref = `refs/pocket/saved/${branch.replace(/^pocket\//, "")}-${commitId.slice(0, 10)}`;

            await run(["update-ref", ref, commitId]);
            saved.refs.push(ref);
        };

        // A rebase or merge that stopped has the changes from before it only here.
        for (const name of AUTOSTASH) {
            const file = join(wtAdmin, name);

            if ((await present(folder, [file])).length > 0) {
                await keep((await readFile(file, "utf8")).trim());
            }
        }

        const committed = new Set(lines(await run(["ls-tree", "-r", "-z", "--name-only", "HEAD"])));
        const isPrivate = (path: string) => isEnv(path) && !committed.has(path);

        // What is staged may be on the disk no more. A file in conflict has no staged version of its own.
        const staged = { env: { GIT_INDEX_FILE: stagedIndex } };

        copyFileSync(join(wtAdmin, "index"), stagedIndex);
        await updateIndex(
            "--force-remove",
            [
                ...new Set([
                    ...lines(await run(["ls-files", "-u", "-z"], staged)).map((line) =>
                        line.slice(line.indexOf("\t") + 1),
                    ),
                    ...lines(await run(["ls-files", "-z"], staged)).filter(isPrivate),
                ]),
            ],
            staged,
        );
        const stagedTree = (await run(["write-tree"], staged)).trim();

        // A copy of the index keeps files that were staged by force. Its old time makes git read each file again.
        await copyFile(join(wtAdmin, "index"), index);
        await utimes(index, 1, 1);

        // A file marked assume-unchanged or skip-worktree hides its changes. One that a sparse checkout left out stays so.
        const marked = lines(await run(["ls-files", "-v", "-z"]))
            .filter((line) => /^[a-zS] /.test(line))
            .map((line) => line.slice(2));
        const kept = await folders.read(
            folder,
            "present",
            marked.map((path) => join(folder, path)),
        );
        const flagged = marked.filter((_, at) => kept[at]);

        await updateIndex("--no-assume-unchanged", flagged);
        await updateIndex("--no-skip-worktree", flagged);

        const links = lines(await run(["ls-files", "-s", "-z"]))
            .filter((line) => line.startsWith("160000 "))
            .map((line) => line.slice(line.indexOf("\t") + 1));
        const cloned = await folders.read(
            folder,
            "present",
            links.map((path) => join(folder, path, ".git")),
        );
        const submodules = links.filter((_, at) => cloned[at]);

        for (const path of submodules) {
            const at = await git(
                join(folder, path),
                ["--work-tree=.", "rev-parse", "-q", "--verify", "HEAD"],
                { safeReadOnly: true, allowExit: [1, 128] },
            );

            if (at !== "") {
                await run(["update-index", "--cacheinfo", `160000,${at.trim()},${path}`]);
            }
        }

        await updateIndex("--force-remove", [
            ...new Set(lines(await run(["ls-files", "-z"])).filter(isPrivate)),
        ]);

        const untracked = lines(await run(["ls-files", "--others", "--exclude-standard", "-z"]));
        const env = untracked.filter(isPrivate);
        const left = [...submodules, ...env];

        // Git can add no repository that has no commit.
        for (const path of untracked.filter((each) => each.endsWith("/"))) {
            const inner = await git(join(folder, path), ["rev-parse", "-q", "--verify", "HEAD"], {
                safeReadOnly: true,
                allowExit: [1, 128],
            });

            if (inner === "") {
                left.push(path.slice(0, -1));
            }
        }

        // Git would look into a submodule here, and fail: its settings name the place from before the move.
        await run(["add", "-A", "--", ".", ...left.map((path) => `:(exclude,literal)${path}`)], {
            env: { GIT_LITERAL_PATHSPECS: "0" },
        });
        await addRawFiles();

        if (env.length > 0) {
            saved.envLeft = true;
        }

        const tree = (await run(["write-tree"])).trim();
        const head = (await run(["rev-parse", "--verify", "HEAD"])).trim();
        const headTree = (await run(["rev-parse", "HEAD^{tree}"])).trim();
        const parents = [head];
        const isKept = async (...refs: string[]) =>
            (await run(["for-each-ref", "--count=1", `--contains=${head}`, ...refs])) !== "";
        const branches = await branchesOf(folder, branch, signal);

        for (const ref of earlier) {
            const trees = await run([
                "log",
                "--no-walk",
                "--format=%T",
                ...(await run(["rev-list", "--parents", "--no-walk", ref])).trim().split(" "),
            ]);

            if (
                [...trees.split("\n"), headTree].includes(stagedTree) &&
                (await run(["diff-tree", "-r", "--name-only", "--diff-filter=d", ref, tree])) ===
                    "" &&
                (await isKept(...branches, ...earlier))
            ) {
                return saved;
            }
        }

        if (stagedTree !== headTree && stagedTree !== tree) {
            parents.push(await commit(stagedTree, [head], `Staged work of ${branch}`));
        }

        let commitId = head;

        if (tree !== headTree || parents.length > 1) {
            commitId = await commit(tree, parents, `Uncommitted work of ${branch}`);
        } else if (await isKept(...branches)) {
            return saved;
        }

        await keep(commitId);

        return saved;
    } finally {
        for (const file of [index, stagedIndex]) {
            rmSync(file, { force: true });
            rmSync(`${file}.lock`, { force: true });
        }

        rmSync(written, { recursive: true, force: true });
    }
}

/** A Git worktree inside another one: the path that its repository knows it by, and the git folder of that repository. */
export type InnerWorktree = { path: string; gitDir: string };

/**
 * Save each other Git worktree inside the one at `folder`, made as `name` beside it, as that one is saved, and put what
 * was saved on its branch. `again`: a removal began, so files may be gone.
 */
export async function saveInnerWorktrees(
    folder: string,
    options: { name: string; at: number; again: boolean; signal?: AbortSignal },
): Promise<InnerWorktree[]> {
    const { name, at, again, signal } = options;
    const [top] = await folders.read(folder, "reals", [folder]);
    const found: InnerWorktree[] = [];

    // The deepest first: the one around it then has its last commit.
    for (const inside of (await requireSavable(folder, signal)).reverse()) {
        const path = join(folder, inside);
        const look = { safeReadOnly: true, signal };
        const [wtAdmin = "", gitDir = ""] = (
            await git(
                path,
                ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
                { ...look, allowExit: [128] },
            )
        ).split("\n");

        // A submodule, or a repository that is gone.
        if (wtAdmin === gitDir) {
            continue;
        }

        const known = dirname(
            resolve(wtAdmin, (await readFile(join(wtAdmin, "gitdir"), "utf8")).trim()),
        );

        // A copy of a worktree's folder names the git folder of that one, and is none itself.
        if (known !== join(dirname(top!), name, inside)) {
            continue;
        }

        const on = (
            await git(path, ["symbolic-ref", "-q", "HEAD"], { ...look, allowExit: [1] })
        ).trim();
        const { refs } = await saveWorktree(path, {
            branch: on === "" ? basename(wtAdmin) : on.replace(/^refs\/heads\//, ""),
            wtAdmin,
            at,
            earlier: again && on !== "" ? [on] : [],
            signal,
        });
        const saved = refs.at(-1);

        if (on !== "" && saved !== undefined) {
            const head = (await git(path, ["rev-parse", "HEAD"], look)).trim();

            if ((await git(path, ["merge-base", head, saved], look)).trim() === head) {
                await git(path, ["update-ref", on, saved, head], { signal });
                await git(path, ["read-tree", saved], { signal });
            }
        }

        found.push({ path: known, gitDir });
    }

    return found;
}
