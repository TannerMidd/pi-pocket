/** Links never grant access. The target row must be readable by every reader of the source row. */
import { HttpError } from "./errors.ts";
import { reference } from "./record-fields.ts";
import type { Audience, checkedChanges, SavedRows } from "./record-rows.ts";
import type { History } from "./record-schema.ts";
import type { RecordBinding } from "./record-stores.ts";

/** Resolve after every declaration is known. Old writers must also enforce fields outside their projection. */
export function bindReferences(bindings: RecordBinding[]) {
    for (const binding of bindings) {
        const { reader, stored } = binding;
        const targets = new Set<RecordBinding>();

        for (const step of [...reader.versions, ...(stored?.versions ?? [])]) {
            for (const field of Object.values(step.fields)) {
                const name = reference(field);

                if (!name) {
                    continue;
                }

                const target = bindings.find((item) => item.reader.name === name);

                if (!target || target.reader.scope !== reader.scope || target.token) {
                    throw new HttpError(
                        409,
                        "web.records: declare the reference target in this module and scope.",
                    );
                }

                if (!reader.grants && target.reader.grants) {
                    throw new HttpError(
                        409,
                        "web.records: references to a protected collection require grants on both collections.",
                    );
                }

                targets.add(target);
            }
        }

        binding.targets = [...targets];
    }
}

/** A delegated caller cannot read a link to a collection it cannot itself read. Follow cycles only once. */
export function linkedCollections(binding: RecordBinding) {
    const sets = new Set([binding]);

    for (const set of sets) {
        for (const target of set.targets ?? []) {
            sets.add(target);
        }
    }

    return [...sets];
}

type Write = { name: string; audience: Audience; edits: ReturnType<typeof checkedChanges> };

function invalidLink() {
    return new HttpError(409, "Check the linked records and their sharing. Nothing was saved.");
}

// Only explain a grant the declaring module's owner actually tried to change. For filtered
// writers, even the existence of a target or another reader must stay private.
function changedGrant(
    writes: readonly Write[] | undefined,
    name: string,
    row: string,
    user: string,
) {
    const write = writes?.find((each) => each.name === name);

    return (
        write?.audience.manage &&
        write.edits.some(
            (edit) => "grant" in edit && "user" in edit && edit.grant === row && edit.user === user,
        )
    );
}

/** Inspect both ends of each changed link, including incoming links on target removal or revocation. */
export function checkReferences(
    catalog: readonly History[],
    rows: ReadonlyMap<string, Readonly<SavedRows>>,
    writes?: readonly Write[],
) {
    for (const source of catalog) {
        const data = rows.get(source.name);

        if (!data) {
            continue;
        }

        // An untouched sibling can still hold an older version that needs an explicit rewrite.
        for (const [key, field] of Object.entries(source.versions[data.version - 1]!.fields)) {
            const name = reference(field);

            if (
                !name ||
                (writes && !writes.some((set) => set.name === source.name || set.name === name))
            ) {
                continue;
            }

            const target = rows.get(name);

            for (const [id, fields] of Object.entries(data.rows)) {
                const value = fields[key];

                if (value === undefined) {
                    continue;
                }

                if (typeof value !== "string" || !target || !Object.hasOwn(target.rows, value)) {
                    throw invalidLink();
                }

                if (!target.grants) {
                    continue;
                }

                const grants = data.grants?.[id]?.users;

                if (!grants) {
                    throw invalidLink();
                }

                // Compare grant sources, not today's expanded user sets. A later roster or place
                // change must not give a source reader a hidden target id.
                const from = data.grants![id]!;
                const to = target.grants[value]!;

                if (
                    (from.place && from.place !== to.place) ||
                    Object.keys(from.groups ?? {}).some((group) => !to.groups?.[group])
                ) {
                    throw invalidLink();
                }

                const readers = to.users;
                const missing = Object.keys(grants).find((user) => !Object.hasOwn(readers, user));

                if (missing === undefined) {
                    continue;
                }

                if (changedGrant(writes, source.name, id, missing)) {
                    throw new HttpError(
                        409,
                        `Share the linked record in “${name}” with this person first. Nothing was saved.`,
                    );
                }

                if (changedGrant(writes, name, value, missing)) {
                    throw new HttpError(
                        409,
                        `This person can still read a linked record in “${source.name}”. Revoke access to that record first. Nothing was saved.`,
                    );
                }

                throw invalidLink();
            }
        }
    }
}
