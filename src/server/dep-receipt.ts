/**
 * Build receipts and the content-addressed artifact store of machine builds:
 * `extensions/.artifacts/<module>/<buildDigest>/` holds `receipt.json`, `pocket-deps.lock.json`, the built files (at
 * their drop-in paths: `<module>.ts`, `<module>/…`), and native addons (`native/<addon>.node`, or
 * `native/<addon>/<addon>.node` with the addon's sidecar libraries beside it), all read-only. `approved.json` beside
 * them lists the builds the owner approved, newest last: the host's journal, which a receipt in the drop-in
 * (`<module>/build.ts`) must match before a native addon loads or an Undo goes live. Undo needs no network and no rebuild: the files are kept.
 */
import {
    chmodSync,
    closeSync,
    type Dirent,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
    BuildReceipt,
    PocketDepsLockfile,
    SandboxMode,
    SupportedPlatformArch,
} from "./api/dep-builder.ts";
import { HttpError } from "./errors.ts";
import {
    canonicalJson,
    checkLockfile,
    digestOf,
    MAX_LIBRARIES,
    PLATFORMS,
    sha256,
} from "./dep-lockfile.ts";
import { openNoFollowSync } from "./no-follow.ts";

/**
 * Where a drop-in keeps its receipt: `<module>/build.ts`, a module whose default export is the receipt
 * (`receiptModule`). It is in the module's folder, so digests, staged changes, and Undo cover it, and the npm receipt
 * can list it. It is `.ts` because a staged change takes only code, files the browser module serves, and the npm
 * receipt: a `build.json` of a module with no browser part could not be staged. Nothing imports it.
 */
export const receiptPath = (module: string) => `${module}/build.ts`;

/** The artifact store's folder in the drop-ins' folder. The loader skips dot folders. */
export const ARTIFACTS = ".artifacts";

/** Builds kept per module besides the live one and the one its Undo needs. */
export const KEEP_BUILDS = 2;

