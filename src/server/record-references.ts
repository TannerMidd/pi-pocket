/** Links never grant access. The target row must be readable by every reader of the source row. */
import { HttpError } from "./errors.ts";
import { reference } from "./record-fields.ts";
import type { SavedRows } from "./record-rows.ts";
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

/** Inspect both ends of each changed link, including incoming links on target removal or revocation. */
export function checkReferences(
    catalog: readonly History[],
    rows: ReadonlyMap<string, Readonly<SavedRows>>,
    changed?: ReadonlySet<string>,
) {
    for (const source of catalog) {
        const data = rows.get(source.name);

        if (!data) {
            continue;
        }

        for (const [key, field] of Object.entries(source.versions.at(-1)!.fields)) {
            const name = reference(field);

            if (!name || (changed && !changed.has(source.name) && !changed.has(name))) {
                continue;
            }

            const target = rows.get(name);

            for (const [id, fields] of Object.entries(data.rows)) {
                const value = fields[key];

                if (value === undefined) {
                    continue;
                }

                const grants = data.grants?.[id]?.users;

                if (
                    typeof value !== "string" ||
                    !target ||
                    !Object.hasOwn(target.rows, value) ||
                    (target.grants &&
                        (!grants ||
                            Object.keys(grants).some(
                                (actor) => !Object.hasOwn(target.grants![value]!.users, actor),
                            )))
                ) {
                    // Hidden and absent targets (and readers missing a grant) are indistinguishable.
                    throw new HttpError(
                        409,
                        "Check the linked records and their sharing. Nothing was saved.",
                    );
                }
            }
        }
    }
}
