/**
 * The registry of knot types and knot interfaces. A module declares its own types only, as `<module>.<name>`; `pocket.*`
 * is the app's. A type stays known after its module goes, as unavailable, so its knots still show and the host can still
 * move, archive, and delete them. Each version of a module registers again; the newest live one counts.
 */
import type {
    KnotCapabilitySpec,
    KnotInterfaceSpec,
    KnotSummary,
    KnotTypeSpec,
} from "./api/knots.ts";
import { atLeast, isKnotRole, type KnotRole } from "./knot-roles.ts";

/** A module's or the app's version that registered a type: live while it runs. */
export interface KnotOwner {
    readonly module: string;
    /** True while this version is the one that runs (or can still become it). */
    live(): boolean;
}

export type KnotPrincipal = "people" | "agents";

export interface KnotTypeEntry {
    readonly id: string;
    readonly module: string;
    readonly spec: KnotTypeSpec;
    readonly owner: KnotOwner;
}

const NAME = /^[a-z][a-z0-9-]{0,47}$/;
const MODULE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CAPABILITY = /^[a-z][a-z0-9-]{0,31}$/;
const INTERFACE = /^cap:[a-z][a-z0-9-]{0,63}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

export const MAX_CAPABILITIES = 32;
export const MAX_ACTIONS = 32;
export const MAX_SUMMARY_FIELDS = 8;
const MAX_INTERFACES = 16;

const text = (value: unknown, most: number) =>
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= most &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value);

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;

function refuse(what: string, why: string): never {
    throw new Error(`${what}: ${why}`);
}

function checkField(what: string, name: string, field: unknown): void {
    const scalar = (type: unknown) => type === "string" || type === "number" || type === "boolean";

    if (!FIELD.test(name)) {
        refuse(what, `summary field ${name} needs a name of letters, digits and _`);
    }

    if (scalar(field)) {
        return;
    }

    if (record(field) && "enum" in field) {
        const values = field.enum;

        if (
            Array.isArray(values) &&
            values.length > 0 &&
            values.length <= 64 &&
            values.every((value) => text(value, 80))
        ) {
            return;
        }
    }

    if (record(field) && scalar(field.type) && field.optional === true) {
        return;
    }

    refuse(what, `summary field ${name} is a string, number, boolean, or enum`);
}

function checkCapability(what: string, name: string, spec: unknown, names: Set<string>): void {
    if (!CAPABILITY.test(name)) {
        refuse(what, `capability ${name} needs a kebab-case name`);
    }

    const capability = spec as KnotCapabilitySpec;

    if (
        !record(spec) ||
        !text(capability.label, 80) ||
        !isKnotRole(capability.atLeast) ||
        (capability.atLeast as string) === "none" ||
        (capability.for !== undefined && !["people", "agents", "all"].includes(capability.for)) ||
        (capability.implies !== undefined &&
            (!Array.isArray(capability.implies) ||
                !capability.implies.every((each) => names.has(each))))
    ) {
        refuse(
            what,
            `capability ${name} needs a label, atLeast a role, and implies only its type's capabilities`,
        );
    }
}

