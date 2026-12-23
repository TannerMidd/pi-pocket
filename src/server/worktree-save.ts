/**
 * Saves what a worktree holds and no branch has, before the worktree goes. Changed, untracked, and staged files, and
 * commits of a detached HEAD, go into one commit under `refs/pocket/saved/`, on top of HEAD; no branch, no file, and not
 * the worktree's own index changes. Env files that git does not track never go into git: they are copied to
 * `saved-env/` in the data folder for 30 days. Other files that git ignores are not saved. The same content gives the
 * same answer, so a second save tells whether anything changed since the first.
 */
import { createHash } from "node:crypto";
import {
    chmodSync,
    constants,
    copyFileSync,
    type Dirent,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { access, open, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { git, type GitOptions } from "./git.ts";
import { isEnvFile } from "./secrets.ts";

/** A large file is saved as any other, so it takes its size again in the repository; a save that takes longer fails. */
const SAVE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_LIST_BYTES = 512 * 1024 * 1024;
/** The files in the git folder that name the work that a rebase or merge put aside. */
const AUTOSTASH = ["rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH"];
const ENV_FOLDER = "saved-env";
const KEEP_ENV_MS = 30 * 24 * 60 * 60 * 1000;

export type SavedWork = {
    /** The refs of what no branch has: the files and commits, and the work that a stopped rebase or merge put aside. */
    refs: string[];
    /** The folder of the env files, from the data folder. */
    env?: string;
    /** The files as they were before the save read them (`filesOf`). */
    files: string;
};

const isThere = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const lines = (output: string) => output.split("\0").filter((line) => line !== "");

/** Git gets none of these from here, unless it tracks them already. */
const isEnv = (name: string) => isEnvFile(name) || /^\.env/i.test(name);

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
    envFiles: string[];
    /** The `node_modules` folders, and the repositories in each: those count only when git does not ignore the folder. */
    packages: Map<string, string[]>;
};

/** Look through the worktree, ignored folders too: git skips those. */
async function survey(folder: string, signal?: AbortSignal): Promise<Survey> {
    const found: Survey = { repositories: [], bare: new Set(), envFiles: [], packages: new Map() };

    await walk(folder, "", signal, (path, entries) => {
        const inner = (name: string) => (path === "" ? name : `${path}/${name}`);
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

        for (const entry of entries) {
            if (entry.isFile() && isEnv(entry.name)) {
                found.envFiles.push(inner(entry.name));
            }
        }

        return (name) => name !== ".git";
    });
    found.repositories.sort();
    found.envFiles.sort();

    return found;
}

/** Whether a repository inside the worktree holds only what its own remote has too, whatever its settings hide. */
async function nestedIsSafe(folder: string, bare: boolean, signal?: AbortSignal): Promise<boolean> {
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

        if (aside.split("\n").some((path) => path !== "" && isThere(resolve(folder, path)))) {
            return false;
        }

        // Only branches and HEAD are work: a tag alone is none. A new repository has no HEAD commit yet.
        const heads = await run("for-each-ref", "--count=1", "--format=%(refname)", "refs/heads");
        const head = await git(folder, [place, "rev-parse", "-q", "--verify", "HEAD"], {
            safeReadOnly: true,
            allowExit: [1],
            signal,
        });
        const tips = [...(heads === "" ? [] : ["--branches"]), ...(head === "" ? [] : ["HEAD"])];

        return (
            (bare ||
                !lines(await run("ls-files", "-v", "-z")).some(
                    (line) => /^[a-zS] /.test(line) && isThere(join(folder, line.slice(2))),
                )) &&
            (tips.length === 0 ||
                (await run("rev-list", "--max-count=1", ...tips, "--not", "--remotes")) === "")
        );
    } catch {
        return false;
    }
}

/** Throws why the worktree at `folder` cannot be saved, as far as a look tells. Writes nothing. */
export async function requireSavable(folder: string, signal?: AbortSignal): Promise<Survey> {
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
        if (!(await nestedIsSafe(join(folder, path), found.bare.has(path), signal))) {
            throw new Error(
                `the Git repository inside it at ${path} has work that is on no remote, and this repository cannot save it`,
            );
        }
    }

    return found;
}

/**
 * The files that a save takes, with their size and times: something wrote to them when this changes. Without `envFiles`
 * it looks through the worktree again, and throws when a repository inside it has work now (`requireSavable`).
 */
export async function filesOf(
    folder: string,
    envFiles: readonly string[] | undefined,
    signal?: AbortSignal,
): Promise<string> {
    const env = envFiles ?? (await requireSavable(folder, signal)).envFiles;
    const listed = await git(
        folder,
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { safeReadOnly: true, timeoutMs: SAVE_TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES, signal },
    );
    const hash = createHash("sha256");

    for (const path of [...new Set([...lines(listed), ...env])].sort()) {
        const info = lstatSync(join(folder, path), { throwIfNoEntry: false });

        // The size and time of a folder (a repository) say nothing of what is in it.
        hash.update(
            JSON.stringify([
                path,
                info?.mode,
                ...(info?.isDirectory() === true
                    ? []
                    : [info?.ino, info?.size, info?.mtimeMs, info?.ctimeMs]),
            ]),
        );
    }

    return hash.digest("hex");
}

