/** Both sides of a group change. Only the named helpers go in the draft and the backup. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkNames, counts } from "./dropin-digest.ts";
import { sharedHelper } from "./extension-document-imports.ts";
import { MAX_FILES } from "./extension-web.ts";
import { MAX_TOTAL_BYTES, moduleTree } from "./module-edits.ts";
import { keepRestore } from "./owned-store-disclosure.ts";
import {
    checkFiles,
    checkIndividualStage,
    checkWrites,
    differences,
    digestsOf,
    read,
    siblingOf,
    stageHelpers,
    type Digests,
    type Staged,
} from "./staged-dropins.ts";
import {
    checkGroupOverlap,
    conflict,
    folder,
    folded,
    found,
    groupBlocked,
    groupRoot,
    hash,
    helpersOf,
    load,
    namesOf,
    pendingPath,
    requireGroup,
} from "./staged-group-paths.ts";
import type { FileState, GroupSpec, StagedGroup } from "./staged-groups.ts";

/** `own` is a separate set per entry. No entry is allowed to import its neighbor's files. */
export interface Inputs {
    own: Record<string, Digests>;
    shared: Digests;
}

export interface Base extends GroupSpec {
    schema: 1 | "group-2";
    id: string;
    states?: StagedGroup["states"];
    reverses?: string;
    before: Inputs;
}

export interface Change extends Base {
    after: Inputs;
    undo: boolean;
    version: string;
    /** Unique per write attempt. id identifies the consented operation, even when an attempt is retried. */
    transaction: string;
    /** What depth hooks keep with each member's change, by member file (`LoaderHooks.extraDigests`). Absent with none. */
    extra?: GroupExtra;
}

/** By member file, then by hook name: what an Undo of the group gives each member's hooks as `recorded`. */
export type GroupExtra = Record<string, NonNullable<Staged["recorded"]>>;

const state = (digest: string | undefined): FileState =>
    digest === undefined ? { kind: "absent" } : { kind: "present", digest };

/** The tagged union includes every private path and every shared input, even a helper not yet on disk. */
export function statesOf(spec: GroupSpec, before: Inputs, after: Inputs): StagedGroup["states"] {
    const a = all(before);
    const b = all(after);
    const paths = new Set([...Object.keys(a), ...Object.keys(b), ...helpersOf(spec)]);

    return [...paths]
        .sort()
        .map((path) => ({ path, before: state(a[path]), after: state(b[path]) }));
}

export function all({ own, shared }: Inputs): Digests {
    return Object.assign(Object.create(null), shared, ...Object.values(own));
}

function version(base: Base, states: StagedGroup["states"], undo: boolean) {
    return hash(
        JSON.stringify(["group-2", namesOf(base), base.id, base.reverses ?? null, undo, states]),
    );
}

const sorted = (files: ReadonlyMap<string, Buffer>) =>
    digestsOf(new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))));

export function same(expected: unknown, actual: unknown): void {
    if (!isDeepStrictEqual(expected, actual)) {
        throw conflict(
            "The group, its sources or a shared input changed. Keep the newer work and begin again.",
        );
    }
}

/** Exclude races with a separate stage. No loader or enablement inference from directory contents. */
export function available(directory: string, spec: GroupSpec, create = false): string {
    requireGroup(spec);

    const root = folder(groupRoot(directory, create), [spec.helper], create);

    if (found(join(root, "applying")) || found(pendingPath(directory, spec.helper))) {
        throw groupBlocked();
    }

    if (found(join(root, "previous"))) {
        throw conflict("An earlier group change needs recovery first.");
    }

    noOverlap(directory, spec);

    return root;
}

export function noOverlap(directory: string, spec: GroupSpec): void {
    checkGroupOverlap(directory, spec.members, spec);

    // A pending first activation may have no live file yet, even on a case-sensitive disk.
    const members = new Set(spec.members.map(folded));

    for (const name of readdirSync(folder(directory, [".staged"]))) {
        const file = `${name}.ts`;

        if (members.has(folded(file))) {
            checkIndividualStage(directory, file);
        }
    }
}

/** The draft must contain only what this operation will actually read. Even ignored and hidden extras stay put. */
function exact(root: string, files: ReadonlyMap<string, Buffer>, members: readonly string[]): void {
    const walk = (path: string) => {
        for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
            const key = path ? `${path}/${entry.name}` : entry.name;

            if (
                entry.isDirectory() &&
                !entry.name.startsWith(".") &&
                entry.name.toLowerCase() !== "node_modules" &&
                (path || members.includes(`${key}.ts`))
            ) {
                walk(key);
            } else if (!entry.isFile() || !files.has(key)) {
                throw conflict(
                    "The staged group has a link, an ignored file or a file outside the group.",
                );
            }
        }
    };

    walk("");
}

/** A name is safe to show. A filesystem error or an import string can contain an absolute path or source text. */
function source<T>(module: string, read: () => T): T {
    try {
        return read();
    } catch {
        throw Object.assign(
            conflict(
                `Cannot verify the files and imports of ${module}. Check their size, paths and links.`,
            ),
            { module },
        );
    }
}

