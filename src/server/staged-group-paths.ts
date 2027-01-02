/** The namespace shared by individual stages and shared-helper changes. No loader decisions here. */
import { createHash } from "node:crypto";
import {
    closeSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readSync,
    realpathSync,
} from "node:fs";
import { join } from "node:path";
import { HttpError } from "./errors.ts";
import { sharedHelper } from "./extension-document-imports.ts";
import { MAX_FILES, MAX_FILE_BYTES } from "./extension-web.ts";
import { openNoFollowSync } from "./no-follow.ts";
import { shippedPlugins } from "./plugin-metadata.ts";
import type { GroupSpec } from "./staged-groups.ts";

export const conflict = (message = "Not an intact staged group change.") =>
    new HttpError(409, message);
/** Only an unresolved source choice, not a stale draft, requires the loader to isolate the group. */
export const groupBlocked = () =>
    Object.assign(
        conflict("An interrupted group change needs recovery. Its members cannot reload yet."),
        { groupBlocked: true },
    );
export const found = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const builtIn = shippedPlugins.names();

export function member(file: string): boolean {
    return (
        typeof file === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.ts$/.test(file) &&
        !builtIn.has(file.slice(0, -3).toLowerCase())
    );
}

const helperName = (name: string) =>
    typeof name === "string" && sharedHelper(name) && !/[:\0]/.test(name);

export const groupSlot = (key: string) =>
    typeof key === "string" && (/^g-[a-f0-9]{64}$/.test(key) || helperName(key));
export const helpersOf = ({ helper, helpers }: GroupSpec) => helpers ?? [helper];
export const namesOf = ({ helper, helpers, members }: GroupSpec): GroupSpec => ({
    helper,
    members,
    ...(helpers !== undefined && { helpers }),
});
export const folded = (name: string) => name.normalize("NFC").toLowerCase();

function canonical(names: readonly string[], allowed: (name: string) => boolean): boolean {
    return (
        Array.isArray(names) &&
        Array.from(names).every(allowed) &&
        new Set(names.map(folded)).size === names.length &&
        names.every((name, i) => i === 0 || name > names[i - 1]!)
    );
}

/** Roots start with a letter or digit, helpers with _. Refuse aliases, never sort or deduplicate a request here. */
export function groupKey(members: readonly string[], helpers: readonly string[]): string {
    if (
        !canonical(members, member) ||
        !canonical(
            helpers,
            (name) =>
                helperName(name) &&
                name === name.normalize("NFC") &&
                sharedHelper(folded(name)) &&
                !/[?#%\p{Cc}\p{Cf}]/u.test(name),
        ) ||
        members.length < (helpers.length ? 1 : 2) ||
        members.length + helpers.length > MAX_FILES
    ) {
        throw conflict(
            "Give exact sorted names of active drop-ins and root helpers, with no duplicates.",
        );
    }

    return "g-" + hash(JSON.stringify(["group-2", { roots: members, helpers }]));
}

/** Validate before using *any* name from the request, a draft or the recovery journal. */
export function requireGroup({ helper, members, helpers }: GroupSpec): void {
    if (
        helpers === undefined
            ? !helperName(helper) || !canonical(members, member) || members.length < 2
            : helper !== groupKey(members, helpers)
    ) {
        throw conflict("The group key must match its exact drop-ins and helpers.");
    }
}

/** Refuse aliases (also on case-insensitive disks), broken links, and links above a missing leaf. */
export function folder(root: string, parts: readonly string[], create = false): string {
    let path = root;

    for (const part of ["", ...parts]) {
        if (part) {
            path = join(path, part);
        }

        let stats = found(path);

        if (!stats && create && part) {
            mkdirSync(path, { mode: 0o700 });
            stats = found(path);
        }

        if (stats ? !stats.isDirectory() || realpathSync.native(path) !== path : !part) {
            throw conflict("A group folder is missing, a link or another file.");
        }
    }

    return path;
}

export function groupRoot(directory: string, create = false): string {
    return folder(directory, [".staged", ".groups"], create);
}

/** For records and single files. Their parent has already been checked, component by component. */
export function load(path: string, record = false): Buffer {
    const fd = openNoFollowSync(path);

    try {
        const stats = fstatSync(fd);

        if (
            !stats.isFile() ||
            stats.nlink !== 1 ||
            (!record && stats.size > MAX_FILE_BYTES) ||
            realpathSync.native(path) !== path
        ) {
            throw conflict("Use regular, unlinked files in a staged group.");
        }

        const bytes = Buffer.alloc(stats.size);

        if (readSync(fd, bytes) !== stats.size || fstatSync(fd).size !== stats.size) {
            throw conflict("A file changed during the staged group check.");
        }

        return bytes;
    } finally {
        closeSync(fd);
    }
}

export const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Keep the names outside .groups/: even a lost or linked journal directory cannot conceal a partial change. */
export function pendingPath(directory: string, helper: string): string {
    return join(folder(directory, [".staged"]), `.group-${hash(helper)}.json`);
}

export function pending(directory: string, path: string): GroupSpec & { transaction: string } {
    const spec = JSON.parse(load(path, true).toString());

    requireGroup(spec);

    if (pendingPath(directory, spec.helper) !== path || typeof spec.transaction !== "string") {
        throw conflict();
    }

    return spec;
}

/** Names only: a marker can stop a load or a competing stage, never authorize a write. */
export function pendingGroups(directory: string, damaged: (path: string) => void): GroupSpec[] {
    const stages = folder(directory, [".staged"]);
    const groups: GroupSpec[] = [];

    for (const name of found(stages) ? readdirSync(stages) : []) {
        if (/^\.group-[a-f0-9]{64}\.json$/.test(name)) {
            try {
                groups.push(pending(directory, join(stages, name)));
            } catch {
                damaged(join(stages, name));
            }
        }
    }

    return groups;
}

/** A pending group holds all selected paths, including absent helpers. Individual stages pass just a root. */
export function checkGroupOverlap(
    directory: string,
    members: readonly string[],
    except?: GroupSpec,
): void {
    const root = join(directory, ".staged", ".groups");

    if (!found(join(directory, ".staged"))) {
        return;
    }

    const busy = pendingGroups(directory, () => {
        throw groupBlocked();
    });
    const wanted = new Set([...members, ...(except ? helpersOf(except) : [])].map(folded));
    const overlaps = (group: GroupSpec) =>
        [...group.members, ...helpersOf(group)].some((name) => wanted.has(folded(name)));

    if (busy.some((group) => group.helper !== except?.helper && overlaps(group))) {
        throw groupBlocked();
    }

    if (!found(root)) {
        return;
    }

    for (const helper of readdirSync(groupRoot(directory))) {
        if (
            helper === except?.helper ||
            !groupSlot(helper) ||
            busy.some((group) => group.helper === helper)
        ) {
            continue;
        }

        const group = folder(root, [helper]);
        const name = found(join(group, "applying")) ? "applying" : "draft";

        if (!found(join(group, name))) {
            continue;
        }

        const record: GroupSpec = JSON.parse(
            load(
                join(folder(group, [name]), name === "draft" ? "base.json" : "change.json"),
                true,
            ).toString(),
        );

        requireGroup(record);

        if (record.helper !== helper || overlaps(record)) {
            throw conflict(
                "A group change is pending for this drop-in. Finish it or move its draft aside first.",
            );
        }
    }
}