const MODULE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const HEX = /^[a-f0-9]{64}$/;
const FILE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/){0,6}[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const bad = (message: string) => new HttpError(400, message);

/** Where a build keeps a native addon: beside its sidecar libraries, in a folder of its own, when it has some. */
export const addonPath = (addon: string, libraries: boolean) =>
    libraries ? `native/${addon}/${addon}.node` : `native/${addon}.node`;

/** The native files of one addon of a build: the addon, then each sidecar library. */
export interface NativeFiles {
    readonly binary: Uint8Array;
    /** By their path beside the addon. */
    readonly libraries?: ReadonlyMap<string, Uint8Array>;
}

/** Every native file of a receipt, with the SHA-256 and size it must have. */
export function nativeFilesOf(
    receipt: BuildReceipt,
): { relativePath: string; sha256: string; bytes: number }[] {
    return Object.values(receipt.nativeAddons).flatMap((item) => [
        item,
        ...Object.values(item.libraries ?? {}),
    ]);
}

/** The digest a receipt's `buildDigest` must be: of all its other fields. */
export function buildDigestOf(receipt: Omit<BuildReceipt, "buildDigest">): string {
    const { buildDigest: _drop, ...rest } = receipt as BuildReceipt;

    return digestOf(rest);
}

/** Check a receipt's shape and its digest. Throws when it is damaged or not of `module`. */
export function checkReceipt(value: unknown, module?: string): BuildReceipt {
    const receipt = value as BuildReceipt;
    const invalid = (why: string) => bad(`The build receipt is not valid: ${why}.`);

    if (receipt === null || typeof receipt !== "object" || receipt.schema !== 1) {
        throw invalid("schema");
    }

    if (!MODULE.test(receipt.module) || (module !== undefined && receipt.module !== module)) {
        throw invalid("module");
    }

    if (!HEX.test(receipt.lockfileSha256) || !HEX.test(receipt.buildDigest)) {
        throw invalid("digests");
    }

    if (
        !PLATFORMS.includes(receipt.platform as SupportedPlatformArch) ||
        !Number.isSafeInteger(receipt.nodeAbi) ||
        typeof receipt.builderVersion !== "string"
    ) {
        throw invalid("platform");
    }

    for (const [path, item] of Object.entries(receipt.artifacts ?? {})) {
        if (!FILE.test(path) || !HEX.test(item?.sha256) || !Number.isSafeInteger(item.bytes)) {
            throw invalid(`artifact ${path}`);
        }
    }

    for (const [addon, item] of Object.entries(receipt.nativeAddons ?? {})) {
        const libraries =
            item?.libraries === undefined ? undefined : Object.entries(item.libraries);

        if (
            item?.relativePath !== addonPath(addon, libraries !== undefined) ||
            !HEX.test(item.sha256) ||
            !Number.isSafeInteger(item.bytes) ||
            item.platform !== receipt.platform ||
            (libraries !== undefined &&
                (libraries.length === 0 || libraries.length > MAX_LIBRARIES))
        ) {
            throw invalid(`native addon ${addon}`);
        }

        for (const [path, library] of libraries ?? []) {
            if (
                !FILE.test(path) ||
                path === `${addon}.node` ||
                library?.relativePath !== `native/${addon}/${path}` ||
                !HEX.test(library.sha256) ||
                !Number.isSafeInteger(library.bytes)
            ) {
                throw invalid(`library ${path} of native addon ${addon}`);
            }
        }
    }

    if (buildDigestOf(receipt) !== receipt.buildDigest) {
        throw invalid("its build digest does not match");
    }

    return receipt;
}

/** A receipt's bytes in the artifact store (`receipt.json`): canonical JSON, so one receipt has one digest. */
export const receiptBytes = (receipt: BuildReceipt) => Buffer.from(canonicalJson(receipt) + "\n");

/** A receipt's bytes in the drop-in (`receiptPath`): the canonical JSON as a module's default export. */
export const receiptModule = (receipt: BuildReceipt) =>
    Buffer.from(`export default ${canonicalJson(receipt)};\n`);

/** The receipt in `receiptModule` bytes. Throws when they are not exactly that shape. */
function parseReceiptModule(bytes: Uint8Array, module: string): BuildReceipt {
    const match = /^export default (\{.*\});\n$/s.exec(Buffer.from(bytes).toString("utf8"));

    if (match === null) {
        throw bad(`The build receipt of ${module} is not valid.`);
    }

    const receipt = checkReceipt(JSON.parse(match[1]!), module);

    if (!receiptModule(receipt).equals(Buffer.from(bytes))) {
        throw bad(`The build receipt of ${module} is not in its canonical form.`);
    }

    return receipt;
}

/** The artifact folder of one build. */
export function artifactFolder(directory: string, module: string, buildDigest: string): string {
    if (!MODULE.test(module) || !HEX.test(buildDigest)) {
        throw bad("Invalid build artifact name.");
    }

    return join(directory, ARTIFACTS, module, buildDigest);
}

/** Read a file without following a link, `limit` bytes at most. */
export function readNoFollow(path: string, limit: number): Buffer {
    const fd = openNoFollowSync(path);

    try {
        const { size } = fstatSync(fd);

        if (!fstatSync(fd).isFile() || size > limit) {
            throw new HttpError(409, `${path} is not a file of at most ${limit} bytes.`);
        }

        const bytes = Buffer.alloc(size);
        let at = 0;

        while (at < size) {
            const read = readSync(fd, bytes, at, size - at, at);

            if (read === 0) {
                throw new HttpError(409, `${path} changed while it was read.`);
            }

            at += read;
        }

        return bytes;
    } finally {
        closeSync(fd);
    }
}

/** The builds the owner approved for `module`, oldest first. */
export interface ApprovedBuild {
    readonly lockfileSha256: string;
    readonly buildDigest: string;
    readonly at: number;
}

export function approvedBuilds(directory: string, module: string): ApprovedBuild[] {
    try {
        const parsed = JSON.parse(
            readNoFollow(join(directory, ARTIFACTS, module, "approved.json"), 64 * 1024).toString(),
        ) as { schema?: number; builds?: ApprovedBuild[] };

        return parsed.schema === 1 && Array.isArray(parsed.builds)
            ? parsed.builds.filter(
                  (each) => HEX.test(each.lockfileSha256) && HEX.test(each.buildDigest),
              )
            : [];
    } catch {
        return [];
    }
}

/** Record the owner's approval of a build (the tap on its card). */
export function approveBuild(directory: string, module: string, build: ApprovedBuild): void {
    writeApprovals(directory, module, [
        ...approvedBuilds(directory, module).filter(
            (each) => each.buildDigest !== build.buildDigest,
        ),
        build,
    ]);
}

/** Write the approved builds of `module`, oldest first: also to put back the list from before a failed activation. */
export function writeApprovals(
    directory: string,
    module: string,
    builds: readonly ApprovedBuild[],
): void {
    const folder = join(directory, ARTIFACTS, module);
    const path = join(folder, "approved.json");
    const part = `${path}.${process.pid}.part`;

    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(part, JSON.stringify({ schema: 1, builds: builds.slice(-16) }) + "\n", {
        mode: 0o600,
    });
    renameSync(part, path);
}

/** Whether the owner approved this exact build. */
export const isApproved = (directory: string, receipt: BuildReceipt) =>
    approvedBuilds(directory, receipt.module).some(
        (each) =>
            each.buildDigest === receipt.buildDigest &&
            each.lockfileSha256 === receipt.lockfileSha256,
    );

/**
 * Check a kept build: its receipt is the approved one (unless `approved` is false: a build that waits for its card), and
 * every file has the SHA-256 and size the receipt says. Throws (409) when anything differs: then it must not load or go
 * live.
 */
export function verifyArtifacts(directory: string, receipt: BuildReceipt, approved = true): void {
    const folder = artifactFolder(directory, receipt.module, receipt.buildDigest);
    const refuse = (why: string) =>
        new HttpError(
            409,
            `The kept build ${receipt.buildDigest.slice(0, 12)} of ${receipt.module} ${why}. Build it again.`,
        );

    if (approved && !isApproved(directory, receipt)) {
        throw refuse("was not approved by the owner");
    }

    let kept: Buffer;

    try {
        kept = readNoFollow(join(folder, "receipt.json"), 1024 * 1024);
    } catch {
        throw refuse("is missing");
    }

    if (!kept.equals(receiptBytes(receipt))) {
        throw refuse("has another receipt");
    }

    const check = (path: string, item: { sha256: string; bytes: number }) => {
        let bytes: Buffer;

        try {
            bytes = readNoFollow(join(folder, ...path.split("/")), item.bytes);
        } catch {
            throw refuse(`is missing ${path}`);
        }

        if (bytes.length !== item.bytes || sha256(bytes) !== item.sha256) {
            throw refuse(`has a changed ${path}`);
        }
    };

    for (const [path, item] of Object.entries(receipt.artifacts)) {
        check(path, item);
    }

    for (const item of nativeFilesOf(receipt)) {
        check(item.relativePath, item);
    }
}

/** The lockfile kept with a build. */
export function keptLockfile(directory: string, receipt: BuildReceipt): PocketDepsLockfile {
    const folder = artifactFolder(directory, receipt.module, receipt.buildDigest);

    return checkLockfile(
        JSON.parse(
            readNoFollow(join(folder, "pocket-deps.lock.json"), 16 * 1024 * 1024).toString(),
        ),
        receipt.module,
    );
}

/** The receipt in a drop-in's files (live, or a staged change's), or undefined for a module with no build. */
export function receiptIn(
    files: ReadonlyMap<string, Uint8Array>,
    module: string,
): BuildReceipt | undefined {
    const bytes = files.get(receiptPath(module));

    if (bytes === undefined) {
        return undefined;
    }

    return parseReceiptModule(bytes, module);
}

/** The live receipt of `module` in the drop-ins' folder, or undefined. */
export function liveReceipt(directory: string, module: string): BuildReceipt | undefined {
    const path = join(directory, ...receiptPath(module).split("/"));

    if (!lstatSync(path, { throwIfNoEntry: false })) {
        return undefined;
    }

    return parseReceiptModule(readNoFollow(path, 1024 * 1024), module);
}

/** Make a kept build read-only: files 0o444, folders 0o555. */
export function sealFolder(folder: string): void {
    for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
        const path = join(entry.parentPath, entry.name);

        if (entry.isDirectory()) {
            continue;
        }

        chmodSync(path, 0o444);
    }

    for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true }).reverse()) {
        if (entry.isDirectory()) {
            chmodSync(join(entry.parentPath, entry.name), 0o555);
        }
    }

    chmodSync(folder, 0o555);
}