function checkLiveNames(directory: string, spec: GroupSpec): void {
    const names = new Map(
        [...spec.members, ...helpersOf(spec)].map((name) => [folded(name), name]),
    );

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const module = names.get(folded(entry.name));

        if (
            module &&
            (module !== entry.name ||
                !entry.isFile() ||
                found(join(directory, module))?.nlink !== 1)
        ) {
            throw Object.assign(
                conflict("Use regular, unlinked files with exact, unambiguous names in the group."),
                { module },
            );
        }

        if (sharedHelper(entry.name) && !entry.isFile()) {
            throw conflict("Use regular files, not links, for shared helpers.");
        }
    }
}

/** Read the ambient helpers once. Overlay only the selected files from the draft or backup, including absence. */
export function sources(
    directory: string,
    spec: GroupSpec,
    from?: { root: string; shared: ReadonlyMap<string, Buffer> },
) {
    const { members } = spec;
    const own = new Map<string, Map<string, Buffer>>();
    const root = from ? folder(from.root, ["files"]) : directory;

    if (!from) {
        checkLiveNames(directory, spec);
    }

    const shared = new Map(from?.shared ?? stageHelpers(directory, new Map()).shared);
    const files = new Map<string, Buffer>();
    const helpers = helpersOf(spec);

    if (from) {
        for (const path of helpers) {
            shared.delete(path);
        }
    }

    let bytes = [...shared.values()].reduce((sum, file) => sum + file.byteLength, 0);

    for (const path of helpers) {
        const at = join(root, path);

        if (from && found(at)) {
            const content = source(path, () => load(at));

            shared.set(path, content);
            bytes += content.byteLength;

            if (bytes > MAX_TOTAL_BYTES || shared.size > MAX_FILES) {
                throw conflict("The shared helpers exceed the staging limits.");
            }
        }

        const content = shared.get(path);

        if (content) {
            files.set(path, content);
        } else if (!spec.helpers || found(at)) {
            throw conflict("Use the exact name of an existing regular shared helper.");
        }
    }

    let count = shared.size;
    let total = bytes;

    for (const file of members) {
        const tree = source(file, () =>
            from
                ? moduleTree(root, file.slice(0, -3), counts, (path) =>
                      siblingOf(directory, file, path),
                  )
                : read(directory, file),
        );
        let size = bytes;

        checkWrites(directory, file, [...tree.keys()]);

        for (const [name, contents] of tree) {
            size += contents.length;
            files.set(name, contents);
        }

        count += tree.size;
        total += size - bytes;

        // Keep old single-helper journals recoverable under their original per-member limits.
        if (
            !tree.has(file) ||
            tree.size + shared.size > MAX_FILES ||
            size > MAX_TOTAL_BYTES ||
            (spec.helpers && (count > MAX_FILES || total > MAX_TOTAL_BYTES))
        ) {
            throw conflict("Keep every entry and fit the staging limits with all shared files.");
        }

        own.set(file, tree);
    }

    if (from) {
        exact(root, files, members);
    }

    const inputs: Inputs = {
        own: Object.fromEntries([...own].map(([file, tree]) => [file, sorted(tree)])),
        shared: sorted(shared),
    };

    return { own, files, shared, inputs };
}

export type Sources = ReturnType<typeof sources>;

export function checkImports(spec: GroupSpec, snapshot: Sources): void {
    for (const [file, tree] of snapshot.own) {
        source(file, () => checkFiles(file, tree, snapshot.inputs.shared));
        const covered = new Set([...tree.keys(), ...snapshot.shared.keys()]);

        for (const path of helpersOf(spec)) {
            const helper = snapshot.shared.get(path);

            if (helper) {
                source(path, () => checkNames(path, helper, covered, file.slice(0, -3)));
            }
        }
    }
}

function validate(directory: string, spec: GroupSpec, inputs: Inputs): void {
    same(Object.keys(inputs.own), spec.members);

    for (const [file, own] of Object.entries(inputs.own)) {
        const paths = Object.keys(own);

        checkWrites(directory, file, paths);

        if (
            !paths.includes(file) ||
            paths.length + Object.keys(inputs.shared).length > MAX_FILES ||
            paths.some((path) => !counts(path) || path.includes("\0"))
        ) {
            throw conflict();
        }
    }

    if (
        (!spec.helpers && !Object.hasOwn(inputs.shared, spec.helper)) ||
        !Object.keys(inputs.shared).every(sharedHelper) ||
        [inputs.shared, ...Object.values(inputs.own)].some((set) =>
            Object.values(set).some(
                (value) => typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value),
            ),
        )
    ) {
        throw conflict();
    }
}

