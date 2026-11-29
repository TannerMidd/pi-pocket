/**
 * The app folder of a container ("Updating" in docs/docker.md). The image keeps Pi Pocket in `/opt/pi-pocket`, a git
 * checkout when the build could make one (`docker/checkout.ts`), and the container runs it from `/app`, a volume, so
 * that an update from the app stays when the container is made again. Before the launcher starts, the entrypoint runs
 * this: it copies the image's Pi Pocket into the folder when the folder is new, or when the image is new and has the
 * folder's version or a newer one. It keeps the folder when the app updated it past the image, when an update is under
 * way, when someone changed its files, and when the folder is not a copy from an image: a checkout of the owner's,
 * mounted from the host so that updates from the app move it forward. Such a checkout without packages gets them once
 * (`npm ci --omit=dev`, as the image does).
 *
 *   node docker/app-volume.ts [image folder] [app folder]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { updatePaths } from "../src/server/update-state.ts";
import { compareReleases } from "../src/server/versions.ts";

/** What `checkout.ts` wrote about the image: `.pocket-image.json` in the image's folder. */
export type ImageInfo = {
    /** New with each build of the image's files. */
    id: string;
    version: string;
    /** The commit checked out, when the image is a git checkout. */
    commit?: string;
    ref?: string;
    /** The image's checkout is a commit of the repository, with no changes: the app can update it. */
    updatable: boolean;
    /** Why updates are on or off, in words. */
    note?: string;
};

/** `.pocket-image.json` in the app folder: the image it came from, and its checkout just after the copy. */
export type Marker = ImageInfo & {
    /** The copy started and did not finish. */
    copying?: boolean;
    head?: string;
    changes?: string;
};

/** What is in the app folder now. */
export type Folder = {
    /** Nothing is in it. */
    empty: boolean;
    /** It has a Pi Pocket in it (its `package.json`). */
    present: boolean;
    marker?: Marker;
    version?: string;
    /** An update from the app is under way. */
    pending: boolean;
    /** The checkout's commit; undefined when the folder is not a git checkout. */
    head?: string;
    /** A hash of the changes that are not committed, or "" when there are none; undefined without git. */
    changes?: string;
};

/** `fail`: neither copy nor keep, since the folder holds something that is not Pi Pocket. */
export type Decision = { copy: boolean; why: string; fail?: boolean };

export const MARKER = ".pocket-image.json";

/** Whether to copy the image's Pi Pocket into the folder, and why. */
export function decide(image: ImageInfo, folder: Folder): Decision {
    const marker = folder.marker;

    if (marker?.copying === true) {
        return { copy: true, why: "the last copy into the folder stopped before it finished" };
    }

    if (folder.empty) {
        return { copy: true, why: "the folder is new" };
    }

    if (marker === undefined) {
        return folder.present
            ? {
                  copy: false,
                  why: `the folder is not a copy from an image (it has no ${MARKER}), so it runs as it is`,
              }
            : {
                  copy: false,
                  fail: true,
                  why: "the folder is not empty, and it holds no Pi Pocket. Mount an empty folder or volume there",
              };
    }

    if (marker.id === image.id) {
        return { copy: false, why: "the image is the one the folder came from" };
    }

    if (folder.pending) {
        return {
            copy: false,
            why: "an update from the app is under way, so the new image waits for the next start",
        };
    }

    const order =
        folder.version === undefined ? undefined : compareReleases(image.version, folder.version);

    if (order !== undefined && order < 0) {
        return {
            copy: false,
            why: `the app updated the folder to ${folder.version}, newer than the image's ${image.version}`,
        };
    }

    const untouched = folder.head === marker.head && folder.changes === marker.changes;

    if (folder.changes !== undefined && folder.changes !== "" && !untouched) {
        return {
            copy: false,
            why: "someone changed files in the folder, so the new image does not replace them. Commit them, or remove the volume, to use the new image",
        };
    }

    return {
        copy: true,
        why: `the image is new, with version ${image.version} (the folder has ${folder.version ?? "none"})`,
    };
}

function readJson<T>(path: string): T | undefined {
    try {
        return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
        return undefined;
    }
}

function git(cwd: string, args: string[]): string | undefined {
    const result = spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 512 * 1024 * 1024,
        timeout: 120_000,
        env: { ...process.env, LC_ALL: "C" },
    });

    return result.status === 0 ? result.stdout : undefined;
}

