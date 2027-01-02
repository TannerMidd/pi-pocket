// What a module publishes of a page, sheet or panel of its own, for add-ons of others: the `screen` of its spec. It is
// closed: only what the module declares goes out, as a copy, and only what fits comes back in. Nothing here draws or
// keeps state, so it can be read without a browser. `extension-ui.js` runs the module's `use`, and `screen-view.js` hands
// what it says to those that ask for this contract by its version.

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ROW_PART = /^([A-Za-z][A-Za-z0-9_-]{0,63}):<([A-Za-z][A-Za-z0-9_-]{0,63})>$/;
/** What the app says of each screen itself (`descriptor` in `screens.js`), and of each row. */
const OWN = {
    model: ["module", "kind", "id", "title", "conversationId", "sessions", "beside", "leaving"],
    row: ["id", "position"],
    actions: ["close"],
    parts: ["BuiltIn"],
};

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isVersion = (value) => Number.isSafeInteger(value) && value > 0;
const only = (value, name) => isRecord(value) && Object.keys(value).join() === name;

/** The kinds of value, each with its schema and what fits. `rows` gives the ids that a list has now. */
const PLAIN = {
    text: { schema: { type: "string" }, fits: (value) => typeof value === "string" },
    flag: { schema: { type: "boolean" }, fits: (value) => typeof value === "boolean" },
    number: { schema: { type: "number" }, fits: (value) => Number.isFinite(value) },
};

function readName(name, own, refuse) {
    if (!NAME.test(name) || own.includes(name)) {
        throw refuse(`${name} cannot be a name here`);
    }

    return name;
}

/** One declared kind of value, as a frozen copy: `"text"`, `{ one: ["all", "open"] }`, or `{ row: "tasks" }`. */
function readType(type, lists, refuse) {
    if (typeof type === "string" && Object.hasOwn(PLAIN, type)) {
        return type;
    }

    if (
        only(type, "one") &&
        Array.isArray(type.one) &&
        type.one.length > 0 &&
        type.one.every((each) => typeof each === "string")
    ) {
        return Object.freeze({ one: Object.freeze([...type.one]) });
    }

    if (only(type, "row") && lists.includes(type.row)) {
        return Object.freeze({ row: type.row });
    }

    throw refuse(
        `a value is "text", "flag", "number", { one: [words] }, or { row: "<a list of the model>" }`,
    );
}

const readFields = (fields, own, read, refuse) => {
    if (!isRecord(fields)) {
        throw refuse("give model, actions, and the fields of a list as objects");
    }

    return Object.freeze(
        Object.fromEntries(
            Object.entries(fields).map(([name, type]) => [
                readName(name, own, refuse),
                read(type, name),
            ]),
        ),
    );
};

const contracts = new WeakMap();

