/**
 * Make the image's copy of Pi Pocket a git checkout, so that the app can update itself ("Updating" in docs/docker.md).
 * The Dockerfile runs it while it builds the image:
 *
 *   node docker/checkout.ts <context> <app>
 *
 * `<context>` is the build context, without `.git` (`.dockerignore` keeps it out). This clones the repository that
 * `package.json` names (or `PI_POCKET_REPOSITORY`) without file contents (`--filter=blob:none`: commits and trees
 * only), finds the commit that has the same files as the context, and checks that commit out at `<app>`. It tries
 * `PI_POCKET_REF` when it is set; else the tag of the context's version (`v0.31.0`), then the default branch. When no
 * commit matches, the context has changes of its own: they are copied over the nearest commit found, and the app shows
 * them as changes that are not committed, which stop an update. New files of the context's own (not in the commit, and
 * not left out by its `.gitignore`) are copied too, and named in the note. When git cannot reach the repository, `<app>` is a
 * plain copy of the context: it runs, but only a rebuild updates it. `<app>/.pocket-image.json` says which happened.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageInfo } from "./app-volume.ts";

type Run = { ok: boolean; out: string; err: string };

function git(args: string[], options: { cwd?: string; input?: string; env?: object } = {}): Run {
    const result = spawnSync("git", args, {
        cwd: options.cwd,
        input: options.input,
        encoding: "utf8",
        maxBuffer: 512 * 1024 * 1024,
        timeout: 600_000,
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", ...options.env },
    });

    return { ok: result.status === 0, out: result.stdout ?? "", err: result.stderr ?? "" };
}

/** The repository's address as git takes it: `git+https://…` is npm's way to write `https://…`. */
export function repositoryUrl(pkg: { repository?: unknown }): string | undefined {
    const repository = pkg.repository;
    const url =
        typeof repository === "string" ? repository : (repository as { url?: unknown })?.url;

    return typeof url === "string" && url !== "" ? url.replace(/^git\+/, "") : undefined;
}

/**
 * The paths whose contents differ between commit `commit` and the context. Only the files of the commit that the
 * context has count: a file it does not have is one that `.dockerignore` leaves out (`.github`, `.gitignore`). File
 * modes do not count either, since a context sent from Windows has 755 for all. The context's files are hashed as git
 * would store them, with the commit's `.gitattributes` (line endings); no file contents are downloaded for this.
 */
export function changedFiles(app: string, context: string, commit: string): string[] | undefined {
    const blobs = commitFiles(app, commit);

    if (blobs === undefined) {
        return undefined;
    }

    const paths = [...blobs.keys()].filter((path) => {
        try {
            return !path.includes("\n") && lstatSync(join(context, path)).isFile();
        } catch {
            return false;
        }
    });
    const attributes = join(app, ".git", "info", "attributes");
    const rules = git(["-C", app, "show", `${commit}:.gitattributes`]);

    try {
        writeFileSync(attributes, rules.ok ? rules.out : "");

        const hashed = git(["hash-object", "--stdin-paths"], {
            cwd: context,
            input: `${paths.join("\n")}\n`,
            env: { GIT_DIR: join(app, ".git"), GIT_WORK_TREE: context },
        });

        if (!hashed.ok) {
            return undefined;
        }

        const hashes = hashed.out.split("\n");

        return paths.filter((path, at) => hashes[at] !== blobs.get(path));
    } finally {
        rmSync(attributes, { force: true });
    }
}

/**
 * The context's files that commit `commit` does not have and its `.gitignore` does not leave out: new files of the
 * context's own. No file contents are downloaded for this either.
 */
export function newFiles(app: string, context: string, commit: string): string[] | undefined {
    const index = join(app, ".git", "pocket-context-index");
    const exclude = join(app, ".git", "pocket-context-exclude");
    const rules = git(["-C", app, "show", `${commit}:.gitignore`]);
    const env = { GIT_DIR: join(app, ".git"), GIT_WORK_TREE: context, GIT_INDEX_FILE: index };

    try {
        writeFileSync(exclude, rules.ok ? rules.out : "");

        if (!git(["read-tree", commit], { cwd: context, env }).ok) {
            return undefined;
        }

        const listed = git(
            ["ls-files", "-z", "--others", "--exclude-standard", `--exclude-from=${exclude}`],
            { cwd: context, env },
        );

        return listed.ok ? listed.out.split("\0").filter((path) => path !== "") : undefined;
    } finally {
        rmSync(index, { force: true });
        rmSync(exclude, { force: true });
    }
}

/** Each regular file of a commit, by path: its blob. */
function commitFiles(app: string, commit: string): Map<string, string> | undefined {
    const tree = git(["-C", app, "ls-tree", "-r", "-z", "--full-tree", commit]);

    if (!tree.ok) {
        return undefined;
    }

    const blobs = new Map<string, string>();

    for (const entry of tree.out.split("\0")) {
        // "<mode> blob <hash>\t<path>". Links and submodules are not files to compare.
        const match = /^100[0-7]{3} blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);

        if (match !== null) {
            blobs.set(match[2]!, match[1]!);
        }
    }

    return blobs;
}

/**
 * Copy the context's own files onto the checkout: the ones it changed (each one the commit has, when that is not
 * known), and the new ones. A file the commit has keeps the mode git gave it, so that only its contents change.
 */