/** Checks a type's declaration and gives a frozen copy. Throws a message that names what is wrong. */
export function checkTypeSpec(module: string, spec: unknown): KnotTypeSpec {
    const what = "web.defineKnotType";

    if (!record(spec)) {
        refuse(what, "give it a knot type spec");
    }

    const given = spec as unknown as KnotTypeSpec;

    if (typeof given.name !== "string" || !NAME.test(given.name)) {
        refuse(what, "name is kebab-case: lower-case letters, digits and -");
    }

    if (!MODULE.test(module)) {
        refuse(what, `rename the module ${module}: letters, digits, - and _`);
    }

    if (
        !Number.isSafeInteger(given.schemaVersion) ||
        given.schemaVersion < 1 ||
        !text(given.title, 80) ||
        (given.description !== "" && !text(given.description, 500)) ||
        (given.icon !== undefined && !text(given.icon, 64)) ||
        (given.category !== "content" && given.category !== "configuration") ||
        (given.override !== undefined && typeof given.override !== "boolean") ||
        (given.liveHub !== undefined && typeof given.liveHub !== "boolean")
    ) {
        refuse(
            what,
            "give it a schemaVersion of 1 or more, a title (1 to 80 characters), a description, and a category",
        );
    }

    if (
        given.interfaces !== undefined &&
        (!Array.isArray(given.interfaces) ||
            given.interfaces.length > MAX_INTERFACES ||
            !given.interfaces.every((each) => typeof each === "string" && INTERFACE.test(each)))
    ) {
        refuse(what, "interfaces are cap:<kebab-name>");
    }

    const capabilities = record(given.capabilities)
        ? given.capabilities
        : refuse(what, "give it capabilities");
    const names = new Set(Object.keys(capabilities));

    if (names.size === 0 || names.size > MAX_CAPABILITIES) {
        refuse(what, `give it 1 to ${MAX_CAPABILITIES} capabilities`);
    }

    for (const [name, capability] of Object.entries(capabilities)) {
        checkCapability(what, name, capability, names);
    }

    const actions = record(given.actions) ? given.actions : refuse(what, "give it actions");

    if (Object.keys(actions).length > MAX_ACTIONS) {
        refuse(what, `give it ${MAX_ACTIONS} actions at most`);
    }

    for (const [name, action] of Object.entries(actions)) {
        if (
            !CAPABILITY.test(name) ||
            !record(action) ||
            typeof action.handler !== "function" ||
            !names.has(action.capability) ||
            (action.replay !== undefined && action.replay !== "safe" && action.replay !== "unsafe")
        ) {
            refuse(
                what,
                `action ${name} needs a kebab-case name, a handler, and a capability of its type`,
            );
        }

        if (
            (action.inspector !== undefined && typeof action.inspector !== "boolean") ||
            (action.danger !== undefined && !text(action.danger, 300))
        ) {
            refuse(
                what,
                `action ${name}: inspector is true or false, danger a text of 300 characters at most`,
            );
        }
    }

    const fields = given.summaryFields ?? {};

    if (!record(fields) || Object.keys(fields).length > MAX_SUMMARY_FIELDS) {
        refuse(what, `give it ${MAX_SUMMARY_FIELDS} summary fields at most`);
    }

    for (const [name, field] of Object.entries(fields)) {
        checkField(what, name, field);
    }

    const make = given.make;

    if (
        make !== undefined &&
        (!record(make) ||
            !isKnotRole(make.atLeast) ||
            (make.atLeast as string) === "none" ||
            (make.for !== undefined && !["people", "agents", "all"].includes(make.for)))
    ) {
        refuse(what, "make needs atLeast a role");
    }

    const storage = given.storage;

    if (
        !record(storage) ||
        !["envelope", "records", "store", "durable-state"].includes(storage.mode) ||
        (storage.mode === "records" && !text(storage.collection, 64))
    ) {
        refuse(what, "storage is envelope, records (with a collection), store, or durable-state");
    }

    const lifecycle = given.lifecycle;

    if (
        lifecycle !== undefined &&
        (!record(lifecycle) ||
            Object.entries(lifecycle).some(
                ([key, run]) =>
                    !["onCreate", "onDelete", "onMove"].includes(key) || typeof run !== "function",
            ))
    ) {
        refuse(what, "lifecycle has onCreate, onDelete, and onMove functions only");
    }

    return Object.freeze({ ...given });
}

export function checkInterfaceSpec(spec: unknown): KnotInterfaceSpec {
    const what = "web.defineKnotInterface";
    const given = spec as KnotInterfaceSpec;

    if (
        !record(spec) ||
        typeof given.capability !== "string" ||
        !INTERFACE.test(given.capability) ||
        !text(given.version, 32) ||
        !Array.isArray(given.requiredCapabilities) ||
        !given.requiredCapabilities.every((each) => CAPABILITY.test(each)) ||
        !Array.isArray(given.requiredActions) ||
        !given.requiredActions.every((each) => CAPABILITY.test(each))
    ) {
        refuse(
            what,
            "give it a capability (cap:<kebab-name>), a version, and the required capabilities and actions",
        );
    }

    return Object.freeze({
        capability: given.capability,
        version: given.version,
        requiredCapabilities: Object.freeze([...given.requiredCapabilities]),
        requiredActions: Object.freeze([...given.requiredActions]),
    });
}

/**
 * The capabilities a role holds on a type, for people or for agents: each whose `atLeast` the role reaches and whose
 * `for` admits the principal, with what they imply (also only those the principal may hold).
 */
export function grantedCapabilities(
    spec: KnotTypeSpec | undefined,
    role: KnotRole,
    principal: KnotPrincipal,
): Set<string> {
    const granted = new Set<string>();

    if (spec === undefined || role === "none") {
        return granted;
    }

    const capabilities = spec.capabilities;

    const admits = (capability: KnotCapabilitySpec) => {
        const audience = capability.for ?? "all";

        return audience === "all" || audience === principal;
    };

    const add = (name: string) => {
        const capability = Object.hasOwn(capabilities, name) ? capabilities[name] : undefined;

        if (capability === undefined || granted.has(name) || !admits(capability)) {
            return;
        }

        granted.add(name);
        capability.implies?.forEach(add);
    };

    for (const [name, capability] of Object.entries(capabilities)) {
        if (atLeast(role, capability.atLeast)) {
            add(name);
        }
    }

    return granted;
}

export class KnotTypes {
    /** Each type's versions that registered it, oldest first. */
    readonly #types = new Map<string, KnotTypeEntry[]>();
    /** The last declaration of each type: what an unavailable type still shows (its title, its actions). */
    readonly #last = new Map<string, KnotTypeEntry>();
    readonly #interfaces = new Map<string, { spec: KnotInterfaceSpec; owner: KnotOwner }[]>();
    readonly #listeners = new Set<(type: string) => void>();