/** A module's declaration, checked and copied once. Throws in words for its author. */
export function readContract(spec, where) {
    const refuse = (why) => new Error(`${where}: screen: ${why}`);

    if (!isRecord(spec)) {
        throw refuse("give it an object");
    }

    if (contracts.has(spec)) {
        return contracts.get(spec);
    }

    const { version, accepts = [], model = {}, actions = {}, parts = [], rows, use } = spec;

    if (!isVersion(version)) {
        throw refuse("version is a whole number from 1");
    }

    if (!Array.isArray(accepts) || !accepts.every(isVersion)) {
        throw refuse("accepts is a list of the older versions that still fit");
    }

    if (typeof use !== "function") {
        throw refuse("give it a use function, which returns the model, actions and parts");
    }

    const lists = isRecord(model)
        ? Object.keys(model).filter((name) => only(model[name], "list"))
        : [];
    const type = (each) => readType(each, lists, refuse);

    if (rows !== undefined && !lists.includes(rows)) {
        throw refuse("rows names a list of the model");
    }

    const fields = readFields(
        model,
        OWN.model,
        (each, name) =>
            lists.includes(name)
                ? Object.freeze({ list: readFields(each.list, OWN.row, type, refuse) })
                : type(each),
        refuse,
    );
    const takes = readFields(
        actions,
        OWN.actions,
        (each, name) => {
            if (!Array.isArray(each)) {
                throw refuse(`${name} is a list of what the action takes: [] for nothing`);
            }

            return Object.freeze(each.map(type));
        },
        refuse,
    );

    if (!Array.isArray(parts)) {
        throw refuse("parts is a list of names");
    }

    for (const part of parts) {
        const [, name, list] = ROW_PART.exec(part) ?? [];

        if (list === undefined ? typeof part !== "string" : !lists.includes(list)) {
            throw refuse(`${String(part)} is no part: give "Name", or "name:<list>" for each row`);
        }

        readName(name ?? part, OWN.parts, refuse);
    }

    const names = parts.map((part) => part.split(":")[0]);

    if (new Set(names).size < names.length) {
        throw refuse("give each part a name of its own");
    }

    // Without a word of it, a view goes around the whole body, as on a screen with no contract.
    const required = spec.required ?? ["BuiltIn"];
    const wraps = Array.isArray(required) && required.join() === "BuiltIn";

    if (!wraps && !(Array.isArray(required) && required.every((each) => parts.includes(each)))) {
        throw refuse(
            'required lists the parts that a view must draw, or is ["BuiltIn"] to keep the body',
        );
    }

    const contract = Object.freeze({
        version,
        accepts: Object.freeze([...accepts]),
        model: fields,
        actions: takes,
        parts: Object.freeze([...parts]),
        required: Object.freeze([...required]),
        ...(rows !== undefined && { rows }),
        use,
    });

    contracts.set(spec, contract);
    // An update of the module's spec checks it again.
    contracts.set(contract, contract);

    return contract;
}

const schemaOf = (type) =>
    typeof type === "string"
        ? PLAIN[type].schema
        : type.one
          ? { enum: type.one }
          : { type: ["string", "null"] };

/** The same as a JSON Schema for each field, as the app's own screens have. `rows` makes that of a list. */
export const contractSchema = (contract, rows) =>
    Object.fromEntries(
        Object.entries(contract.model).map(([name, type]) => [
            name,
            type.list
                ? rows(
                      Object.fromEntries(
                          Object.entries(type.list).map(([field, each]) => [field, schemaOf(each)]),
                      ),
                  )
                : schemaOf(type),
        ]),
    );

/** Why an add-on made for `version` does not fit `contract`, or null. One that names no version asks for nothing. */
export function contractProblem(contract, version) {
    if (version === undefined) {
        return null;
    }

    if (contract === undefined) {
        return `it is made for version ${version} of a contract, and this screen has none`;
    }

    return contract.version === version || contract.accepts?.includes(version)
        ? null
        : `it is made for version ${version} of this screen, which has version ${contract.version}`;
}

export function checkVersion(version) {
    if (!isVersion(version)) {
        throw new Error("contract is the version of the screen it is for, such as 1");
    }
}

/** Whether `value` is one of a declared kind. In a model, a row can also be null: none. */
const fits = (type, value, ids) =>
    typeof type === "string"
        ? PLAIN[type].fits(value)
        : type.one
          ? type.one.includes(value)
          : ids[type.row].has(value);

/**
 * A copy of `given` with the declared fields and no others. One that the module did not declare is refused, not left out:
 * whole objects passed on by mistake then show at once, to its author, and nothing of them goes out.
 */
function copyFields(fields, own, given, ids, at) {
    if (!isRecord(given)) {
        throw new Error(`${at} is not an object`);
    }

    for (const name of Object.keys(given)) {
        if (!Object.hasOwn(fields, name) && !own.includes(name)) {
            throw new Error(`${at} has ${name}, which its contract does not declare`);
        }
    }

    return Object.fromEntries(
        Object.entries(fields).map(([name, type]) => {
            const value = given[name];

            if (!type.list && !(type.row && value === null) && !fits(type, value, ids)) {
                throw new Error(`${at}.${name} does not fit its contract`);
            }

            return [name, value];
        }),
    );
}

