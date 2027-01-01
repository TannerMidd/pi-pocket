/** Closed, declarative migrations. No code from an extension runs against a record here. */
import type { RecordOptions, RecordVersion } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import { applyOps, checkOps, migrationDefaults, plainArray, projectFields } from "./record-ops.ts";
import {
    exact,
    plain,
    validName,
    SIZE,
    fieldType,
    sameField,
    optional,
    scalar,
    reference,
    recordLimits,
    widerLimit,
} from "./record-fields.ts";

export type Fields = Record<string, string | boolean | number>;
export type History = {
    name: string;
    versions: RecordVersion[];
    mode?: "adopt";
    primaryKind?: string;
    scope?: "app";
    grants?: true;
};

export const SETS = 16;

/** An opt-in at any version covers later writers, including older code using a compatible projection. */
export function large(set: History, through = set.versions.length) {
    return set.versions.some((step) => step.version <= through && step.large);
}

/** Index contents are derived. Only their complete ordered column definitions belong in the history. */
function indexDefinitions(value: unknown, fields: RecordVersion["fields"]) {
    const { indexes: most, width } = recordLimits();

    if (!plain(value) || Object.keys(value).length > most) {
        invalid(`declare up to ${most} named indexes${widerLimit("indexes")}`);
    }

    const indexes: Record<string, string[]> = {};

    for (const name of Object.keys(value).sort()) {
        const columns = value[name];

        if (
            !validName(name) ||
            !plainArray(columns, width) ||
            !columns.length ||
            new Set(columns).size !== columns.length ||
            !columns.every((key): key is string => validName(key) && Object.hasOwn(fields, key))
        ) {
            invalid("an index needs a name and distinct fields of this version");
        }

        indexes[name] = [...columns];
    }

    return indexes;
}

export type RecordPolicy = Pick<RecordOptions, "services" | "tools">;

export { exact, plain, SIZE } from "./record-fields.ts";

/** The most service consumers or tools of one declaration: the beta 3 bound, not a schema width. */
const PERMISSIONS = 32;

function invalid(problem: string, mode?: History["mode"]): never {
    const method = mode === "adopt" ? "web.adoptRecords" : "web.records";

    throw new HttpError(409, `${method}: ${problem}`);
}

