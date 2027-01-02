/**
 * One source transaction for existing drop-ins and their named root helpers. The loader supplies the active set,
 * checks it again under its switch fences and owns all decisions about execution, approval and publication.
 * Files in `.staged/.groups/<key>/draft/files` never run. No journal entry changes grants or stored data.
 */
import { randomUUID } from "node:crypto";
import { linkSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { differences, put, type Digests, type Staged } from "./staged-dropins.ts";
import {
    conflict,
    folder,
    found,
    groupBlocked,
    groupRoot,
    groupSlot,
    hash,
    helpersOf,
    load,
    member,
    namesOf,
    pending,
    pendingGroups,
    pendingPath,
} from "./staged-group-paths.ts";
import {
    all,
    available,
    baseOf,
    checkImports,
    checkInverse,
    journal,
    noOverlap,
    proposed,
    same,
    sources,
    statesOf,
    type Base,
    type Change,
    type GroupExtra,
} from "./staged-group-sources.ts";

export { groupKey } from "./staged-group-paths.ts";

export interface GroupSpec {
    /** The stable group key. Only the original single-helper form uses the actual helper name here. */
    readonly helper: string;
    readonly members: readonly string[];
    readonly helpers?: readonly string[];
}

export type FileState = { kind: "absent" } | { kind: "present"; digest: string };

export interface StagedGroup extends GroupSpec {
    readonly schema: "group-2";
    readonly id: string;
    readonly reverses?: string;
    readonly states: readonly { path: string; before: FileState; after: FileState }[];
    readonly version: string;
    /** Only on Undo: the forward version this reverses, for the loader's guarded startup failure check. */
    readonly appliedVersion?: string;
    readonly undo: boolean;
    /** All members in order, including those with no changes of their own. Shared inputs here are the *proposal*. */
    readonly stages: readonly Staged[];
    readonly baseShared: Digests;
}

/** Saved names only, never authorization. Undo must not reconstruct the old group from the new import graph. */
export function groupSpec(directory: string, helper: string, undo = false): GroupSpec {
    if (!groupSlot(helper)) {
        throw conflict();
    }

    const root = folder(groupRoot(directory), [helper]);
    const record = undo
        ? journal(directory, folder(root, ["applied"]), helper)
        : baseOf(directory, root, helper);

    return namesOf(record);
}

export function beginGroup(
    directory: string,
    spec: GroupSpec,
): { folder: string; files: string[] } {
    const root = available(directory, spec, true);
    const draft = join(root, "draft");

    if (found(draft)) {
        throw conflict("A group draft exists. Continue with it or move it aside first.");
    }

    const live = sources(directory, spec);
    const base: Base = {
        schema: "group-2",
        id: randomUUID(),
        ...namesOf(spec),
        before: live.inputs,
        states: statesOf(spec, live.inputs, live.inputs),
    };

    checkImports(spec, live);

    const making = folder(root, [`.${randomUUID()}`], true);

    try {
        for (const [path, content] of live.files) {
            put(join(making, "files", path), content);
        }

        put(join(making, "base.json"), JSON.stringify(base));
        renameSync(making, draft);
    } catch (error) {
        rmSync(making, { recursive: true, force: true });

        throw error;
    }

    return { folder: join(draft, "files"), files: [...live.files.keys()].sort() };
}

export function readGroup(directory: string, spec: GroupSpec, undo = false): StagedGroup {
    return proposed(directory, spec, undo).group;
}

export function checkGroup(directory: string, group: StagedGroup): void {
    same(group, readGroup(directory, group, group.undo));
}

const marker = (record: Change) => ({
    ...namesOf(record),
    ...(record.schema === "group-2" && { schema: record.schema, id: record.id }),
    transaction: record.transaction,
});

/** Deletions and shrinking writes precede growth. An interrupted prefix must still fit the snapshot limits. */
function writes(
    record: Change,
    live: ReadonlyMap<string, Buffer>,
    next: ReadonlyMap<string, Buffer>,
): string[] {
    const delta = (path: string) => (next.get(path)?.length ?? 0) - (live.get(path)?.length ?? 0);
    const order = (path: string) => (!next.has(path) ? 0 : !live.has(path) ? 2 : 1);

    return differences(all(record.before), all(record.after)).sort(
        (a, b) => order(a) - order(b) || delta(a) - delta(b),
    );
}

/** A missing target is a version too. Never recreate a file deleted by someone else after the switch. */
function target(directory: string, path: string, expected: string | undefined): string {
    const parts = path.split("/");
    const leaf = parts.pop()!;
    const file = join(folder(directory, parts, true), leaf);

    same(expected, found(file) ? hash(load(file)) : undefined);

    return file;
}

function place(next: string, live: string, absent: boolean): void {
    if (absent) {
        // Unlike rename, creating the link cannot replace a file that arrived since target().
        linkSync(next, live);
        unlinkSync(next);
    } else {
        renameSync(next, live);
    }
}

function install(directory: string, area: string, record: Change, paths: readonly string[]) {
    const before = all(record.before);
    const after = all(record.after);
    const removed = folder(area, ["removed"]);
    const additions = folder(area, ["new"]);

    for (const path of paths) {
        const live = target(directory, path, before[path]);

        if (after[path] === undefined) {
            // Proof that it was this operation, not an independent edit, that removed the file.
            const destination = join(removed, hash(path));

            if (found(destination)) {
                throw conflict();
            }

            renameSync(live, destination);
        } else {
            const next = join(additions, hash(path));

            same(hash(load(next)), after[path]);
            place(next, live, before[path] === undefined);
        }
    }

    same(sources(directory, record).inputs, record.after);
}

/** Validate the *whole* group before the first restoration. A second interruption can retry the same operation. */
function restore(directory: string, root: string, helper: string, expected?: Change): void {
    const area = folder(root, ["applying"]);
    const record = journal(directory, area, helper);

    if (expected) {
        same(record, expected);
    }

    if (found(pendingPath(directory, helper))) {
        same(marker(record), pending(directory, pendingPath(directory, helper)));
    }

    noOverlap(directory, record);

    if (record.schema === "group-2" && record.undo) {
        const slot = found(join(root, "previous")) ? "previous" : "applied";

        checkInverse(record, journal(directory, folder(root, [slot]), helper));
    }

    const live = sources(directory, record);
    const backup = sources(directory, record, { root: area, shared: live.shared });

    same(backup.inputs, record.before);

    const before = all(record.before);
    const after = all(record.after);
    const now = all(live.inputs);
    const paths = differences(before, now);
    const removed = folder(area, ["removed"]);
    const next = folder(area, ["new"]);

    for (const path of paths) {
        same(now[path], after[path]);

        if (after[path] === undefined) {
            same(hash(load(join(removed, hash(path)))), before[path]);
        } else if (found(join(next, hash(path)))) {
            throw conflict();
        }
    }

    for (const path of writes(record, backup.files, live.files).reverse()) {
        if (now[path] === before[path]) {
            continue;
        }

        if (before[path] === undefined) {
            unlinkSync(target(directory, path, now[path]));
        } else {
            const copy = join(area, randomUUID());

            put(copy, backup.files.get(path)!, found(join(area, "files", path))!.mode & 0o777);
            place(copy, target(directory, path, now[path]), now[path] === undefined);
        }
    }

    same(sources(directory, record).inputs, record.before);

    if (found(join(root, "previous"))) {
        renameSync(folder(root, ["previous"]), join(root, "applied"));
    }

    // A crash during cleanup cannot leave a half-erased applying journal.
    const retired = join(root, `.${randomUUID()}`);

    rmSync(pendingPath(directory, helper), { force: true });
    renameSync(area, retired);
    rmSync(retired, { recursive: true });
}

/** Check the draft again before removing it. A newer edit during the choice is not ours to discard. */
function cleanDraft(directory: string, root: string, record: Change): void {
    if (!record.undo && found(join(root, "draft"))) {
        const draft = folder(root, ["draft"]);
        const base = baseOf(directory, root, record.helper);

        if (base.id !== record.id) {
            return;
        }

        same(readdirSync(draft).sort(), ["base.json", "files"]);
        same(namesOf(base), namesOf(record));
        same(base.before, record.before);
        same(
            sources(directory, record, { root: draft, shared: sources(directory, record).shared })
                .inputs,
            record.after,
        );
        rmSync(draft, { recursive: true });
    }
}

/** Also after an interruption just past the commit. Never discard an edit to an open, moved file. */
function cleanTemps(area: string, record: Change): void {
    const next = folder(area, ["new"]);
    const removed = folder(area, ["removed"]);

    if (found(next)) {
        rmdirSync(next);
    }

    if (found(removed)) {
        const before = all(record.before);
        const after = all(record.after);
        const deleted = new Map(
            Object.keys(before)
                .filter((path) => after[path] === undefined)
                .map((path) => [hash(path), before[path]]),
        );

        for (const key of readdirSync(removed)) {
            const path = join(removed, key);

            same(hash(load(path)), deleted.get(key));
            unlinkSync(path);
        }

        rmdirSync(removed);
    }
}

/** Retire only the previous Undo the host wrote. It may belong to an older selection of members. */
function previousCopy(
    directory: string,
    area: string,
    helper: string,
    shared: ReadonlyMap<string, Buffer>,
): void {
    const older = journal(directory, area, helper);
    const backup = sources(directory, older, { root: area, shared });

    same(readdirSync(area).sort(), ["change.json", "files", "seal"]);
    same(backup.inputs.own, older.before.own);

    for (const path of helpersOf(older)) {
        same(backup.inputs.shared[path], older.before.shared[path]);
    }
}

/** The prior successful Undo stays available until applying -> applied succeeds. Nothing after that is a rollback. */
function finish(directory: string, root: string, record: Change): void {
    const applying = folder(root, ["applying"]);
    const applied = folder(root, ["applied"]);
    const previous = join(root, "previous");

    same(record, journal(directory, applying, record.helper));
    same(marker(record), pending(directory, pendingPath(directory, record.helper)));
    noOverlap(directory, record);

    if (record.undo) {
        checkInverse(record, journal(directory, applied, record.helper));
    }

    const live = sources(directory, record);

    same(live.inputs, record.after);
    same(sources(directory, record, { root: applying, shared: live.shared }).inputs, record.before);

    if (found(applied)) {
        previousCopy(directory, applied, record.helper, live.shared);
        renameSync(applied, previous);
    }

    unlinkSync(pendingPath(directory, record.helper));
    renameSync(applying, applied);

    try {
        rmSync(previous, { recursive: true, force: true });
        cleanTemps(applied, record);
        cleanDraft(directory, root, record);
    } catch {
        // Committed. Leave newer work alone, never turn cleanup into a failed host switch.
    }
}

/** No wait from here through host publication and done(), or compensation with takeBack(). */
export function putGroup(
    directory: string,
    group: StagedGroup,
    recheck: () => void,
    extra?: GroupExtra,
): { done(): void; takeBack(): void } {
    const { root, base, live, next, group: fresh } = proposed(directory, group, group.undo);

    same(group, fresh);

    const record: Change = {
        ...base,
        after: next.inputs,
        states: fresh.states,
        undo: fresh.undo,
        version: fresh.version,
        transaction: randomUUID(),
        ...(extra !== undefined && Object.keys(extra).length > 0 && { extra }),
    };
    const paths = writes(record, live.files, next.files);
    const applying = join(root, "applying");
    const making = folder(root, [`.${record.transaction}`], true);

    try {
        folder(making, ["new"], true);
        folder(making, ["removed"], true);

        for (const [path, bytes] of live.files) {
            put(join(making, "files", path), bytes, found(join(directory, path))!.mode & 0o777);
        }

        for (const path of paths) {
            const bytes = next.files.get(path);

            if (bytes) {
                const mode =
                    found(join(directory, path))?.mode ??
                    (group.undo ? found(join(root, "applied", "files", path))?.mode : undefined) ??
                    0o644;

                put(join(making, "new", hash(path)), bytes, mode & 0o777);
            }
        }

        const encoded = JSON.stringify(record);

        put(join(making, "change.json"), encoded);
        put(join(making, "seal"), hash(encoded));
        put(join(making, "pending.json"), JSON.stringify(marker(record)));
        checkGroup(directory, group);
        renameSync(making, applying);
    } catch (error) {
        rmSync(making, { recursive: true, force: true });

        throw error;
    }

    try {
        renameSync(join(applying, "pending.json"), pendingPath(directory, record.helper));

        if (recheck() !== undefined) {
            throw conflict("A group switch needs a synchronous check.");
        }
    } catch (error) {
        try {
            rmSync(pendingPath(directory, record.helper), { force: true });
            rmSync(applying, { recursive: true });
        } catch {
            throw groupBlocked();
        }

        throw error;
    }

    const takeBack = () => {
        try {
            restore(directory, root, record.helper, record);
        } catch {
            throw groupBlocked();
        }
    };

    try {
        // The caller's final synchronous check must not have changed the armed choice or Undo provenance.
        noOverlap(directory, record);
        same(record, journal(directory, applying, record.helper));
        same(marker(record), pending(directory, pendingPath(directory, record.helper)));
        same(fresh, proposed(directory, record, record.undo, root).group);
        install(directory, applying, record, paths);
    } catch (error) {
        takeBack();

        throw error;
    }

    return { takeBack, done: () => finish(directory, root, record) };
}

/** Call before loading any drop-in. Isolate only the interrupted group when a newer save prevents recovery. */
export function recoverGroups(directory: string): { messages: string[]; blocked: string[] } {
    const messages: string[] = [];
    const blocked = new Set<string>();
    const identified = new Set<string>();
    const groups = groupRoot(directory);

    // If we cannot identify the affected members, let the loader withhold all drop-ins.
    for (const helper of found(groups) ? readdirSync(groups).filter(groupSlot) : []) {
        let root: string | undefined;
        let interrupted = false;

        try {
            root = folder(groups, [helper]);
            interrupted = Boolean(
                found(pendingPath(directory, helper)) || found(join(root, "applying")),
            );

            if (interrupted) {
                restore(directory, root, helper);
                messages.push("An interrupted group change was put back.");
            } else if (
                found(join(root, "applied")) &&
                (found(join(root, "draft")) ||
                    found(join(root, "previous")) ||
                    found(folder(root, ["applied", "removed"])) ||
                    found(folder(root, ["applied", "new"])))
            ) {
                const committed = journal(directory, folder(root, ["applied"]), helper);

                if (found(join(root, "previous"))) {
                    previousCopy(
                        directory,
                        folder(root, ["previous"]),
                        helper,
                        sources(directory, committed).shared,
                    );
                    rmSync(join(root, "previous"), { recursive: true });
                }

                cleanTemps(join(root, "applied"), committed);
                cleanDraft(directory, root, committed);
            }
        } catch {
            if (!root || interrupted) {
                const path = pendingPath(directory, helper);
                const members = root ? interruptedMembers(directory, root, helper) : [];

                if (!members.length && !found(path)) {
                    throw groupBlocked();
                }

                if (members.length) {
                    identified.add(path);
                    members.forEach((name) => blocked.add(name));
                }

                messages.push(
                    "An interrupted group could not be put back. Newer edits stay. Resolve the group before loading its members.",
                );
            } else {
                messages.push("A group staging folder could not be cleaned up.");
            }
        }
    }

    // A save can move or replace the entire group directory, not just its record.
    const damaged = (path: string) => {
        if (!identified.has(path)) {
            throw groupBlocked();
        }

        messages.push("An interrupted group marker cannot be read.");
    };

    for (const group of pendingGroups(directory, damaged)) {
        if (group.members.some((file) => !blocked.has(file))) {
            messages.push(
                "A group journal is missing. Its members cannot load until the files are checked.",
            );
            group.members.forEach((file) => blocked.add(file));
        }
    }

    return { messages, blocked: [...blocked].sort() };
}

/** The complete backup contains each entry even if the record is corrupt. Never restore from names alone. */
function interruptedMembers(directory: string, root: string, helper: string): readonly string[] {
    try {
        return journal(directory, folder(root, ["applying"]), helper).members;
    } catch {
        try {
            return readdirSync(folder(root, ["applying", "files"])).filter(member);
        } catch {
            return [];
        }
    }
}
