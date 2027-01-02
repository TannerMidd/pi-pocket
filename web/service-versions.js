// Browser services opt in with a named export. The loader owns their lifetime. This file has no
// store, setup, listeners or transport. A table contains code, never a module record or a `pocket`.
const prepared = new WeakMap();
const method = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const version = (n) => Number.isSafeInteger(n) && n > 0;

/** What this file refused, by its error: a fixed code and where in the declaration. An error of a module has none. */
const problems = new WeakMap();

/**
 * `{ code, version?, method?, position? }` for an error of `prepareService`, or undefined. `position` counts from 1, in
 * the order that the contract lists its methods. A name or version is the module's own: the reader checks it.
 */
export const serviceProblem = (error) => problems.get(error);

function requireThat(ok, message = "invalid declaration", problem = { code: "declaration" }) {
    if (!ok) {
        const error = new TypeError(`pocketService: ${message}`);

        problems.set(error, problem);

        throw error;
    }
}

// Copy own data fields once. No getters, prototype methods, symbol or hidden entries.
function fields(value, allowed) {
    requireThat(
        value !== null &&
            typeof value === "object" &&
            [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    );

    const copy = Object.create(null);

    for (const name of Reflect.ownKeys(value)) {
        const field = Object.getOwnPropertyDescriptor(value, name);

        requireThat(
            typeof name === "string" &&
                (!allowed || allowed.includes(name)) &&
                field?.enumerable &&
                Object.hasOwn(field, "value"),
        );
        copy[name] = field.value;
    }

    return copy;
}

function names(value) {
    const shape = fields(value);
    const keys = Object.keys(shape);

    requireThat(
        keys.length &&
            keys.every((key) => method.test(key) && key !== "then" && shape[key] === true),
        "list every method as name: true",
        { code: "contract" },
    );

    return keys;
}

// An ordinary function can still give a promise. Check the actual value too, on each call.
function synchronous(fn, where, problem) {
    requireThat(
        typeof fn === "function" &&
            Object.getPrototypeOf(fn) === Function.prototype &&
            !/^class\b/.test(Function.prototype.toString.call(fn)),
        `${where} needs a synchronous function`,
        problem,
    );

    return fn;
}

function tableFor(value) {
    const spec = fields(value, ["version", "contracts", "methods", "accepts"]);
    const current = spec.version;
    const contracts = fields(spec.contracts);
    const native = fields(spec.methods);
    const accepts = Object.hasOwn(spec, "accepts") ? fields(spec.accepts) : Object.create(null);
    const tables = Object.create(null);

    requireThat(version(current) && Object.hasOwn(contracts, current), "missing current contract", {
        code: "current",
    });

    for (const key of Object.keys(contracts)) {
        requireThat(version(+key) && String(+key) === key && +key <= current, "invalid version", {
            code: "version",
        });
        contracts[key] = Object.freeze(names(contracts[key]));
    }

    for (const [index, name] of contracts[current].entries()) {
        synchronous(native[name], `methods.${name}`, {
            code: "method",
            version: current,
            method: name,
            position: index + 1,
        });
    }

    requireThat(Object.keys(native).length === contracts[current].length, "undeclared method", {
        code: "undeclared-method",
        version: current,
    });
    tables[current] = Object.freeze(native);

    for (const [key, required] of Object.entries(contracts)) {
        if (+key === current) {
            continue;
        }

        requireThat(Object.hasOwn(accepts, key), `missing accepts[${key}] or explicit null`, {
            code: "adapter",
            version: +key,
        });

        if (accepts[key] === null) {
            continue;
        }

        const mappings = fields(accepts[key]);

        for (const [index, name] of required.entries()) {
            const where = `accepts[${key}].${name}`;
            const at = { version: +key, method: name, position: index + 1 };

            requireThat(Object.hasOwn(mappings, name), `${where}: missing mapping`, {
                code: "mapping",
                ...at,
            });

            const map = fields(mappings[name], ["to", "args", "result"]);

            requireThat(
                typeof map.to === "string" && Object.hasOwn(native, map.to),
                `${where}: unknown method`,
                { code: "mapping-to", ...at },
            );
            synchronous(map.args, `${where}.args`, { code: "mapping-args", ...at });

            if (Object.hasOwn(map, "result")) {
                synchronous(map.result, `${where}.result`, { code: "mapping-result", ...at });
            }

            mappings[name] = Object.freeze(map);
        }

        requireThat(Object.keys(mappings).length === required.length, "undeclared mapping", {
            code: "undeclared-mapping",
            version: +key,
        });
        tables[key] = Object.freeze(mappings);
    }

    requireThat(
        Object.keys(accepts).length === Object.keys(contracts).length - 1,
        "unknown adapter",
        { code: "undeclared-adapter" },
    );

    return Object.freeze({
        current,
        contracts: Object.freeze(contracts),
        tables: Object.freeze(tables),
    });
}

/** Structural preparation after import, before retiring anything. A staged check and a later load of
 * the same namespace use the very same functions. Compare with the live record each time. */
export function prepareService(loaded, previous) {
    const declaration = Object.getOwnPropertyDescriptor(loaded, "pocketService");

    if (!declaration) {
        return undefined;
    }

    if (!prepared.has(loaded)) {
        prepared.set(loaded, tableFor(declaration.value));
    }

    const next = prepared.get(loaded);

    for (const [key, required] of Object.entries(previous?.contracts ?? {})) {
        const offered = next.contracts[key];

        if (offered) {
            requireThat(
                offered.length === required.length &&
                    required.every((name) => offered.includes(name)),
                `version ${key} changed its methods`,
                { code: "changed", version: +key },
            );
        }
    }

    return next;
}

// Only plain data crosses the call boundary. In particular a callback, provider binding, getter or
// promise is not a result. Copy the argument list before checking the live record a final time.
function data(value, seen = new WeakMap()) {
    if (value == null || ["boolean", "number", "string"].includes(typeof value)) {
        return value;
    }

    if (seen.has(value)) {
        return seen.get(value);
    }

    if (Array.isArray(value)) {
        const copy = [];
        const length = Object.getOwnPropertyDescriptor(value, "length").value;

        requireThat(Reflect.ownKeys(value).length === length + 1);
        seen.set(value, copy);

        for (let i = 0; i < length; i++) {
            const item = Object.getOwnPropertyDescriptor(value, i);

            requireThat(item && Object.hasOwn(item, "value"));
            copy.push(data(item.value, seen));
        }

        return copy;
    }

    if (typeof value === "object" && Object.getPrototypeOf(value) === Promise.prototype) {
        // A rejected native promise from a mistaken mapper must not also cause an unhandled rejection.
        if (!Object.hasOwn(value, "constructor")) {
            Promise.prototype.then.call(value, undefined, () => {});
        }

        throw new TypeError("pocketService: expected synchronous data");
    }

    const copy = fields(value);

    seen.set(value, copy);

    for (const key of Object.keys(copy)) {
        copy[key] = data(copy[key], seen);
    }

    return copy;
}

// A thrown object is not another channel for provider capabilities. A normal refusal should be data.
function call(fn, ...args) {
    try {
        return data(fn(...args));
    } catch {
        throw new Error("pocketService: the call failed or did not return synchronous data");
    }
}

function checkLive(current, owner) {
    if (current() !== owner) {
        throw Object.assign(new Error("The service changed or stopped"), {
            code: "SERVICE_UNAVAILABLE",
        });
    }
}

/** Each method belongs to one setup. Only a deliberate fresh lookup can use a replacement. The
 * caller supplies the scope check: same reader, person, role and session; a listed, ready provider. */
export function resolveVersion(current, requested, methods) {
    requireThat(version(requested), "invalid version");

    const keys = names(methods);

    const resolve = () => {
        const owner = current();
        const versions = owner?.versions;
        const table = versions?.tables[requested];

        if (!versions) {
            return { status: "unavailable" };
        }

        if (!table || !keys.every((key) => Object.hasOwn(table, key))) {
            return { status: "incompatible" };
        }

        const service = Object.create(null);

        for (const key of keys) {
            const mapping = requested === versions.current ? null : table[key];
            const run = versions.tables[versions.current][mapping?.to ?? key];
            const adapt = mapping?.args;
            const result = mapping?.result;

            service[key] = (...args) => {
                checkLive(current, owner);
                const input = data(args);

                checkLive(current, owner);
                const mapped = adapt ? call(adapt, ...input) : input;

                requireThat(Array.isArray(mapped), "expected an argument list");
                checkLive(current, owner);
                const answer = call(run, owner.pocket, ...mapped);

                checkLive(current, owner);

                return result ? call(result, answer) : answer;
            };
        }

        return { status: "ready", service: Object.freeze(service), refresh: resolve };
    };

    return resolve();
}