/**
 * What `use` returned, checked: `{ model, actions, parts, required, name }`. The model is a frozen copy. Actions and
 * parts are those that the module offers now, still its own functions: the caller must not hand them on as they are.
 */
export function readScreen(contract, given) {
    if (!isRecord(given)) {
        throw new Error("screen.use returns an object with the model, actions and parts");
    }

    const { model = {}, actions = {}, parts = {}, name } = given;
    const ids = {};

    for (const [list, type] of Object.entries(contract.model)) {
        if (type.list) {
            const rows = model?.[list];

            if (!Array.isArray(rows)) {
                throw new Error(`model.${list} is not a list`);
            }

            ids[list] = new Set(rows.map((row) => row?.id));

            if (
                ids[list].size < rows.length ||
                !rows.every((row) => typeof row?.id === "string" && row.id !== "")
            ) {
                throw new Error(`model.${list}: each row needs an id of its own, as text`);
            }
        }
    }

    const copy = copyFields(contract.model, [], model, ids, "model");

    for (const [list, type] of Object.entries(contract.model)) {
        if (type.list) {
            copy[list] = Object.freeze(
                copy[list].map((row, index) =>
                    Object.freeze({
                        id: row.id,
                        position: index + 1,
                        ...copyFields(type.list, ["id"], row, ids, `model.${list}[${index}]`),
                    }),
                ),
            );
        }
    }

    const offered = (declared, functions, what) => {
        if (!isRecord(functions)) {
            throw new Error(`${what} is not an object`);
        }

        for (const [each, run] of Object.entries(functions)) {
            if (!declared.includes(each)) {
                throw new Error(`${what} has ${each}, which its contract does not declare`);
            }

            if (run !== undefined && run !== null && typeof run !== "function") {
                throw new Error(`${what}.${each} is not a function`);
            }
        }

        return Object.fromEntries(Object.entries(functions).filter(([, run]) => run));
    };

    const draws = offered(
        contract.parts.map((part) => part.split(":")[0]),
        parts,
        "parts",
    );
    const drawn = {};
    const required = [];

    // A part that is not there now is not required now, as with the sections of the app's own sheets.
    for (const part of contract.parts) {
        const [, each, list] = ROW_PART.exec(part) ?? [];
        const draw = draws[each ?? part];

        if (draw) {
            const names = list ? copy[list].map(({ id }) => [`${each}:${id}`, id]) : [[part]];

            for (const [full, id] of names) {
                drawn[full] = () => draw(id);

                if (contract.required.includes(part)) {
                    required.push(full);
                }
            }
        }
    }

    return {
        model: copy,
        actions: offered(Object.keys(contract.actions), actions, "actions"),
        parts: drawn,
        required: contract.required.includes("BuiltIn") ? contract.required : required,
        ...(contract.rows && typeof name === "function" && { name }),
    };
}

/**
 * What another module gives an action, as it may go in: exactly what the action takes, and nothing after it (a press's
 * event, say). Null when a row went since. Throws, in words for the author of the add-on, when it is another kind.
 */
export function readArgs(contract, action, args, model) {
    const takes = contract.actions[action];
    let gone = false;

    const read = takes.map((type, index) => {
        const value = args[index];
        const ids = type.row && { [type.row]: new Set(model[type.row].map(({ id }) => id)) };

        if (!fits(type, value, ids)) {
            if (!type.row || typeof value !== "string") {
                throw new Error(
                    `actions.${action}: value ${index + 1} does not fit ${JSON.stringify(type)}`,
                );
            }

            gone = true;
        }

        return value;
    });

    return gone ? null : read;
}