/** No helper deletion on Apply, no helper creation on Undo, no undeclared or unchanged selections. */
function checkChanges(spec: GroupSpec, before: Inputs, after: Inputs, undo: boolean): void {
    const helpers = helpersOf(spec);
    const forward = undo ? before : after;

    if (helpers.some((path) => !Object.hasOwn(forward.shared, path))) {
        throw conflict(
            "Provide every named helper in the draft. A group cannot remove an existing helper.",
        );
    }

    if (!helpers.length && isDeepStrictEqual(before.own, after.own)) {
        throw conflict("The group has no changes.");
    }

    if (!isDeepStrictEqual(helpers, differences(before.shared, after.shared))) {
        throw conflict("A selected shared helper has not changed, or another helper changed.");
    }
}

function checkBase(directory: string, helper: string, base: Base): void {
    requireGroup(base);
    same(helper, base.helper);
    validate(directory, base, base.before);

    if (
        typeof base.id !== "string" ||
        !base.id ||
        (base.schema !== "group-2" &&
            (base.schema !== 1 ||
                base.helpers !== undefined ||
                base.states !== undefined ||
                base.reverses !== undefined))
    ) {
        throw conflict();
    }
}

export function baseOf(directory: string, root: string, helper: string): Base {
    const base: Base = JSON.parse(
        load(join(folder(root, ["draft"]), "base.json"), true).toString(),
    );

    checkBase(directory, helper, base);

    const { schema, id, before } = base;
    const states = schema === "group-2" ? statesOf(base, before, before) : undefined;
    const expected = { schema, id, ...namesOf(base), before, ...(states && { states }) };

    same(base, expected);

    return expected;
}

/** Only interrupted recovery and a new Undo can consume a legacy journal. Never accept an old receipt. */
export function journal(directory: string, area: string, helper: string): Change {
    const bytes = load(join(area, "change.json"), true);
    const record: Change = JSON.parse(bytes.toString());

    same(load(join(area, "seal")).toString(), hash(bytes));
    checkBase(directory, helper, record);
    validate(directory, record, record.after);

    if (
        !record.transaction ||
        typeof record.transaction !== "string" ||
        typeof record.undo !== "boolean"
    ) {
        throw conflict();
    }

    const { members, id, undo, before, after, reverses } = record;

    checkChanges(record, before, after, undo);

    if (record.schema === 1) {
        same(
            record.version,
            hash(JSON.stringify(["group-1", helper, members, id, undo, before, after])),
        );
    } else {
        if (undo ? !reverses || typeof reverses !== "string" : reverses !== undefined) {
            throw conflict();
        }

        const states = statesOf(record, before, after);

        same(record.states, states);
        same(record.version, version(record, states, undo));
    }

    return record;
}

function reversed(applied: Change): Base {
    return {
        schema: "group-2",
        id: hash(JSON.stringify(["group-2", "undo", applied.transaction, applied.version])),
        reverses: applied.schema === 1 ? applied.transaction : applied.id,
        ...namesOf(applied),
        before: applied.after,
    };
}

/** The prior slot must still prove the exact inverse, also after the journal is armed. */
export function checkInverse(record: Change, prior: Change): void {
    if (prior.undo) {
        throw conflict();
    }

    const inverse = reversed(prior);

    same(namesOf(record), namesOf(prior));
    same(record.id, inverse.id);
    same(record.reverses, inverse.reverses);
    same(record.before, prior.after);
    same(record.after, prior.before);
}

export function proposed(
    directory: string,
    spec: GroupSpec,
    undo: boolean,
    root = available(directory, spec),
) {
    const area = folder(root, [undo ? "applied" : "draft"]);
    const applied = undo ? journal(directory, area, spec.helper) : undefined;

    if (applied && (applied.undo || found(join(root, "draft")))) {
        throw conflict("Already taken back, or a newer group draft is pending.");
    }

    const base = applied ? reversed(applied) : baseOf(directory, root, spec.helper);

    if (base.schema !== "group-2") {
        throw conflict("Move the old draft aside and begin a fresh group.");
    }

    same(namesOf(base), namesOf(spec));

    const live = sources(directory, base);

    same(base.before, live.inputs);

    const next = sources(directory, base, { root: area, shared: live.shared });

    if (applied) {
        same(applied.before, next.inputs);
    }

    checkChanges(base, live.inputs, next.inputs, undo);
    checkImports(base, next);

    const states = statesOf(base, live.inputs, next.inputs);
    const group: StagedGroup = {
        ...namesOf(base),
        schema: base.schema,
        id: base.id,
        ...(applied && { appliedVersion: applied.version, reverses: base.reverses }),
        states,
        version: version(base, states, undo),
        undo,
        baseShared: live.inputs.shared,
        stages: base.members.map((file) =>
            keepRestore({
                file,
                files: next.own.get(file)!,
                digests: next.inputs.own[file]!,
                base: live.inputs.own[file]!,
                changes: differences(live.inputs.own[file]!, next.inputs.own[file]!),
                undo,
                first: false,
                shared: next.shared,
                sharedDigests: next.inputs.shared,
                // An Undo gives each member's hooks what they kept when the group went live.
                ...(applied?.extra?.[file] && { recorded: applied.extra[file] }),
            }),
        ),
    };

    return { root, base, group, live, next };
}