    /** Registers a type for one version of its module. Gives the type's id and how to take it out again. */
    define(module: string, spec: unknown, owner: KnotOwner, builtIn = false): KnotTypeEntry {
        const checked = checkTypeSpec(module, spec);

        if (module === "pocket" && !builtIn) {
            refuse("web.defineKnotType", "pocket.* knot types are the app's own");
        }

        const id = `${module}.${checked.name}`;
        const versions = this.#types.get(id) ?? [];

        if (versions.some((each) => each.owner === owner)) {
            refuse("web.defineKnotType", `${id} is declared once in each version`);
        }

        const entry: KnotTypeEntry = Object.freeze({ id, module, spec: checked, owner });

        versions.push(entry);
        this.#types.set(id, versions);
        this.#last.set(id, entry);
        this.#changed(id);

        return entry;
    }

    /** Takes one version's types and interfaces out: what it registered becomes unavailable unless a newer one runs. */
    release(owner: KnotOwner): void {
        for (const [id, versions] of this.#types) {
            const left = versions.filter((each) => each.owner !== owner);

            if (left.length !== versions.length) {
                this.#types.set(id, left);
                this.#changed(id);
            }
        }

        for (const [id, versions] of this.#interfaces) {
            const left = versions.filter((each) => each.owner !== owner);

            if (left.length === 0) {
                this.#interfaces.delete(id);
            } else {
                this.#interfaces.set(id, left);
            }
        }
    }

    /** The type's live declaration, or undefined while its module is off, gone, or never declared it. */
    live(id: string): KnotTypeEntry | undefined {
        const versions = this.#types.get(id) ?? [];

        for (let at = versions.length - 1; at >= 0; at--) {
            if (versions[at]!.owner.live()) {
                return versions[at];
            }
        }

        return undefined;
    }

    /** Every type that ever registered while the server ran, with whether it is live now. */
    list(): { id: string; entry: KnotTypeEntry | undefined; last: KnotTypeEntry }[] {
        return [...this.#last.entries()].map(([id, last]) => ({ id, entry: this.live(id), last }));
    }

    defineInterface(module: string, spec: unknown, owner: KnotOwner): KnotInterfaceSpec {
        const checked = checkInterfaceSpec(spec);
        const versions = this.#interfaces.get(checked.capability) ?? [];
        const other = versions.find((each) => each.owner.live() && each.owner.module !== module);

        if (other !== undefined) {
            refuse(
                "web.defineKnotInterface",
                `${checked.capability} is declared by the module ${other.owner.module}`,
            );
        }

        versions.push({ spec: checked, owner });
        this.#interfaces.set(checked.capability, versions);

        return checked;
    }

    interfaceSpec(capability: string): KnotInterfaceSpec | undefined {
        const versions = this.#interfaces.get(capability) ?? [];

        for (let at = versions.length - 1; at >= 0; at--) {
            if (versions[at]!.owner.live()) {
                return versions[at]!.spec;
            }
        }

        return undefined;
    }

    /**
     * Whether a type implements an interface: it lists it and, while someone declares the interface, has each required
     * capability and action. An interface no one declares is only a name.
     */
    implementsInterface(spec: KnotTypeSpec, capability: string): boolean {
        if (!spec.interfaces?.includes(capability)) {
            return false;
        }

        const declared = this.interfaceSpec(capability);

        return (
            declared === undefined ||
            (declared.requiredCapabilities.every((name) =>
                Object.hasOwn(spec.capabilities, name),
            ) &&
                declared.requiredActions.every((name) => Object.hasOwn(spec.actions, name)))
        );
    }

    /** Hear when a type's live declaration may have changed. */
    onChange(listener: (type: string) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    #changed(id: string): void {
        for (const listener of this.#listeners) {
            try {
                listener(id);
            } catch {
                // A listener's failure must not stop a module from loading.
            }
        }
    }
}

/** Checks a summary against a type's fields: only declared fields, of their types. */
export function checkSummary(spec: KnotTypeSpec | undefined, summary: unknown): KnotSummary {
    if (summary === undefined) {
        return {};
    }

    if (!record(summary)) {
        throw new Error("A knot summary is an object of declared fields.");
    }

    const fields = spec?.summaryFields ?? {};
    const out: KnotSummary = {};

    for (const [name, value] of Object.entries(summary)) {
        const field = Object.hasOwn(fields, name) ? fields[name] : undefined;

        if (field === undefined) {
            throw new Error(`${name} is not a summary field of this knot type.`);
        }

        const type =
            typeof field === "string"
                ? field
                : "enum" in field
                  ? "string"
                  : "type" in field
                    ? field.type
                    : "ref";

        if (
            typeof value !== type ||
            (typeof value === "string" && value.length > 200) ||
            (typeof value === "number" && !Number.isFinite(value)) ||
            (typeof field === "object" && "enum" in field && !field.enum.includes(value as string))
        ) {
            throw new Error(`${name} does not fit its summary field.`);
        }

        out[name] = value as string | number | boolean;
    }

    return out;
}
