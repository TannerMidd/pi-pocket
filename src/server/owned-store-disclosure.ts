/**
 * What the owner approves for a module's owned store (Tier B): the disclosure built from the module's static
 * `web.store(...)` declaration (`npm-store-review.ts`), its lines on the approval card, and the check at activation
 * that the store the module declares is the one the owner approved (fail closed).
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ownedStoreObject, type OwnedStoreDisclosure } from "./api/owned-store.ts";
import { HttpError } from "./errors.ts";
import { storeFile } from "./owned-store-paths.ts";
import { DEFAULT_QUOTA_MIB } from "./owned-store-quota.ts";
import type { CheckedStoreSpec } from "./owned-store-registry.ts";
import type { Staged } from "./staged-dropins.ts";

/** The owned stores' name among the loader hooks: what they keep with an applied change is under it. */
export const STORE_HOOK = "owned-stores";

/** Whether the Undo of `applied` puts an owned store back to its snapshot from before it (the change migrated it). */
export function undoRestoresStore(applied: Pick<Staged, "recorded">): boolean {
    return typeof applied.recorded?.[STORE_HOOK]?.snapshotId === "string";
}

/** The snapshot that an Undo restores, by the files it puts back: a version that loads from memory has only its files. */
const restoring = new WeakMap<ReadonlyMap<string, Buffer>, string>();

/**
 * Keeps which snapshot the Undo `change` restores, for the checks of the version before while it loads (`restoredSnapshot`). Its
 * tables are checked against that snapshot, not against the store that the change migrated: the loader puts the
 * snapshot back before that version goes live. Gives `change`.
 */
export function keepRestore<T extends Pick<Staged, "files" | "recorded" | "undo">>(change: T): T {
    const id = change.recorded?.[STORE_HOOK]?.snapshotId;

    if (change.undo && typeof id === "string") {
        restoring.set(change.files, id);
    }

    return change;
}

/** The id of the snapshot that the version of these staged `files` starts from, when it is an Undo that restores one. */
export function restoredSnapshot(
    files: ReadonlyMap<string, Buffer> | undefined,
): string | undefined {
    return files === undefined ? undefined : restoring.get(files);
}

/**
 * The line for an Undo card or answer when the Undo puts an owned store back to its snapshot: store writes saved since
 * the change go. None when it does not.
 */
export function undoStoreLines(module: string, applied: Pick<Staged, "recorded">): string[] {
    return undoRestoresStore(applied)
        ? [
              `Undo puts the owned store of ${module} back to its snapshot from before this change: store writes saved since then are lost.`,
          ]
        : [];
}

/** What a review could read of a `web.store(...)` call without running it. */
export interface StaticStoreDeclaration {
    readonly purpose: string | undefined;
    readonly quotaMiB: number | undefined;
    readonly durableIntents: boolean;
    /** Undefined when a table could not be read: a declaration made at run time. */
    readonly tables: readonly { readonly name: string; readonly version: number }[] | undefined;
}

/** The table versions a module's store file has now, read on a read-only connection; empty with no file. */
export function storedVersions(dataDir: string, module: string): Record<string, number> {
    const path = storeFile(dataDir, module);
    const versions: Record<string, number> = {};

    if (!existsSync(path)) {
        return versions;
    }

    const prefix = `${ownedStoreObject(module)}:`;
    const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 });

    try {
        for (const { name, definition } of db
            .prepare("SELECT name, definition FROM chord_tables")
            .all() as { name: string; definition: string }[]) {
            if (name.startsWith(prefix) && !name.startsWith(`${prefix}_pocket_`)) {
                versions[name.slice(prefix.length)] = (
                    JSON.parse(definition) as { version: number }
                ).version;
            }
        }
    } catch {
        // No Chord tables yet.
    } finally {
        db.close();
    }

    return versions;
}

export function storeDisclosure(
    module: string,
    declared: StaticStoreDeclaration,
    stored: Readonly<Record<string, number>>,
): OwnedStoreDisclosure {
    const tables = (declared.tables ?? []).map(({ name, version }) => {
        const current = stored[name] ?? null;

        return {
            name,
            currentVersion: current,
            nextVersion: version,
            change:
                current === null
                    ? ("new" as const)
                    : current === version
                      ? ("unchanged" as const)
                      : ("migrated" as const),
        };
    });

    return {
        tier: "owned-sqlite",
        module,
        purpose: (declared.purpose ?? "").slice(0, 240),
        quotaMiB: declared.quotaMiB ?? DEFAULT_QUOTA_MIB,
        usesDurableIntents: declared.durableIntents,
        accessModel: "extension-enforced",
        tables,
        snapshotWillBeTaken: tables.some((table) => table.change === "migrated"),
        dynamicDeclaration: declared.tables === undefined || declared.purpose === undefined,
    };
}

/** The approval card's lines (host text; the module gives only its one-line purpose). */
export function disclosureLines(disclosure: OwnedStoreDisclosure): string[] {
    const { module, quotaMiB } = disclosure;
    const tables = disclosure.tables
        .map(({ name, currentVersion, nextVersion, change }) =>
            change === "migrated"
                ? `${name} v${currentVersion} → v${nextVersion} (migrated)`
                : `${name} v${nextVersion} (${change})`,
        )
        .join(", ");

    return [
        `Owned SQLite store — ${module}`,
        `Purpose (declared by extension): ${JSON.stringify(disclosure.purpose)}`,
        disclosure.dynamicDeclaration
            ? `Tables: not readable before it runs (declared at run time): Pi Pocket refuses it at activation. · Quota: ${quotaMiB} MiB`
            : `Tables: ${tables} · Quota: ${quotaMiB} MiB`,
        ...(disclosure.usesDurableIntents
            ? [
                  "It also changes Pi Pocket's own records through declared operations (intent journal).",
              ]
            : []),
        "Access rules: This extension owns this SQLite database and enforces its own read/write permissions. Pi Pocket does not filter individual rows inside it.",
        `What Pi Pocket still guarantees: Isolated single-writer database file, ${quotaMiB} MiB storage cap, mandatory off-thread snapshot before migrations, and owner-only export and deletion. The extension's server code still runs with your rights.`,
        "Recovery & Undo: Table migrations are forward-only. Pi Pocket saves a whole-store snapshot before migrating; restoring it undoes the migration and discards store edits saved afterward (conversation history stays unchanged).",
    ];
}

/** Refuses a store the owner did not approve: other tables or versions, a larger quota, or intents not disclosed. */
export function checkDisclosed(
    spec: CheckedStoreSpec,
    disclosure: OwnedStoreDisclosure | undefined,
): void {
    const refuse = (why: string) =>
        new HttpError(
            403,
            `${spec.module} opens an owned store that its approval did not cover: ${why}. Nothing was opened.`,
        );

    if (disclosure === undefined || disclosure.module !== spec.module) {
        throw refuse("the review found no store");
    }

    if (disclosure.dynamicDeclaration) {
        throw refuse("its tables could not be read before it ran");
    }

    if ((spec.quotaMiB ?? DEFAULT_QUOTA_MIB) > disclosure.quotaMiB) {
        throw refuse(`a quota of ${spec.quotaMiB} MiB`);
    }

    if (spec.durableIntents && !disclosure.usesDurableIntents) {
        throw refuse("the intent journal");
    }

    for (const table of spec.tables) {
        const approved = disclosure.tables.find((each) => each.name === table.name);

        if (approved?.nextVersion !== table.version) {
            throw refuse(`table ${table.name} version ${table.version}`);
        }
    }
}
