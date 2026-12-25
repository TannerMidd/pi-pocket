/**
 * Saves what a worktree holds and no branch has, before the worktree goes. Changed, untracked, and staged files, and
 * commits of a detached HEAD, go into one commit under `refs/pocket/saved/`, on top of HEAD; no branch, no file, and not
 * the worktree's own index changes. `settleReleasedBranch` puts it on the branch once the folder is gone. Files that git
 * ignores are not saved, and neither are env files that nobody committed: they can hold secrets. The same content gives
 * the same answer, so a second save tells whether anything changed since the first.
 */
import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { access, copyFile, readdir, readFile, rm, utimes } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { folders } from "./folders.ts";
import { git, type GitOptions } from "./git.ts";

/** A large file is saved as any other, so it takes its size again in the repository; a save that takes longer fails. */
const SAVE_TIMEOUT_MS = 10 * 60 * 1000;
/** For what a clone inside the worktree gets from its remote. */
const REMOTE_TIMEOUT_MS = 60_000;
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

/** Go through each folder from `start` on, but follow no link. Throws for a folder that cannot be read. */
async function walk(
    folder: string,
    start: string,
    signal: AbortSignal | undefined,
    /** Gives whether to go into this folder of `path`. */
    visit: (path: string, entries: Dirent[]) => (name: string) => boolean,
): Promise<void> {
    const waiting = [start];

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

        const enter = visit(path, entries);

        for (const entry of entries) {
            if (entry.isDirectory() && enter(entry.name)) {
                waiting.push(path === "" ? entry.name : `${path}/${entry.name}`);
            }
        }
    }
}

type Survey = {
    /** The repositories inside it, and which of them are bare. */
    repositories: string[];
    bare: Set<string>;
    /** The `node_modules` folders, and the repositories in each: those count only when git does not ignore the folder. */
    packages: Map<string, string[]>;
};

/** Look through the worktree, ignored folders too: git skips those. */
async function survey(folder: string, signal?: AbortSignal): Promise<Survey> {
    const found: Survey = { repositories: [], bare: new Set(), packages: new Map() };

    await walk(folder, "", signal, (path, entries) => {
        const has = (name: string) => entries.some((entry) => entry.name === name);
        const [packages] = /^(?:.*?\/)?node_modules(?=\/|$)/.exec(path) ?? [];

        if (packages !== undefined) {
            const inside = found.packages.get(packages) ?? [];

            found.packages.set(packages, inside);

            if (has(".git")) {
                inside.push(path);
            }
        } else if (path !== "" && has(".git")) {
            found.repositories.push(path);
        } else if (path !== "" && has("HEAD") && has("objects") && has("refs")) {
            found.repositories.push(path);
            found.bare.add(path);

            return () => false;
        }

        return (name) => name !== ".git";
    });
    found.repositories.sort();

    return found;
}

/** The worktree at `from` is gone, and the repository at `to` has its commits: for clones that were made from it. */
type MovedRemote = { from: string; to: string };

/**
 * What the remotes of a repository have now, as arguments that take it out of a list of commits: its remote-tracking refs
 * can be old. It gets refs of its own for that. A remote that does not answer soon, or asks for a password, has nothing.
 */
async function fetchNow(
    folder: string,
    place: string,
    signal?: AbortSignal,
    moved?: MovedRemote,
): Promise<string[]> {
    const names = await git(folder, [place, "remote"], { safeReadOnly: true, signal });
    const ssh = await git(folder, [place, "config", "core.sshCommand"], {
        safeReadOnly: true,
        allowExit: [1],
        signal,
    });
    const env: Record<string, string> = {
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "true",
        SSH_ASKPASS_REQUIRE: "never",
        GCM_INTERACTIVE: "never",
        ...(ssh === "" && process.env["GIT_SSH_COMMAND"] === undefined
            ? { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }
            : {}),
    };
    const have: string[] = [];

    for (const [at, name] of names.split("\n").entries()) {
        if (name === "") {
            continue;
        }

        const refs = `refs/pocket-now/${String(at)}/`;
        const fetched = await git(
            folder,
            [
                place,
                "-c",
                "core.hooksPath=/dev/null",
                ...(moved === undefined ? [] : ["-c", `url.${moved.to}.insteadOf=${moved.from}`]),
                "fetch",
                "--quiet",
                "--prune",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-write-fetch-head",
                "--no-auto-maintenance",
                "--",
                name,
                `+refs/heads/*:${refs}*`,
            ],
            { env, timeoutMs: REMOTE_TIMEOUT_MS, signal },
        ).then(
            () => true,
            () => false,
        );

        if (fetched) {
            have.push(`--glob=${refs}*`);
        }
    }

    signal?.throwIfAborted();

    return have.length === 0 ? [] : ["--not", ...have];
}