/** Copy once, in a canonical order. Keep neither references nor callbacks supplied by the module. */
export function history(
    name: unknown,
    versions: unknown,
    adoption?: { module: string; kind: unknown },
    options?: Pick<RecordOptions, "scope" | "grants">,
): History {
    const { width, historyBytes } = recordLimits();

    if (
        !validName(name) ||
        !Array.isArray(versions) ||
        !versions.length ||
        versions.length > width
    ) {
        invalid(
            `give one stable name and up to ${width} versions starting at 1${widerLimit("width")}`,
        );
    }

    if (!plainArray(versions, width)) {
        invalid("give an array of versions without other properties");
    }

    const ordered: RecordVersion[] = [];
    let prior: RecordVersion["fields"] = {};

    for (const step of versions) {
        const version = ordered.length + 1;

        if (!plain(step) || step.version !== version) {
            invalid(`expected version ${version}; keep every version in order`);
        }

        const { fields, migrate, earlier } = step;
        const ops = Object.hasOwn(step, "ops");
        const rewrite = step.rewrite === true;
        const indexed = Object.hasOwn(step, "indexes");
        const keys = ["version", "fields"];

        if (!adoption && indexed) {
            keys.push("indexes");
        }

        if (!adoption && step.large === true) {
            keys.push("large");
        }

        if (ops && adoption) {
            invalid("use only additive migrate defaults on the adoption bridge", "adopt");
        }

        if (version > 1) {
            keys.push(ops ? "ops" : rewrite && !adoption ? "rewrite" : "migrate", "earlier");
        }

        if (!exact(step, keys) || !plain(fields)) {
            invalid(
                `version ${version} needs fields${version === 1 ? "" : ", migrate, ops or rewrite, and earlier"}`,
            );
        }

        const names = Object.keys(fields).sort();

        if (names.length > width) {
            invalid(`version ${version} exceeds ${width} fields${widerLimit("width")}`);
        }

        const next: Record<string, RecordVersion["fields"][string]> = {};

        for (const key of names) {
            const type = fieldType(fields[key]);

            if (!validName(key) || !type || (adoption && typeof type !== "string")) {
                invalid(`invalid field name or type in version ${version}`);
            }

            next[key] = type;
        }

        const options = {
            ...(indexed ? { indexes: indexDefinitions(step.indexes, next) } : {}),
            ...(step.large === true ? { large: true as const } : {}),
        };

        if (rewrite) {
            if (earlier !== "refuse" || !names.length) {
                invalid('rewrite requires fields and earlier: "refuse"');
            }

            ordered.push({ version, fields: next, rewrite: true, earlier, ...options });
            prior = next;
            continue;
        }

        if (ops) {
            if (earlier !== "project" && earlier !== "refuse") {
                invalid(`version ${version}: earlier must be project or refuse`);
            }

            ordered.push({
                version,
                fields: next,
                ops: checkOps(step.ops, prior, next, earlier, width),
                earlier,
                ...options,
            });
            prior = next;
            continue;
        }

        if (Object.keys(prior).some((key) => !next[key] || !sameField(next[key]!, prior[key]!))) {
            invalid(`version ${version} must keep all previous fields and types`);
        }

        const added = names.filter((key) => !Object.hasOwn(prior, key));

        const altersIndexes =
            JSON.stringify(options.indexes ?? {}) !== JSON.stringify(ordered.at(-1)?.indexes ?? {});

        if (!names.length || (!added.length && !altersIndexes && !options.large)) {
            invalid(`version ${version} must add a field or change indexes or capacity`);
        }

        if (version === 1) {
            ordered.push({ version, fields: next, ...options });
        } else {
            const required = added.filter((key) => !optional(next[key]!));

            if (!exact(migrate, required) || (earlier !== "project" && earlier !== "refuse")) {
                invalid(
                    `version ${version}: migrate must default only new required fields; earlier must be project or refuse`,
                );
            }

            const defaults: Fields = {};

            for (const key of required) {
                const value = migrate[key];

                if (reference(next[key]!) || !scalar(value, next[key]!)) {
                    invalid(`wrong migration default type in version ${version}`);
                }

                defaults[key] = value;
            }

            ordered.push({ version, fields: next, migrate: defaults, earlier, ...options });
        }

        prior = next;
    }

    const checked: History = { name, versions: ordered };

    if (adoption) {
        if (
            adoption.kind !== `x.${adoption.module}.${name}` ||
            Object.hasOwn(ordered[0]!.fields, "id")
        ) {
            invalid(
                "use this module's exact primary kind and omit the v1 row id from fields",
                "adopt",
            );
        }

        checked.mode = "adopt";
        checked.primaryKind = adoption.kind;
    }

    if (options?.scope === "app") {
        checked.scope = "app";
    }

    if (options?.grants) {
        checked.grants = true;
    }

    const budget = adoption ? SIZE : historyBytes;

    if (Buffer.byteLength(JSON.stringify(checked)) > budget) {
        invalid(
            `the history exceeds ${budget} bytes of JSON${adoption ? "" : widerLimit("historyBytes")}`,
        );
    }

    // Defaults must also stay bounded after a split, conversion or join.
    if (Buffer.byteLength(JSON.stringify(migrationDefaults(ordered))) > SIZE) {
        invalid(`the resulting defaults exceed ${SIZE} bytes of JSON`);
    }

    return checked;
}