/**
 * Seal `part` and move it to `folder`, then seal `folder` itself. Its own mode changes last: macOS on Intel refuses to
 * rename a folder that is read-only (EACCES), even in the same parent.
 */
export function sealInto(part: string, folder: string): void {
    sealFolder(part);
    chmodSync(part, 0o700);
    renameSync(part, folder);
    chmodSync(folder, 0o555);
}

/** Remove a kept build (its folders are read-only). */
export function removeFolder(folder: string): void {
    if (!existsSync(folder)) {
        return;
    }

    chmodSync(folder, 0o700);

    for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
        if (entry.isDirectory()) {
            chmodSync(join(entry.parentPath, entry.name), 0o700);
        }
    }

    rmSync(folder, { recursive: true, force: true });
}

/**
 * Remove a kept build when nothing holds its files. On Windows, a native addon that the server loaded keeps its file
 * open until the process ends: the folder then stays, and the next collection of the module removes it. Returns
 * whether it is gone; never throws.
 */
export function removeUnused(folder: string): boolean {
    try {
        removeFolder(folder);

        return true;
    } catch {
        return false;
    }
}

/**
 * Keep the builds that `keep` names (the live one, the one Undo needs) and the newest `KEEP_BUILDS` approved ones;
 * remove the others, and any unfinished folder. It runs after a change went live, so it never throws: a folder whose
 * files are in use stays for the next collection.
 */