/**
 * Whether a repository inside `goes`, the folder that goes, holds only what its own remote has too, whatever its settings
 * hide, and no worktree outside `goes` needs it. `was`: where that folder was before.
 */
async function nestedIsSafe(
    folder: string,
    bare: boolean,
    goes: string,
    signal?: AbortSignal,
    { moved, was }: { moved?: MovedRemote; was?: string } = {},
): Promise<boolean> {
    try {
        const place = bare ? "--git-dir=." : "--work-tree=.";
        // `--work-tree`: a submodule's own setting names the folder where the worktree was before it moved.
        const run = (...args: string[]) =>
            git(folder, [place, "-c", "core.untrackedCache=false", ...args], {
                safeReadOnly: true,
                signal,
                timeoutMs: SAVE_TIMEOUT_MS,
                maxBuffer: MAX_LIST_BYTES,
            });
        const status = [
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ];

        if (
            (!bare && (await run(...status)) !== "") ||
            (await run("for-each-ref", "refs/stash")) !== ""
        ) {
            return false;
        }

        // A rebase or merge that stopped has the changes from before it here.
        const aside = await run("rev-parse", ...AUTOSTASH.flatMap((name) => ["--git-path", name]));

        const stopped = aside
            .split("\n")
            .filter((path) => path !== "")
            .map((path) => resolve(folder, path));

        if ((await present(folder, stopped)).length > 0) {
            return false;
        }

        // Only branches and HEAD are work: a tag alone is none. A new repository has no HEAD commit yet.
        const heads = await run("for-each-ref", "--count=1", "--format=%(refname)", "refs/heads");
        const head = await git(folder, [place, "rev-parse", "-q", "--verify", "HEAD"], {
            safeReadOnly: true,
            allowExit: [1],
            signal,
        });
        const trees = (await run("worktree", "list", "--porcelain", "-z")).split("\0");

        if ((await outsideTree(folder, place, goes, trees, was)) !== undefined) {
            return false;
        }

        const tips = [
            ...(heads === "" ? [] : ["--branches"]),
            ...(head === "" ? [] : ["HEAD"]),
            // Those of its other worktrees, which can be on no branch.
            ...trees.flatMap((line) => /^HEAD ([0-9a-f]*[1-9a-f][0-9a-f]*)$/.exec(line)?.[1] ?? []),
        ];

        return (
            (bare ||
                (
                    await present(
                        folder,
                        lines(await run("ls-files", "-v", "-z"))
                            .filter((line) => /^[a-zS] /.test(line))
                            .map((line) => join(folder, line.slice(2))),
                    )
                ).length === 0) &&
            (tips.length === 0 ||
                ((await run("rev-list", "--max-count=1", ...tips, "--not", "--remotes")) === "" &&
                    (await run(
                        "rev-list",
                        "--max-count=1",
                        ...tips,
                        ...(await fetchNow(folder, place, signal, moved)),
                    )) === ""))
        );
    } catch {
        return false;
    }
}

/** The worktree outside `goes` whose main repository is this one, itself in `goes`. Throws when a path does not answer. */
async function outsideTree(
    folder: string,
    place: string,
    goes: string,
    trees: string[],
    was = goes,
): Promise<string | undefined> {
    const real = async (path: string) => (await folders.read(path, "leads", [path]))[0]!;
    const inside = await Promise.all([goes, was].map(real));
    const isInside = (path: string) =>
        inside.some((each) => path === each || path.startsWith(each + sep));
    const common = (
        await git(folder, [place, "rev-parse", "--git-common-dir"], { safeReadOnly: true })
    ).trim();

    // The data of a worktree of a repository elsewhere stays there.
    if (!isInside(await real(resolve(folder, common)))) {
        return undefined;
    }

    for (const line of trees) {
        const path = line.startsWith("worktree ") ? line.slice("worktree ".length) : undefined;

        if (path !== undefined && !isInside(await real(resolve(path)))) {
            return path;
        }
    }

    return undefined;
}

async function scratchRepositories(
    folder: string,
    signal?: AbortSignal,
): Promise<{ paths: string[]; bare: Set<string> }> {
    const { repositories, bare, packages } = await survey(folder, signal);
    // The survey is of what is inside a folder: a worker can have made this one a repository too.
    const names = await readdir(folder);

    if (names.includes(".git")) {
        repositories.unshift("");
    } else if (["HEAD", "objects", "refs"].every((name) => names.includes(name))) {
        repositories.unshift("");
        bare.add("");
    }

    return { paths: [...repositories, ...[...packages.values()].flat()], bare };
}

