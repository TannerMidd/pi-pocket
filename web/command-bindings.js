// A binding names host navigation, not an action to run. A module screen needs live proof of an
// ordinary, listed, payload-free opener. No name, label or claim about a callback can stand for that.
import { ADDRESS, screenAddress } from "./screen-address.js";
import { itemName } from "./shipped-points.js";

export const COMMAND_SCREEN = "screen:core:panel:launcher";
export const COMMAND_TITLE = "Command destinations: Launcher, Menu, Places, Tools and Activity";

// Each family has one host opener. A launcher registration is evidence of a command offered here, never
// the implementation we dispatch. Widgets' launcher *click* opens the library; its key goes to the next widget.
const entries = [["core:find", Object.freeze({ family: "find" })]];

function family(service, module, ...names) {
    for (const name of names) {
        const source = { module, shipped: true };
        const id = itemName(source, name === "widgets" ? "library" : name);
        const launcher = itemName(source, name);

        entries.push([id, Object.freeze({ family: service, module, name, launcher })]);
    }
}

family("core:media", "pocket-artifact-views", "artifacts", "all-artifacts");
family("core:media", "pocket-widget-views", "widgets");
family("core:automations", "pocket-automations", "background", "schedules");

export const COMMANDS = Object.freeze(Object.fromEntries(entries));
export const launcherCommand = (id) =>
    entries.find(([key, item]) => (item.launcher ?? key) === id)?.[0];

// A named view, not arbitrary page state. The page and the binding use the same exact spelling.
const PIECE = /^[a-z]+(?:[-/][a-z]+)*$/;
const PIECE_LENGTH = 64;
const isPiece = (value) =>
    typeof value === "string" && value.length <= PIECE_LENGTH && PIECE.test(value);

/** A private registration snapshot. No lookup calls page code, even for an updated spec. */
export function readCommandPieces(pieces) {
    const length = Array.isArray(pieces) && pieces.length;

    if (
        !Number.isInteger(length) ||
        length < 1 ||
        length > 32 ||
        Object.keys(pieces).length !== length
    ) {
        throw new Error("commandPieces needs 1 to 32 public names");
    }

    const names = [];

    for (let index = 0; index < length; index++) {
        const piece = Object.getOwnPropertyDescriptor(pieces, index)?.value;

        if (!isPiece(piece) || names.includes(piece)) {
            throw new Error("commandPieces needs distinct public names such as review/pending");
        }

        names.push(piece);
    }

    return Object.freeze(names);
}

const deepPage = {
    type: "object",
    description:
        "A listed, static launcher opener and an addressable drop-in page that declares this exact public name in commandPieces. No URLs, queries or record ids.",
    additionalProperties: false,
    required: ["page", "piece"],
    properties: {
        page: {
            type: "string",
            pattern: ADDRESS.source,
            not: { pattern: "^screen:core:" },
            allOf: [{ pattern: "^screen:[^:]+:page:" }],
        },
        piece: { type: "string", maxLength: PIECE_LENGTH, pattern: PIECE.source },
    },
};

const command = {
    anyOf: [
        { enum: Object.keys(COMMANDS) },
        {
            type: "string",
            pattern: ADDRESS.source,
            not: { pattern: "^screen:core:" },
            description:
                "screen:<module>:<kind>:<id> of a drop-in with a listed, static launcher opener (page, sheet or panel). No settings, custom panel frames, callbacks or parameters.",
        },
    ],
};

function openName(id) {
    const address = screenAddress(id);

    return address ? address[1] !== "core" : typeof id === "string" && Object.hasOwn(COMMANDS, id);
}

const scopes = {
    layout: { enum: ["phone", "wide"] },
    context: { enum: ["home", "session"] },
    surface: { enum: ["launcher", "menu", "places", "tools", "activity"] },
};

export const BINDINGS_SCHEMA = {
    title: COMMAND_TITLE,
    description:
        "Owner only. The first matching binding opens one available destination from a labelled row. No shortcuts, input, callbacks or chaining. Originals stay in the Launcher.",
    type: "array",
    minItems: 1,
    maxItems: 32,
    items: {
        type: "object",
        additionalProperties: false,
        required: ["from", "to"],
        properties: {
            from: command,
            to: { anyOf: [command, deepPage] },
            when: { type: "object", additionalProperties: false, properties: scopes },
        },
    },
};

const plain = (value) =>
    value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const frozen = (value) => Object.freeze(Object.assign(Object.create(null), value));

function destination(to) {
    if (openName(to)) {
        return to;
    }

    if (
        plain(to) &&
        Object.keys(to).length === 2 &&
        Object.hasOwn(to, "page") &&
        Object.hasOwn(to, "piece") &&
        openName(to.page) &&
        screenAddress(to.page)?.[2] === "page" &&
        isPiece(to.piece)
    ) {
        return frozen({ page: to.page, piece: to.piece });
    }

    throw new Error("to needs an open command id or a page and its declared piece");
}

/** `points.js` has already taken a structured clone. Read only own data, once. Reject the whole list on a bad row. */
export function readBindings(list) {
    if (
        !Array.isArray(list) ||
        !list.length ||
        list.length > BINDINGS_SCHEMA.maxItems ||
        Object.keys(list).length !== list.length
    ) {
        throw new Error("bindings needs 1 to 32 commands");
    }

    return Object.freeze(
        Array.from(list, (row) => {
            if (
                !plain(row) ||
                Object.keys(row).some((key) => !["from", "to", "when"].includes(key)) ||
                !Object.hasOwn(row, "from") ||
                !openName(row.from) ||
                !Object.hasOwn(row, "to")
            ) {
                throw new Error("use from and to with open command ids");
            }

            const when = Object.hasOwn(row, "when") ? row.when : {};

            if (
                !plain(when) ||
                Object.entries(when).some(
                    ([key, value]) =>
                        !Object.hasOwn(scopes, key) || !scopes[key].enum.includes(value),
                )
            ) {
                throw new Error("when takes layout, context and surface");
            }

            return frozen({ from: row.from, to: destination(row.to), when: frozen(when) });
        }),
    );
}

/** A more specific rule can keep the original by naming it. Never follow the target's own binding. */
export const bindingFor = (list, id, scope) =>
    list.find(
        ({ from, when }) =>
            from === id && Object.keys(when).every((key) => when[key] === scope[key]),
    );