export function collectBuilds(directory: string, module: string, keep: ReadonlySet<string>): void {
    const folder = join(directory, ARTIFACTS, module);

    if (!existsSync(folder)) {
        return;
    }

    const newest = new Set(
        approvedBuilds(directory, module)
            .slice(-KEEP_BUILDS)
            .map((each) => each.buildDigest),
    );
    let entries: Dirent[];

    try {
        entries = readdirSync(folder, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        if (!entry.isDirectory()) {
            continue;
        }

        if (HEX.test(entry.name) && (keep.has(entry.name) || newest.has(entry.name))) {
            continue;
        }

        removeUnused(join(folder, entry.name));
    }
}

/** The receipt of a new build. */
export function makeReceipt(fields: {
    module: string;
    lockfile: PocketDepsLockfile;
    builderVersion: string;
    sandboxMode: SandboxMode;
    artifacts: ReadonlyMap<string, Uint8Array>;
    native: ReadonlyMap<string, NativeFiles>;
}): BuildReceipt {
    const { lockfile } = fields;
    const unsealed = {
        schema: 1 as const,
        module: fields.module,
        lockfileSha256: lockfile.lockfileSha256,
        source: lockfile.source,
        platform: lockfile.platform,
        nodeAbi: lockfile.nodeAbi,
        builderVersion: fields.builderVersion,
        sandboxMode: fields.sandboxMode,
        artifacts: Object.fromEntries(
            [...fields.artifacts]
                .sort(([a], [b]) => (a < b ? -1 : 1))
                .map(([path, bytes]) => [path, { sha256: sha256(bytes), bytes: bytes.length }]),
        ),
        nativeAddons: Object.fromEntries(
            [...fields.native]
                .sort(([a], [b]) => (a < b ? -1 : 1))
                .map(([addon, { binary, libraries }]) => [
                    addon,
                    {
                        relativePath: addonPath(addon, libraries !== undefined),
                        sha256: sha256(binary),
                        bytes: binary.length,
                        platform: lockfile.platform,
                        // Only an addon with libraries has the field: a beta 4 build keeps its digest.
                        ...(libraries !== undefined && {
                            libraries: Object.fromEntries(
                                [...libraries]
                                    .sort(([a], [b]) => (a < b ? -1 : 1))
                                    .map(([path, bytes]) => [
                                        path,
                                        {
                                            relativePath: `native/${addon}/${path}`,
                                            sha256: sha256(bytes),
                                            bytes: bytes.length,
                                        },
                                    ]),
                            ),
                        }),
                    },
                ]),
        ),
    };

    return { ...unsealed, buildDigest: buildDigestOf(unsealed as BuildReceipt) };
}