/** A regular file's content, or undefined for anything else. Throws when it cannot be read. */
async function readRegular(path: string): Promise<Buffer | undefined> {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));

    try {
        return (await file.stat()).isFile() ? await file.readFile() : undefined;
    } finally {
        await file.close();
    }
}

/** Delete the copies of env files that are older than 30 days. */
export function pruneSavedEnv(dataDir: string): void {
    const root = join(dataDir, ENV_FOLDER);

    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
        return;
    }

    for (const name of readdirSync(root)) {
        const folder = join(root, name);

        if (Date.now() - lstatSync(folder).mtimeMs > KEEP_ENV_MS) {
            rmSync(folder, { recursive: true, force: true });
        }
    }
}

/** Copy the env files that the source checkout does not have, or has otherwise. Only the owner of the data can read them. */
async function saveEnvFiles(
    folder: string,
    paths: string[],
    source: string,
    target: { dataDir: string; name: string },
): Promise<string | undefined> {
    const root = await git(source, ["rev-parse", "--show-toplevel"], { safeReadOnly: true }).then(
        (output) => output.replace(/\r?\n$/, ""),
        () => undefined,
    );
    const env = join(ENV_FOLDER, target.name);
    const to = join(target.dataDir, env);
    let copied = false;

    for (const path of paths) {
        const content = await readRegular(join(folder, path));
        const original =
            root === undefined
                ? undefined
                : await readRegular(join(root, path)).catch(() => undefined);

        if (content === undefined || original?.equals(content) === true) {
            continue;
        }

        const file = join(to, path);

        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, content, { mode: 0o600 });
        chmodSync(file, 0o600);
        copied = true;
    }

    if (!copied) {
        return undefined;
    }

    // The 30 days count from the last save.
    utimesSync(to, new Date(), new Date());

    return env;
}

/** Save the worktree at `folder`. Throws when anything cannot be read or saved. */
export async function saveWorktree(
    folder: string,
    options: {
        branch: string;
        wtAdmin: string;
        /** The folder the worktree was made from. */
        source: string;
        at: number;
        /** Where the env files go. */
        env: { dataDir: string; name: string };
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
        const filtered = attributes.filter(
            (path, at) =>
                at % 3 === 0 &&
                path !== "" &&
                attributes[at + 2] !== "unspecified" &&
                attributes[at + 2] !== "unset" &&
                isThere(join(folder, path)),
        );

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

            if (!isThere(back) || (await raw([back]))[0] !== blob) {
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
        const { repositories, envFiles } = await requireSavable(folder, signal);
        const files = await filesOf(folder, envFiles, signal);
        const saved: SavedWork = { refs: [], files };

        const keep = async (commitId: string) => {
            const ref = `refs/pocket/saved/${branch.replace(/^pocket\//, "")}-${commitId.slice(0, 10)}`;

            await run(["update-ref", ref, commitId]);
            saved.refs.push(ref);
        };

        // A rebase or merge that stopped has the changes from before it only here.
        for (const name of AUTOSTASH) {
            const file = join(wtAdmin, name);

            if (isThere(file)) {
                await keep(readFileSync(file, "utf8").trim());
            }
        }

        // What is staged may be on the disk no more. A file in conflict has no staged version of its own.
        const staged = { env: { GIT_INDEX_FILE: stagedIndex } };

        copyFileSync(join(wtAdmin, "index"), stagedIndex);
        await updateIndex(
            "--force-remove",
            [
                ...new Set(
                    lines(await run(["ls-files", "-u", "-z"], staged)).map((line) =>
                        line.slice(line.indexOf("\t") + 1),
                    ),
                ),
            ],
            staged,
        );
        const stagedTree = (await run(["write-tree"], staged)).trim();

        // A copy of the index keeps files that were staged by force. Its old time makes git read each file again.
        copyFileSync(join(wtAdmin, "index"), index);
        utimesSync(index, 1, 1);

        // A file marked assume-unchanged or skip-worktree hides its changes. One that a sparse checkout left out stays so.
        const flagged = lines(await run(["ls-files", "-v", "-z"]))
            .filter((line) => /^[a-zS] /.test(line))
            .map((line) => line.slice(2))
            .filter((path) => isThere(join(folder, path)));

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

        const tracked = new Set(lines(await run(["ls-files", "-z"])));
        const untracked = lines(await run(["ls-files", "--others", "--exclude-standard", "-z"]));
        const untrackedEnv = untracked.filter(
            (path) => isEnv(basename(path)) && lstatSync(join(folder, path)).isFile(),
        );
        const env = [
            ...new Set([...envFiles.filter((path) => !tracked.has(path)), ...untrackedEnv]),
        ].sort();
        const left = [...submodules, ...untrackedEnv];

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
        const envFolder = await saveEnvFiles(folder, env, options.source, options.env);

        if (envFolder !== undefined) {
            saved.env = envFolder;
        }

        const tree = (await run(["write-tree"])).trim();
        const head = (await run(["rev-parse", "--verify", "HEAD"])).trim();
        const headTree = (await run(["rev-parse", "HEAD^{tree}"])).trim();
        const parents = [head];
        const isKept = async (...refs: string[]) =>
            (await run(["for-each-ref", "--count=1", `--contains=${head}`, ...refs])) !== "";
        const branches = ["refs/heads", "refs/tags", "refs/remotes"];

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
                (await isKept(...branches, "refs/pocket/saved"))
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