/** A worktree outside the scratch folder that needs a repository in it, and breaks without. */
export async function neededElsewhere(
    folder: string,
    signal?: AbortSignal,
): Promise<string | undefined> {
    const { paths, bare } = await scratchRepositories(folder, signal);

    for (const path of paths) {
        const place = bare.has(path) ? "--git-dir=." : "--work-tree=.";
        const at = join(folder, path);
        const list = await git(at, [place, "worktree", "list", "--porcelain", "-z"], {
            safeReadOnly: true,
            signal,
        });
        const outside = await outsideTree(at, place, folder, list.split("\0"));

        if (outside !== undefined) {
            return outside;
        }
    }

    return undefined;
}

/** The repositories inside a scratch folder that hold work which their remotes do not have. */
export async function unsafeRepositories(
    folder: string,
    signal?: AbortSignal,
    moved?: MovedRemote,
): Promise<string[]> {
    const { paths, bare } = await scratchRepositories(folder, signal);
    const unsafe: string[] = [];

    for (const path of paths) {
        if (!(await nestedIsSafe(join(folder, path), bare.has(path), folder, signal, { moved }))) {
            unsafe.push(path);
        }
    }

    return unsafe;
}

/** Whether git has no file of `path` in the repository at `folder`. */
export const isUntracked = async (folder: string, path: string, signal?: AbortSignal) =>
    (await git(folder, ["ls-files", "--", path], { safeReadOnly: true, signal })) === "";

/** What git ignores in the repository at `folder`: whole folders where it can. No tracked file is in it. */
export async function ignoredIn(folder: string, signal?: AbortSignal): Promise<string[]> {
    return lines(
        await git(
            folder,
            ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
            { safeReadOnly: true, timeoutMs: SAVE_TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES, signal },
        ),
    ).map((path) => join(folder, path.replace(/\/$/, "")));
}

/** Throws why the worktree at `folder` (before: `was`) cannot be saved, as far as a look tells. Writes nothing. */
export async function requireSavable(
    folder: string,
    signal?: AbortSignal,
    was?: string,
): Promise<Survey> {
    const found = await survey(folder, signal);

    for (const [path, repositories] of found.packages) {
        if (repositories.length === 0) {
            continue;
        }

        const ignored = await git(folder, ["check-ignore", `./${path}`], {
            safeReadOnly: true,
            // It refuses the setting that `git` gives.
            env: { GIT_LITERAL_PATHSPECS: "0" },
            allowExit: [1],
            signal,
        }).catch(() => "");

        // Git would take no work of a repository in it.
        if (ignored === "") {
            found.repositories.push(...repositories);
        }
    }

    for (const path of found.repositories) {
        if (
            !(await nestedIsSafe(join(folder, path), found.bare.has(path), folder, signal, { was }))
        ) {
            throw new Error(
                `the Git repository inside it at ${path} has work that is on no remote, or its remote does not answer, or a worktree somewhere else needs it, and this repository cannot save it`,
            );
        }
    }

    return found;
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
        /** Where the folder was before a removal moved it. */
        was?: string;
        /** What an earlier save has, when a removal began after it: files that are gone since are no change. */
        earlier?: readonly string[];
        signal?: AbortSignal;
    },
): Promise<SavedWork> {
    const { branch, wtAdmin, at, was, earlier = [], signal } = options;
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

        await rm(written, { recursive: true, force: true });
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
        const { repositories } = await requireSavable(folder, signal, was);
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

        await copyFile(join(wtAdmin, "index"), stagedIndex);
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

        const submodules = lines(await run(["ls-files", "-s", "-z"]))
            .filter((line) => line.startsWith("160000 "))
            .map((line) => line.slice(line.indexOf("\t") + 1))
            .filter((path) => repositories.includes(path));

        for (const path of submodules) {
            const at = await git(join(folder, path), ["--work-tree=.", "rev-parse", "HEAD"], {
                safeReadOnly: true,
            });

            await run(["update-index", "--cacheinfo", `160000,${at.trim()},${path}`]);
        }

        await updateIndex("--force-remove", [
            ...new Set(lines(await run(["ls-files", "-z"])).filter(isPrivate)),
        ]);

        const untracked = lines(await run(["ls-files", "--others", "--exclude-standard", "-z"]));
        const env = untracked.filter(isPrivate);
        const left = [...submodules, ...env];

        // Git can add no repository that has no commit. One with files stopped the save already.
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
            await rm(file, { force: true });
            await rm(`${file}.lock`, { force: true });
        }

        await rm(written, { recursive: true, force: true });
    }
}
