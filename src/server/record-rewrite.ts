/** Author code runs between prior() and saveRecords(), never under a host fence or on a Durable draft. */
import { HttpError } from "./errors.ts";
import { exact, rowId } from "./record-fields.ts";
import { checkFields, type History } from "./record-schema.ts";
import { type Audience, type SavedRows, stamp } from "./record-rows.ts";

export function requireManager(audience: Audience) {
    if (!audience.manage || !audience.owner || audience.others?.length) {
        throw new HttpError(403, "Only the declaring owner's route can rewrite records.");
    }
}

/** Keep the actual stored shape for foreign-key checks while a sibling awaits its own rewrite. */
export function beforeRewrite(full: History, saved?: Readonly<SavedRows>) {
    return saved && full.versions.slice(saved.version).some((step) => step.rewrite)
        ? { ...full, versions: full.versions.slice(0, saved.version) }
        : full;
}

export function requireRewrite(full: History, saved?: Readonly<SavedRows>) {
    const prior = beforeRewrite(full, saved);

    if (prior === full) {
        throw new HttpError(409, "No stored version needs a rewrite.");
    }

    return prior;
}

/** Copy and validate all fields before the first await. No aliases, additions or grant changes. */
export function checkedRewrite(input: unknown, reader: History) {
    const seen = new Set<string>();

    if (!Array.isArray(input) || input.length > 100_000) {
        throw new HttpError(400, "Give all rewritten records.");
    }

    return Array.from(input, (row) => {
        if (!exact(row, ["id", "fields"]) || !rowId(row.id) || seen.has(row.id)) {
            throw new HttpError(400, "Give each rewritten id and its fields once.");
        }

        seen.add(row.id);

        return { replace: row.id, fields: checkFields(row.fields, reader.versions, false) };
    });
}

/** Verified original rows on entry. The ordinary edit path will rotate grants and check every replacement. */
export function startRewrite(data: SavedRows, full: History, edits: readonly object[]) {
    if (
        Object.keys(data.rows).length !== edits.length ||
        edits.some(
            (edit) =>
                !(
                    "replace" in edit &&
                    typeof edit.replace === "string" &&
                    Object.hasOwn(data.rows, edit.replace)
                ),
        )
    ) {
        throw new HttpError(409, "Rewrite every current row without changing its id.");
    }

    // Do not retain any fields of the old schema in a replacement. Keep ids, order and grants intact.
    for (const id of Object.keys(data.rows)) {
        data.rows[id] = {};
    }

    data.version = full.versions.length;
    data.schema = stamp(full, data.version);
}