/** Object form fails closed on older hosts that only accept an array. No authority comes from a name alone. */
export function declaration(name: string, input: readonly RecordVersion[] | RecordOptions) {
    if (Array.isArray(input)) {
        return { reader: history(name, input) };
    }

    if (
        !plain(input) ||
        Object.keys(input).some(
            (key) => !["versions", "scope", "grants", "services", "tools", "typed"].includes(key),
        ) ||
        (input.typed !== undefined && input.typed !== true) ||
        (input.scope !== undefined && input.scope !== "conversation" && input.scope !== "app") ||
        (input.grants !== undefined && typeof input.grants !== "boolean")
    ) {
        invalid("check the record options, scope and grants");
    }

    function permissions(value: unknown, kind: "service" | "tool") {
        const result: Record<string, "read" | "edit"> = Object.create(null);

        if (value !== undefined) {
            if (!plain(value) || Object.keys(value).length > PERMISSIONS) {
                invalid(
                    kind === "service"
                        ? 'give "read" or up to 32 service consumers'
                        : "give up to 32 tool names",
                );
            }

            for (const [key, access] of Object.entries(value)) {
                if (
                    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key) ||
                    (access !== "read" && access !== "edit")
                ) {
                    invalid("give an exact name and read or edit access");
                }

                result[key] = access;
            }
        }

        return result;
    }

    return {
        reader: history(name, input.versions, undefined, {
            scope: input.scope,
            grants: input.grants,
        }),
        services:
            input.services === "read" ? ("read" as const) : permissions(input.services, "service"),
        tools: permissions(input.tools, "tool"),
    };
}

/** Bind the exact common prefix, including defaults and rollback decisions. Never truncate the history on disk. */
export function compatible(candidate: History | undefined, stored: History): History {
    const restore =
        stored.mode === "adopt"
            ? "restore the declaration with its original name and primary document kind"
            : undefined;

    if (!candidate || candidate.name !== stored.name) {
        invalid(
            restore ?? "restore the declaration with its original record set name",
            stored.mode,
        );
    }

    if (candidate.mode !== stored.mode || candidate.primaryKind !== stored.primaryKind) {
        invalid(restore ?? "restore the original storage mode and primary document", stored.mode);
    }

    if (candidate.scope !== stored.scope || candidate.grants !== stored.grants) {
        invalid("restore the original scope and item grants");
    }

    for (const step of stored.versions) {
        const next = candidate.versions[step.version - 1];

        if (next === undefined) {
            if (step.earlier !== "project") {
                invalid(
                    `stored version ${step.version} needs newer code; restore its history${stored.mode ? "" : " or turn the extension off and review Recover records in Extensions"}`,
                    stored.mode,
                );
            }
        } else if (JSON.stringify(step) !== JSON.stringify(next)) {
            invalid(
                `version ${step.version} changed in place; restore it and append a version`,
                stored.mode,
            );
        }
    }

    return candidate.versions.length >= stored.versions.length ? candidate : stored;
}

/** Validate the whole record. Charge only non-default additions, so every permitted migration still fits. */
export function checkFields(value: unknown, versions: RecordVersion[], stored: boolean): Fields {
    const fields = versions.at(-1)!.fields;
    const names = Object.keys(fields);
    const fail = () =>
        new HttpError(
            stored ? 409 : 400,
            stored
                ? "Stored record does not match its schema."
                : "Check the record's fields, types and size.",
        );

    if (!plain(value) || Object.keys(value).some((key) => !Object.hasOwn(fields, key))) {
        throw fail();
    }

    const copy: Fields = {};

    for (const key of names) {
        const type = fields[key]!;

        if (optional(type) && !Object.hasOwn(value, key)) {
            continue;
        }

        const item = value[key];

        if (!Object.hasOwn(value, key) || !scalar(item, type)) {
            throw fail();
        }

        copy[key] = item;
    }

    const charged = { ...copy };

    for (const [key, item] of Object.entries(migrationDefaults(versions))) {
        if (copy[key] === item) {
            delete charged[key];
        }
    }

    if (Buffer.byteLength(JSON.stringify(charged)) > SIZE) {
        throw fail();
    }

    return copy;
}

/** Forward from a verified version. A writer using an older projection changes only fields it can see. */
export function advance(fields: Fields, from: number, full: History): Fields {
    let next = { ...fields };

    for (const step of full.versions.slice(from)) {
        if (step.rewrite) {
            throw new HttpError(409, "This collection needs an owner rewrite before use.");
        }

        applyOps(next, step);

        if (step.ops) {
            next = checkFields(next, full.versions.slice(0, step.version), true);
        }
    }

    return next;
}

export { projectFields as project };