/** The checkout's commit, and a hash of its changes that are not committed ("" when none). */
function checkout(app: string): { head?: string; changes?: string } {
    if (!existsSync(join(app, ".git"))) {
        return {};
    }

    const head = git(app, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim();
    const diff = git(app, [
        "-c",
        "core.fsmonitor=false",
        "diff",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        "HEAD",
    ]);

    if (head === undefined || head === "" || diff === undefined) {
        return {};
    }

    return { head, changes: diff === "" ? "" : createHash("sha256").update(diff).digest("hex") };
}

/** What is in the app folder now. */
export function readFolder(app: string): Folder {
    const pkg = readJson<{ version?: unknown }>(join(app, "package.json"));
    const marker = readJson<Marker>(join(app, MARKER));

    return {
        empty: readdirSync(app).length === 0,
        present: pkg !== undefined,
        ...(marker === undefined ? {} : { marker }),
        ...(typeof pkg?.version === "string" ? { version: pkg.version } : {}),
        pending: existsSync(updatePaths(app).pending),
        ...checkout(app),
    };
}

/**
 * Replace what is in the app folder with the image's Pi Pocket. The marker says first that the copy is under way, so a
 * copy that stops part way (the container stopped) starts again at the next start.
 */
function copy(image: string, app: string, info: ImageInfo): void {
    writeFileSync(join(app, MARKER), `${JSON.stringify({ ...info, copying: true }, null, 4)}\n`);

    for (const entry of readdirSync(app)) {
        if (entry !== MARKER) {
            rmSync(join(app, entry), { recursive: true, force: true });
        }
    }

    for (const entry of readdirSync(image)) {
        if (entry !== MARKER) {
            cpSync(join(image, entry), join(app, entry), {
                recursive: true,
                verbatimSymlinks: true,
            });
        }
    }

    const marker: Marker = { ...info, ...checkout(app) };

    writeFileSync(join(app, MARKER), `${JSON.stringify(marker, null, 4)}\n`);
}

/** Install the packages of a checkout that has none. */
function installPackages(app: string): void {
    const result = spawnSync(
        "npm",
        ["ci", "--omit=dev", "--ignore-scripts=false", "--no-audit", "--no-fund"],
        {
            cwd: app,
            stdio: "inherit",
            timeout: 900_000,
            env: { ...process.env, npm_config_update_notifier: "false" },
        },
    );

    if (result.status !== 0) {
        throw new Error(
            `npm ci failed in ${app}${result.error ? `: ${result.error.message}` : ""}`,
        );
    }
}

/**
 * Copy the image's Pi Pocket into the app folder when `decide` says so. A checkout of the owner's there that has no
 * `node_modules` gets its packages from `install` first.
 */
export function prepare(
    image: string,
    app: string,
    install: (app: string) => void = installPackages,
): Decision {
    const info = readJson<ImageInfo>(join(image, MARKER));

    if (info === undefined) {
        throw new Error(
            `${join(image, MARKER)} is missing: the image was not built by docker/Dockerfile`,
        );
    }

    mkdirSync(app, { recursive: true });
    const decision = decide(info, readFolder(app));

    if (decision.fail === true) {
        throw new Error(decision.why);
    }

    if (decision.copy) {
        copy(image, app, info);
    } else if (
        !existsSync(join(app, MARKER)) &&
        !existsSync(join(app, "node_modules")) &&
        existsSync(join(app, "package-lock.json"))
    ) {
        console.log(`${app} has no packages yet: installing them with npm ci.`);
        install(app);
    }

    return decision;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const image = resolve(process.argv[2] ?? "/opt/pi-pocket");
    const app = resolve(process.argv[3] ?? "/app");

    try {
        const decision = prepare(image, app);
        const folder = readFolder(app);
        const updates =
            folder.head === undefined
                ? "off: it is not a git checkout"
                : folder.changes === ""
                  ? "on"
                  : "off until its changes are committed";

        console.log(
            `${decision.copy ? "Copied the image's Pi Pocket into" : "Kept"} ${app}: ${decision.why}.`,
        );
        console.log(
            `Pi Pocket ${folder.version ?? "(no version)"} runs from ${app}. Updates from the app are ${updates}.`,
        );

        const imageVersion = readJson<ImageInfo>(join(image, MARKER))?.version;
        const order =
            folder.version === undefined || imageVersion === undefined
                ? undefined
                : compareReleases(folder.version, imageVersion);

        // The app moves only the code forward: the rest of the image stays as it was built.
        if (order !== undefined && order > 0) {
            console.log(
                `The image is ${imageVersion}: Node.js ${process.versions.node}, Chromium, and the tools are as it was built. Rebuild it when a release asks for newer ones.`,
            );
        }
    } catch (error) {
        console.error(
            `Pi Pocket could not prepare ${app}: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
    }
}
