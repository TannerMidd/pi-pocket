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
    lstatSync,
    mkdirSync,
    readdirSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { access, open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { git, type GitOptions } from "./git.ts";
import { isEnvFile } from "./secrets.ts";

/** A large file is saved as any other, so it takes its size again in the repository; a save that takes longer fails. */
const SAVE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_LIST_BYTES = 512 * 1024 * 1024;
const ENV_FOLDER = "saved-env";
const KEEP_ENV_MS = 30 * 24 * 60 * 60 * 1000;

export type SavedWork = {
    /** The ref of the commit, when a branch did not have it all. */
    ref?: string;
    /** The folder of the env files, from the data folder. */
    env?: string;
    /** Changes with the content of the env files. */
    envHash?: string;
};

const isThere = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const lines = (output: string) => output.split("\0").filter((line) => line !== "");

/**
 * Walk the whole worktree, ignored folders too: git skips what it ignores, and only warns of a folder it cannot read.
 * Gives the repositories inside it and its env files, and throws for a folder that cannot be read. Follows no link.
 */
async function survey(
    folder: string,
    signal?: AbortSignal,
): Promise<{ repositories: string[]; envFiles: string[] }> {
    const repositories: string[] = [];
    const envFiles: string[] = [];
    const waiting = [{ path: "", inPackages: false }];

    for (let at = waiting.pop(); at !== undefined; at = waiting.pop()) {
        signal?.throwIfAborted();
        const { path, inPackages } = at;
        const dir = join(folder, path);
        let entries;

        try {
            await access(dir, constants.R_OK | constants.X_OK);
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            throw new Error(`the folder ${path === "" ? "itself" : path} cannot be read`);
        }

        for (const entry of entries) {
            const inner = path === "" ? entry.name : `${path}/${entry.name}`;

            if (entry.name === ".git") {
                if (path !== "") {
                    repositories.push(path);
                }
            } else if (entry.isDirectory()) {
                waiting.push({
                    path: inner,
                    inPackages: inPackages || entry.name === "node_modules",
                });
            } else if (entry.isFile() && !inPackages && isEnvFile(entry.name)) {
                envFiles.push(inner);
            }
        }
    }

    return { repositories: repositories.sort(), envFiles: envFiles.sort() };
}

/** Whether a repository inside the worktree holds only what its own remote has too, whatever its settings hide. */
async function nestedIsSafe(folder: string, signal?: AbortSignal): Promise<boolean> {
    try {
        // `--work-tree`: a submodule's own setting names the folder where the worktree was before it moved.
        const run = (...args: string[]) =>
            git(folder, ["--work-tree=.", "-c", "core.untrackedCache=false", ...args], {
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

        if ((await run(...status)) !== "" || (await run("for-each-ref", "refs/stash")) !== "") {
            return false;
        }

        // Only branches and HEAD are work: a tag alone is none. A new repository has no HEAD commit yet.
        const heads = await run("for-each-ref", "--count=1", "--format=%(refname)", "refs/heads");
        const head = await git(folder, ["--work-tree=.", "rev-parse", "-q", "--verify", "HEAD"], {
            safeReadOnly: true,
            allowExit: [1],
            signal,
        });
        const tips = [...(heads === "" ? [] : ["--branches"]), ...(head === "" ? [] : ["HEAD"])];

        return (
            !lines(await run("ls-files", "-v", "-z")).some(
                (line) => /^[a-zS] /.test(line) && isThere(join(folder, line.slice(2))),
            ) &&
            (tips.length === 0 ||
                (await run("rev-list", "--max-count=1", ...tips, "--not", "--remotes")) === "")
        );
    } catch {
        return false;
    }
}

/** Throws why the worktree at `folder` cannot be saved, as far as a look tells. Writes nothing. */
export async function requireSavable(
    folder: string,
    signal?: AbortSignal,
): ReturnType<typeof survey> {
    const found = await survey(folder, signal);

    for (const path of found.repositories) {
        if (!(await nestedIsSafe(join(folder, path), signal))) {
            throw new Error(
                `the Git repository inside it at ${path} has work that is on no remote, and this repository cannot save it`,
            );
        }
    }

    return found;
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
): Promise<Pick<SavedWork, "env" | "envHash">> {
    const root = await git(source, ["rev-parse", "--show-toplevel"], { safeReadOnly: true }).then(
        (output) => output.replace(/\r?\n$/, ""),
        () => undefined,
    );
    const hash = createHash("sha256");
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
        hash.update(JSON.stringify([path, content.toString("base64")]));
        copied = true;
    }

    return copied ? { env, envHash: hash.digest("hex") } : {};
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

    try {
        const { repositories, envFiles } = await requireSavable(folder, signal);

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
        const env = envFiles.filter((path) => !tracked.has(path));
        const untracked = new Set(
            lines(await run(["ls-files", "--others", "--exclude-standard", "-z"])),
        );
        // Git would look into a submodule here, and fail: its settings name the place from before the move. And it
        // refuses to leave out what it ignores anyway.
        const left = [...submodules, ...env.filter((path) => untracked.has(path))];

        await run(["add", "-A", "--", ".", ...left.map((path) => `:(exclude,literal)${path}`)], {
            env: { GIT_LITERAL_PATHSPECS: "0" },
        });
        const saved: SavedWork = await saveEnvFiles(folder, env, options.source, options.env);

        const tree = (await run(["write-tree"])).trim();
        const head = (await run(["rev-parse", "--verify", "HEAD"])).trim();
        const headTree = (await run(["rev-parse", "HEAD^{tree}"])).trim();
        const parents = [head];

        for (const ref of earlier) {
            const trees = await run([
                "log",
                "--no-walk",
                "--format=%T",
                ...(await run(["rev-list", "--parents", "--no-walk", ref])).trim().split(" "),
            ]);

            if (
                [...trees.split("\n"), headTree].includes(stagedTree) &&
                (await run(["diff-tree", "-r", "--name-only", "--diff-filter=d", ref, tree])) === ""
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
        } else if (
            (await run(["symbolic-ref", "-q", "HEAD"], { allowExit: [1] })) !== "" ||
            (await run([
                "for-each-ref",
                "--count=1",
                `--contains=${head}`,
                "refs/heads",
                "refs/tags",
                "refs/remotes",
            ])) !== ""
        ) {
            return saved;
        }

        const ref = `refs/pocket/saved/${branch.replace(/^pocket\//, "")}-${commitId.slice(0, 10)}`;

        await run(["update-ref", ref, commitId]);

        return { ...saved, ref };
    } finally {
        for (const file of [index, stagedIndex]) {
            rmSync(file, { force: true });
            rmSync(`${file}.lock`, { force: true });
        }
    }
}