function overlay(
    app: string,
    context: string,
    commit: string,
    changed: string[] | undefined,
    added: string[],
): void {
    const differ =
        changed ??
        [...(commitFiles(app, commit)?.keys() ?? [])].filter((path) =>
            existsSync(join(context, path)),
        );

    for (const path of differ) {
        writeFileSync(join(app, path), readFileSync(join(context, path)));
    }

    for (const path of added) {
        const to = join(app, path);

        mkdirSync(dirname(to), { recursive: true });
        rmSync(to, { recursive: true, force: true });
        cpSync(join(context, path), to, { verbatimSymlinks: true });
    }
}

/** A few paths, for a note. */
function some(paths: string[]): string {
    return `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", …" : ""}`;
}

export function makeCheckout(
    context: string,
    app: string,
    options: { ref?: string; repository?: string; log?: (line: string) => void } = {},
): ImageInfo {
    const log = options.log ?? (() => {});
    const pkg = JSON.parse(readFileSync(join(context, "package.json"), "utf8")) as {
        version?: unknown;
        repository?: unknown;
    };
    const version = typeof pkg.version === "string" ? pkg.version : "0.0.0";
    const repository = options.repository || repositoryUrl(pkg);
    const ref = options.ref || undefined;
    let commit: string | undefined;
    let changes: string[] | undefined;

    rmSync(app, { recursive: true, force: true });

    const cloned =
        repository !== undefined &&
        git([
            "clone",
            "--quiet",
            "--filter=blob:none",
            "--no-checkout",
            "--single-branch",
            "--no-tags",
            "--",
            repository,
            app,
        ]);

    if (cloned !== false && !cloned.ok) {
        log(`git could not clone ${repository}: ${cloned.err.trim()}`);
    }

    if (cloned !== false && cloned.ok) {
        // Keep the clone's own objects in one pack: no gc in the background while the image is made.
        git(["-C", app, "config", "gc.auto", "0"]);

        for (const candidate of ref === undefined ? [`v${version}`, "HEAD"] : [ref]) {
            const found =
                candidate === "HEAD"
                    ? git(["-C", app, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
                    : git(["-C", app, "fetch", "--quiet", "--no-tags", "origin", candidate]).ok
                      ? git(["-C", app, "rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"])
                      : undefined;
            const hash = found?.ok === true ? found.out.trim() : "";

            if (hash === "") {
                log(`${repository} has no ${candidate}.`);
                continue;
            }

            const differ = changedFiles(app, context, hash);

            // No commit matches: the nearest one, with the fewest files changed.
            if (
                commit === undefined ||
                (differ !== undefined && differ.length < (changes?.length ?? Infinity))
            ) {
                commit = hash;
                changes = differ;
            }

            if (differ?.length === 0) {
                break;
            }
        }

        git(["-C", app, "config", "--unset", "gc.auto"]);
    }

    let updatable = false;
    let note: string;

    if (commit !== undefined) {
        const checkedOut = git([
            "-C",
            app,
            "-c",
            "advice.detachedHead=false",
            "checkout",
            "--quiet",
            "--detach",
            commit,
        ]);

        if (!checkedOut.ok) {
            throw new Error(`git could not check out ${commit}: ${checkedOut.err.trim()}`);
        }

        const added = newFiles(app, context, commit);

        if (added === undefined) {
            log(
                `git could not list the build context's new files: only the files of ${commit} are in the image.`,
            );
        }

        overlay(app, context, commit, changes?.length === 0 ? [] : changes, added ?? []);

        // New files do not stop an update (it leaves files git does not track alone), but they are not the commit's.
        const extra =
            added === undefined || added.length === 0
                ? ""
                : `, with ${added.length} new ${added.length === 1 ? "file" : "files"} of the build context's own (${some(added)})`;

        if (changes?.length === 0) {
            updatable = true;
            note = `the image is commit ${commit} of ${repository}${extra}`;
        } else {
            note = `the build context has changes that commit ${commit} does not have (${changes === undefined ? "its files" : some(changes)})${extra}; set PI_POCKET_REF to a commit, branch, or tag with the context's files`;
        }
    } else {
        rmSync(app, { recursive: true, force: true });
        cpSync(context, app, { recursive: true, verbatimSymlinks: true });
        note = `the build could not clone ${repository ?? "a repository"} at ${ref ?? `v${version}`}, so the image is not a git checkout`;
    }

    const info: ImageInfo = {
        id: randomUUID(),
        version,
        ...(commit === undefined ? {} : { commit }),
        ...(ref === undefined ? {} : { ref }),
        updatable,
        note,
    };

    writeFileSync(join(app, ".pocket-image.json"), `${JSON.stringify(info, null, 4)}\n`);

    return info;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [context, app] = process.argv.slice(2);

    if (context === undefined || app === undefined || !existsSync(join(context, "package.json"))) {
        console.error("Usage: node docker/checkout.ts <context> <app>");
        process.exit(2);
    }

    const info = makeCheckout(resolve(context), resolve(app), {
        ...(process.env.PI_POCKET_REF ? { ref: process.env.PI_POCKET_REF } : {}),
        ...(process.env.PI_POCKET_REPOSITORY
            ? { repository: process.env.PI_POCKET_REPOSITORY }
            : {}),
        log: (line) => console.log(line),
    });

    console.log(
        `Pi Pocket ${info.version}: updates from the app are ${info.updatable ? "on" : "off"}: ${info.note}.`,
    );
}
