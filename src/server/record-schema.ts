/** Closed, declarative migrations. A transition must work for every valid old row, without running module code. */
import type { RecordOptions, RecordVersion } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";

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
export type RecordPolicy = Pick<RecordOptions, "services" | "tools">;

// Bound the complete declaration too: its defaults can occur in every row. Sizes count UTF-8 bytes.
export const SIZE = 4096;
const WIDTH = 32;
const NAME = /^[A-Za-z][a-zA-Z0-9_-]*$/;

export function plain(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
        Reflect.ownKeys(value).every((key) => {
            const property = Object.getOwnPropertyDescriptor(value, key);

            return typeof key === "string" && property?.enumerable === true && "value" in property;
        })
    );
}

/** Require all and only these own properties. Never fill a missing field from a prototype. */
export function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
    return (
        plain(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.hasOwn(value, key))
    );
}

function validName(key: unknown): key is string {
    return (
        typeof key === "string" &&
        NAME.test(key) &&
        !Object.hasOwn(Object.prototype, key) &&
        key !== "prototype"
    );
}

function scalar(value: unknown, type: unknown): value is Fields[string] {
    return (
        typeof value === type &&
        (type !== "number" || (Number.isFinite(value) && !Object.is(value, -0))) &&
        (typeof value !== "string" || Buffer.byteLength(value) <= SIZE)
    );
}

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
    if (
        !validName(name) ||
        !Array.isArray(versions) ||
        !versions.length ||
        versions.length > WIDTH
    ) {
        invalid("give one stable name and up to 32 versions starting at 1");
    }

    if (
        Object.keys(versions).length !== versions.length ||
        Reflect.ownKeys(versions).length !== versions.length + 1
    ) {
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
        const keys = ["version", "fields"];

        if (version > 1) {
            keys.push("migrate", "earlier");
        }

        if (!exact(step, keys) || !plain(fields)) {
            invalid(
                `version ${version} needs fields${version === 1 ? " only" : ", migrate and earlier"}`,
            );
        }

        const names = Object.keys(fields).sort();

        if (names.length > WIDTH) {
            invalid(`version ${version} exceeds ${WIDTH} fields`);
        }

        const next: Record<string, RecordVersion["fields"][string]> = {};

        for (const key of names) {
            const type = fields[key];

            if (!validName(key) || (type !== "string" && type !== "number" && type !== "boolean")) {
                invalid(`invalid field name or scalar type in version ${version}`);
            }

            next[key] = type;
        }

        if (Object.keys(prior).some((key) => next[key] !== prior[key])) {
            invalid(`version ${version} must keep all previous fields and types`);
        }

        const added = names.filter((key) => !Object.hasOwn(prior, key));

        if (!added.length) {
            invalid(`version ${version} must add at least one field`);
        }

        if (version === 1) {
            ordered.push({ version, fields: next });
        } else {
            if (!exact(migrate, added) || (earlier !== "project" && earlier !== "refuse")) {
                invalid(
                    `version ${version}: migrate must default only the added fields; earlier must be project or refuse`,
                );
            }

            const defaults: Fields = {};

            for (const key of added) {
                const value = migrate[key];

                if (!scalar(value, next[key])) {
                    invalid(`wrong migration default type in version ${version}`);
                }

                defaults[key] = value;
            }

            ordered.push({ version, fields: next, migrate: defaults, earlier });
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

    if (Buffer.byteLength(JSON.stringify(checked)) > SIZE) {
        invalid(`the history exceeds ${SIZE} bytes of JSON`);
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
            (key) => !["versions", "scope", "grants", "services", "tools"].includes(key),
        ) ||
        (input.scope !== undefined && input.scope !== "conversation" && input.scope !== "app") ||
        (input.grants !== undefined && typeof input.grants !== "boolean")
    ) {
        invalid("check the record options, scope and grants");
    }

    function permissions(value: unknown, kind: "service" | "tool") {
        const result: Record<string, "read" | "edit"> = Object.create(null);

        if (value !== undefined) {
            if (!plain(value) || Object.keys(value).length > WIDTH) {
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
                    `stored version ${step.version} needs newer code; restore its history`,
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

    if (!exact(value, names)) {
        throw fail();
    }

    const copy: Fields = {};

    for (const key of names) {
        const item = value[key];

        if (!scalar(item, fields[key])) {
            throw fail();
        }

        copy[key] = item;
    }

    const charged = { ...copy };

    for (const { migrate } of versions) {
        for (const [key, item] of Object.entries(migrate ?? {})) {
            if (copy[key] === item) {
                delete charged[key];
            }
        }
    }

    if (Buffer.byteLength(JSON.stringify(charged)) > SIZE) {
        throw fail();
    }

    return copy;
}

/** Forward from a verified version. A writer using an older projection changes only fields it can see. */
export function advance(fields: Fields, from: number, full: History): Fields {
    const next = { ...fields };

    for (const { migrate } of full.versions.slice(from)) {
        Object.assign(next, migrate);
    }

    return next;
}

export function project(fields: Fields, reader: History): Fields {
    return Object.fromEntries(
        Object.keys(reader.versions.at(-1)!.fields).map((key) => [key, fields[key]!]),
    );
}
