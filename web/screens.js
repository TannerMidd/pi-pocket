// The public names and shapes of screen bodies, also readable without starting a browser. A module's
// name is only a potential target: its page, sheet or panel must actually be registered in this client.
import { BINDINGS_SCHEMA, COMMAND_SCREEN, readBindings } from "./command-bindings.js";
import { CONTROLS, controlSlot } from "./control-tree.js";
import { MATCH_SCHEMA, readMatch } from "./find-match.js";
import { FLOWS, readReview, REVIEW, REVIEW_SCHEMA } from "./protected-layout.js";
import { screenAddress, screenTarget } from "./screen-address.js";
import { contractSchema } from "./screen-contract.js";
import { SESSION_BEHAVIOR } from "./session-menu.js";

export { screenAddress, screenTarget };

/** Where a person's choice of a screen's behavior is kept: apart from who draws it. No contribution names it. */
export const behaviorSlot = (target) => target.replace(/^screen:/, "behavior:");

/** Beside a screen's body: where every screen with a public contract takes a layer. */
const BESIDE = Object.freeze(["above", "below"]);

/**
 * Where a layer (`pocket.layer`) can draw: beside the body, or once beside each public row of it (`row`, on a screen with
 * `rows`). Never in the body or a row, or around them.
 */
export const LAYER_PLACES = Object.freeze([...BESIDE, "row"]);
/** One person's choice of one layer on one screen. Nothing else has this key, so each goes alone. */
export const layerSlot = (target, id) => `${target.replace(/^screen:/, "layer:")}/${id}`;

/** The screen and the layer that such a key names, else null. */
export function layerOf(slot) {
    const [, screen, id] = /^layer:([^/]+)\/(ext:.+)$/.exec(slot) ?? [];

    return id === undefined ? null : { target: `screen:${screen}`, id };
}

const positive = { type: "integer", minimum: 1 };
const flag = { type: "boolean" };
const text = { type: "string" };
const selection = { type: ["string", "null"] };
const rows = (fields) => ({
    type: "array",
    items: {
        type: "object",
        additionalProperties: false,
        properties: { id: text, position: positive, ...fields },
        required: ["id", "position", ...Object.keys(fields)],
    },
});
const sessions = { type: "array", items: positive };

/** A screen's contract. `spec.model` gives the schema of each field that only this screen has. */
function descriptor(target, spec = {}) {
    const [, module, kind, id] = screenAddress(target);
    const properties = {
        module: { const: module },
        kind: { const: kind },
        id: { const: id },
        title: text,
        conversationId: { type: ["integer", "null"] },
        ...spec.model,
    };
    const model = Object.freeze(Object.keys(properties));
    // Only an explicitly selected web body gets the controller. Older views and every layer
    // keep the original, smaller projection. A choice uses the same slot in either version.
    const body = spec.replacement;
    const list = spec.rows;
    const extra =
        list &&
        body &&
        rows({
            ...properties[list].items.properties,
            label: text,
            ...body.row,
        });

    return Object.freeze({
        ...(body && {
            replacement: descriptor(target, {
                title: spec.title,
                version: 2,
                model: { ...spec.model, ...(list && { [list]: extra }), ...body.model },
                actions: [...(spec.actions ?? []), ...(body.actions ?? [])],
                parts: [
                    ...(spec.parts ?? []).filter((part) => !body.omit?.includes(part)),
                    ...(body.parts ?? []),
                    ...(list ? ["beside:<id>"] : []),
                ],
                required: body.required ?? [],
                rows: list,
                layers: [],
                protected: ["reset", ...(body.protected ?? [])],
            }),
        }),
        target,
        ...(spec.title ? { title: spec.title } : {}),
        version: spec.version ?? 1,
        model,
        schema: {
            type: "object",
            properties,
            additionalProperties: false,
            required: model.filter((name) => name !== "sessions"),
        },
        actions: Object.freeze(["close", ...(spec.actions ?? [])]),
        parts: Object.freeze(["BuiltIn", ...(spec.parts ?? [])]),
        required: Object.freeze(spec.required ?? ["BuiltIn"]),
        protected: Object.freeze(["frame", "back", ...(spec.protected ?? [])]),
        runtimes: Object.freeze(spec.runtimes ?? ["web"]),
        // The field of the model with the rows that a layer can go beside, and that `RowName` can say.
        ...(spec.rows && { rows: spec.rows }),
        // The host draws these beside the body and its rows, so no screen has code of its own for them.
        layers: spec.layers ?? (spec.rows ? LAYER_PLACES : BESIDE),
        // A second choice on the same target. No additional point, model fields or callbacks.
        ...(spec.composition && { composition: Object.freeze(spec.composition) }),
        // What a contribution can give in place of a component, each with its schema and what reads it.
        ...(spec.data
            ? {
                  data: Object.freeze({ ...spec.data }),
                  readData: Object.freeze({ ...spec.readData }),
              }
            : {}),
        // What a contribution can decide in place of drawing (`behavior`), for a sheet that takes that.
        ...(spec.behavior ? { behavior: spec.behavior } : {}),
        // What the module that owns the screen publishes of it, for those that ask for a version of that.
        ...(spec.contract ? { contract: spec.contract } : {}),
        ...(spec.accepts ? { accepts: spec.accepts, takes: spec.takes } : {}),
    });
}

/**
 * Host sheets that no contribution may draw in, by their type in `sheets.js`, with why. This wins over a contract
 * below, so one added there by mistake still opens nothing. A sheet in neither list has no target: it is not
 * protected, it only has no public body yet.
 */
export const PROTECTED_SHEETS = Object.freeze({
    auth: "Sign-in to a provider",
    providers: "Provider keys and sign-ins",
    trust: "What a folder's code may do",
    people: "Accounts and roles",
    invite: "Sign-in links",
    name: "The account, with Sign out",
    spend: "Spend limits",
    extensions: "Extension management and recovery",
    "extension-detail": "Extension management and recovery",
    gallery: "Extension installation",
    "gallery-entry": "Extension installation",
    "gallery-source": "Extension installation",
    "gallery-update": "Extension installation",
    "gallery-share": "Extension publication",
    "artifact-share": "Public links",
    "widget-share": "Access to a widget",
    "record-share": "Access to an extension record",
    "widget-delete": "The last question before a widget and its data are lost",
});

/**
 * A sheet that hands over its sections by name (`sections` of `Sheet`), and needs nothing else to be rearranged: each
 * brings its own controls, state and checks. `sections` lists the ones there can be; a view draws those there are.
 */
const sectioned = (title, sections, hidden) => ({
    title,
    model: { sections: rows({}) },
    parts: sections,
    required: sections,
    protected: hidden,
});
const form = (title, editable = false) => ({
    ...sectioned(title, ["Hint", "Field", "Buttons"], ["text"]),
    ...(editable && {
        replacement: {
            model: { value: text, busy: flag, canSave: flag, label: text, placeholder: text },
            actions: ["input", "save"],
            omit: ["Hint"],
            protected: ["access"],
        },
    }),
});

/**
 * The host sheets with a public body. A frame can show a conversation's name or a folder: `title` is a public name that
 * does not depend on it. Without `parts`, the working body stays whole. With them, a view draws `BuiltIn` or each
 * required part, and the host hands them over with `describe` (`Sheet` in `ui.js`, `sheetBody` in `screen-view.js`).
 * The frame of each has Reset view (`ResetView` in `ui.js`) while a person has their own.
 */
const SHEETS = {
    appearance: {
        title: "Appearance",
        model: {
            themes: rows({ name: text, light: flag, current: flag }),
            looks: rows({ name: text, usable: flag, current: flag }),
            textSize: { type: "number" },
        },
        actions: ["chooseTheme", "chooseLook", "setTextSize"],
        parts: ["Themes", "Layout", "Conversation"],
        // Layout holds the view choices and Reset all. The others can give way to a view's own controls.
        required: ["Layout"],
        protected: ["theme files", "defaults"],
        replacement: {
            model: { settings: rows({ value: text, options: { type: "array", items: text } }) },
            actions: ["set"],
            protected: ["theme files", "defaults", "reset all"],
        },
    },
    places: {
        ...sectioned("Places", ["<place>", "Menu"], ["names", "access"]),
        replacement: {
            model: { places: rows({ label: text }) },
            actions: ["menu"],
            protected: ["destination", "access"],
        },
    },
    image: {
        title: "Image viewer",
        actions: ["open"],
        parts: ["Image"],
        required: ["Image"],
        protected: ["name", "address", "close"],
    },
    // The bar has Close, and is a view of its own: `core:artifact-viewer`.
    viewer: {
        title: "Artifact viewer",
        model: { versions: rows({ version: positive, current: flag }) },
        actions: ["show", "reload"],
        parts: ["Bar", "Page"],
        required: ["Bar", "Page"],
        protected: ["name", "address", "sandbox", "page state", "deletion", "public links"],
    },
    message: {
        title: "Message",
        rows: "items",
        model: {
            from: { enum: ["person", "pi", "agent"] },
            editing: flag,
            busy: flag,
            sections: rows({}),
            items: rows({ label: text, group: selection, usable: flag }),
        },
        actions: ["run"],
        parts: [
            "Text",
            "Presentation",
            "Released",
            "Worktree",
            "Status",
            "OtherModel",
            "Added",
            "Hint",
            "Field",
            "Buttons",
            "Resume",
            "item:<id>",
        ],
        // `run` does what a row does, so a view can have its own button for one.
        required: ["<section>"],
        protected: ["text", "model names", "discarding an edit", "access"],
    },
    shortcuts: {
        title: "Keyboard shortcuts",
        model: { groups: rows({ title: text }), canReset: flag },
        actions: ["resetAll"],
        parts: ["group:<id>", "Footer"],
        required: ["group:<id>"],
        protected: ["recording", "conflicts"],
        replacement: {
            model: { commands: rows({ label: text, key: text, changed: flag, recording: flag }) },
            parts: ["command:<id>"],
            protected: ["recording", "conflicts"],
        },
    },
    folder: {
        title: "Folder picker",
        rows: "entries",
        model: {
            entries: rows({}),
            targetId: selection,
            canOpen: flag,
            canGoUp: flag,
            canFavorite: flag,
            starred: flag,
        },
        actions: ["open", "enter", "up", "toggleFavorite"],
        parts: ["Places", "Entries", "Footer"],
        required: ["Places", "Entries", "Footer"],
        protected: ["path", "editing", "errors", "access", "worktree"],
        replacement: {
            model: {
                mode: { enum: ["new", "change", "pick"] },
                location: text,
                loading: flag,
                hidden: flag,
                places: rows({ label: text, group: { enum: ["place", "favorite", "recent"] } }),
            },
            actions: ["select", "visit", "toggleHidden"],
            omit: ["Footer"],
            protected: ["path editor", "errors", "access", "worktree", "current target"],
        },
    },
    model: {
        title: "Model picker",
        rows: "models",
        model: {
            models: rows({
                current: flag,
                favorite: flag,
                levels: { type: "array", items: text },
            }),
            activeId: selection,
        },
        actions: ["choose", "toggleFavorite"],
        parts: ["model:<id>"],
        required: ["model:<id>"],
        replacement: {
            row: {
                provider: text,
                name: text,
                context: { type: "number" },
                images: flag,
                usable: flag,
                scoped: flag,
            },
            model: { query: text, busy: flag, favoritesOnly: flag, all: flag, thinking: text },
            actions: ["input", "filter"],
            parts: ["Search"],
            protected: ["usage", "provider sign-in", "default", "pip", "access"],
        },
        protected: [
            "search",
            "filters",
            "usage",
            "providers",
            "default",
            "pip",
            "keyboard",
            "access",
        ],
    },
    find: {
        title: "Find in session",
        rows: "results",
        model: {
            activeId: selection,
            results: rows({ role: { enum: ["user", "assistant", "other"] } }),
        },
        actions: ["clear", "jump"],
        parts: ["result:<id>"],
        required: ["result:<id>"],
        protected: ["query", "history", "status", "keyboard", "switches"],
        replacement: {
            row: { snippet: text, speaker: text },
            model: { query: text, searching: flag, switches: rows({ label: text, on: flag }) },
            actions: ["input", "toggle"],
            parts: ["Search"],
            protected: ["history", "partial results", "search limits", "jump"],
        },
        runtimes: ["web", "portable"],
        // A rule must not see the evidence of its own matches through a view.
        composition: { alongside: "data", differentModules: true },
        data: { match: MATCH_SCHEMA },
        readData: { match: readMatch },
    },
    branch: {
        title: "Branch picker",
        rows: "branches",
        model: {
            branches: rows({
                kind: { enum: ["local", "remote", "new"] },
                current: flag,
                elsewhere: flag,
            }),
            activeId: selection,
            canSwitch: flag,
        },
        actions: ["choose"],
        parts: ["branch:<id>"],
        required: ["branch:<id>"],
        protected: ["search", "names", "errors", "keyboard", "access"],
        replacement: { protected: ["search", "errors", "access", "working tree warnings"] },
    },
    session: {
        title: "Session actions",
        rows: "items",
        model: {
            sessions,
            items: rows({ label: text, group: selection, caution: flag }),
        },
        actions: ["run"],
        parts: ["Draft", "item:<id>"],
        required: ["item:<id>"],
        protected: ["name", "folder", "draft text", "keyboard", "access"],
        replacement: { protected: ["draft text", "access", "confirmation"] },
        composition: { alongside: "behavior", differentModules: false },
        behavior: SESSION_BEHAVIOR,
    },
    usage: {
        title: "Usage",
        rows: "providers",
        model: {
            providers: rows({
                state: { enum: ["ok", "low", "limited", "reset", "no-data", "not-reported"] },
                current: flag,
            }),
            canRefresh: flag,
        },
        actions: ["refresh"],
        parts: ["provider:<id>"],
        required: ["provider:<id>"],
        protected: ["names", "amounts", "status", "providers", "access"],
        replacement: {
            row: { summary: text, expanded: flag },
            actions: ["expand"],
            protected: ["provider credentials", "access"],
        },
    },
    notifications: {
        ...sectioned("Notifications", ["Status", "Device", "Kinds", "Test"], ["subscription"]),
        replacement: {
            model: {
                enabled: flag,
                ready: flag,
                kinds: rows({ label: text, on: flag, hint: text }),
            },
            actions: ["toggle", "test"],
            omit: ["Status", "Device"],
            protected: ["subscription", "device", "permission prompt", "errors"],
        },
    },
    rename: form("Rename a session", true),
    instructions: form("Instructions for Pi", true),
    compact: form("Compact context", true),
    reset: form("New context"),
    menu: {
        ...sectioned("Menu", ["<group>"], ["names", "access"]),
        replacement: {
            model: { section: text, destinations: rows({ label: text }) },
            actions: ["visit"],
            protected: ["access", "administration", "sign out", "restart"],
        },
    },
    share: {
        ...sectioned("Share to Pi", ["Content", "Note", "New", "Recent"], ["text", "names"]),
        replacement: {
            model: { recent: rows({ label: text }), loading: flag, canStart: flag },
            actions: ["visit", "start"],
            omit: ["Content", "Note"],
            protected: ["shared content", "access", "draft", "send"],
        },
    },
    worktree: sectioned(
        "Worktree",
        ["Current", "Released", "None", "Settings"],
        ["branch", "path", "access", "lost changes"],
    ),
    models: {
        ...sectioned(
            "Pocket Models",
            ["Assistant", "Heading", "Models"],
            ["downloads", "access", "Lancet Guard"],
        ),
        replacement: {
            model: { engines: rows({ label: text, ready: flag, current: flag }) },
            actions: ["details"],
            omit: ["Models"],
            protected: ["setup", "removal", "access", "Lancet Guard"],
        },
    },
    "pi-sessions": {
        ...sectioned(
            "Continue a Pi session",
            ["Intro", "Status", "Search", "Results", "Preview"],
            ["search", "paths", "messages"],
        ),
        replacement: {
            model: {
                query: text,
                loading: flag,
                matches: rows({
                    label: text,
                    folder: text,
                    messages: { type: "integer" },
                    current: flag,
                }),
            },
            actions: ["input", "preview"],
            protected: ["access", "history", "continuation"],
        },
    },
    "pi-session": {
        ...sectioned(
            "Pi session",
            ["Title", "Facts", "Status", "Model", "Continued", "Messages", "Continue"],
            ["paths", "messages", "access"],
        ),
        replacement: {
            model: {
                label: text,
                folder: text,
                messages: { type: "integer" },
                available: flag,
                continued: flag,
            },
            actions: ["open"],
            omit: ["Status", "Model", "Continue"],
            protected: ["message text", "access", "warnings", "continuation"],
        },
    },
    // Between people: a view can frame it, never take its place.
    chat: { title: "People", protected: ["messages", "people", "roles", "turns"] },
    "widget-edit": sectioned(
        "Widget source",
        ["Details", "Source", "Note", "Status", "Save"],
        ["names", "source", "access"],
    ),
    "composer-more": {
        title: "More actions",
        rows: "items",
        model: { items: rows({ label: text, on: flag }) },
        actions: ["run"],
        parts: ["item:<id>"],
        required: ["item:<id>"],
        protected: ["access"],
        replacement: { protected: ["access"] },
    },
    workspaces: {
        title: "Workspaces",
        rows: "workspaces",
        model: {
            workspaces: rows({ all: flag, current: flag, needs: { type: "integer", minimum: 0 } }),
        },
        actions: ["choose"],
        parts: ["workspace:<id>"],
        required: ["workspace:<id>"],
        protected: ["names", "search", "keyboard"],
        replacement: { protected: ["search", "keyboard"] },
    },
    "workspace-start": {
        title: "New session in a workspace",
        rows: "folders",
        model: { folders: rows({}) },
        actions: ["choose"],
        parts: ["folder:<id>"],
        required: ["folder:<id>"],
        protected: ["names", "paths", "keyboard", "access"],
        replacement: { protected: ["keyboard", "access"] },
    },
    workspace: {
        ...sectioned(
            "Workspace",
            ["About", "Name", "Folders", "Place", "Save", "Delete"],
            ["names", "paths"],
        ),
        replacement: {
            model: {
                name: text,
                folders: rows({ label: text, selected: flag, other: selection }),
                ready: flag,
            },
            actions: ["input", "toggle", "browse", "move"],
            omit: ["Save", "Delete"],
            protected: ["access", "conflicts", "save", "delete"],
        },
    },
};

// The launcher is a panel over the current screen, not an entry in the sheet stack.
const launcher = descriptor(COMMAND_SCREEN, {
    title: "Launcher",
    rows: "results",
    composition: { alongside: "data", differentModules: false },
    data: { bindings: BINDINGS_SCHEMA },
    readData: { bindings: readBindings },
    model: {
        activeId: selection,
        results: rows({ kind: { enum: ["session", "widget", "action", "theme"] } }),
    },
    actions: ["choose", "clear"],
    replacement: {
        model: { query: text, commands: rows({ label: text, detail: text }) },
        row: { detail: text },
        actions: ["filter", "command"],
        protected: ["search", "history", "keyboard", "access", "reserved actions"],
    },
    parts: ["result:<id>"],
    required: ["result:<id>"],
    protected: [
        "reset",
        "query",
        "labels",
        "history",
        "filters",
        "keyboard",
        "access",
        "reserved actions",
    ],
});

export const CORE_SCREENS = Object.freeze({
    [launcher.target]: launcher,
    [REVIEW]: descriptor(REVIEW, {
        title: "Review navigation",
        model: {
            flow: { enum: Object.keys(FLOWS) },
            entries: rows({ label: text, group: text, detail: text, current: flag }),
        },
        actions: ["visit"],
        required: [],
        layers: [],
        composition: { alongside: "data", differentModules: false },
        data: { layout: REVIEW_SCHEMA },
        readData: { layout: readReview },
        protected: [
            "identity",
            "credentials",
            "approval",
            "warnings",
            "access",
            "confirmation",
            "reset",
        ],
    }),
    ...Object.fromEntries(
        Object.entries(SHEETS)
            .filter(([id]) => !Object.hasOwn(PROTECTED_SHEETS, id))
            .map(([id, spec]) => {
                const target = screenTarget("core", "sheet", id);

                return [
                    target,
                    descriptor(target, {
                        ...spec,
                        protected: ["reset", ...(spec.protected ?? [])],
                    }),
                ];
            }),
    ),
});

// Internal choice keys only. Registrations, drawing props and diagnostics always name the public screen.
// An older tab saved either a rule or a drawing at the target itself. Keep that key unambiguous on a new tab:
// neither a drawing edited into a rule nor the reverse can take over the other choice.
export const drawingSlot = (target) =>
    CORE_SCREENS[target]?.composition?.differentModules
        ? target.replace(/^screen:/, "drawing:")
        : target;

export const screenSlot = (spec) =>
    spec.point === CONTROLS
        ? controlSlot(spec.key)
        : spec.behavior ||
            (CORE_SCREENS[spec.point]?.composition?.alongside === "data" &&
                spec.component === undefined)
          ? behaviorSlot(spec.point)
          : drawingSlot(spec.point);

export const screenSlots = (screen) =>
    screen.composition
        ? [drawingSlot(screen.target), behaviorSlot(screen.target)]
        : [screen.target];

/** Each pair shares a public contract but cannot give its rule's module a model for those results. */
export const separateProviders = Object.values(CORE_SCREENS).filter(
    (screen) => screen.composition?.differentModules,
);

/**
 * What `RowName` says of each row, `[id, name, detail]` in their order: the name that shows in the row. Where 2 rows have
 * the same one, also the second thing that shows, and where that is the same too, the position.
 */
export function rowNames(rows) {
    const shown = new Map(
        rows.map(([id, name, detail], index) => [id, { name, detail, position: index + 1 }]),
    );

    const alone = (row, ...fields) =>
        [...shown.values()].filter((each) => fields.every((field) => each[field] === row[field]))
            .length === 1;

    return (id) => {
        const row = shown.get(id);

        if (!row || !row.name) {
            return "";
        }

        const { name, detail, position } = row;

        return alone(row, "name")
            ? name
            : (alone(row, "name", "detail") ? [name, detail] : [name, detail, position])
                  .filter(Boolean)
                  .join(" · ");
    };
}

export function screenInfo(module, kind, id, spec) {
    // The app calls the folder picker "cwd" internally. Its public name is always "folder".
    const target = screenTarget(
        module,
        kind,
        module === "core" && kind === "sheet" && id === "cwd" ? "folder" : id,
    );

    if (!screenAddress(target)) {
        return undefined;
    }

    if (module === "core") {
        return Object.hasOwn(CORE_SCREENS, target) ? CORE_SCREENS[target] : undefined;
    }

    // The server separately excludes locked modules. A regular module can have a privileged sheet.
    if (kind === "sheet" && spec?.settings) {
        return undefined;
    }

    const model =
        kind === "panel" ? { beside: flag, leaving: flag } : kind === "sheet" ? { sessions } : {};

    // A panel that draws its own frame has no host place beside its body.
    const layers = kind === "panel" && spec?.frame === "own" ? Object.freeze([]) : undefined;

    // Its own `screen`, with the same shape as the app's. Everyone else goes on with the plain one around it.
    const own = layers === undefined && spec?.screen;
    const contract =
        own &&
        descriptor(target, {
            version: own.version,
            accepts: own.accepts,
            model: { ...model, ...contractSchema(own, rows) },
            actions: Object.keys(own.actions),
            takes: own.actions,
            parts: own.parts.map((part) => part.replace(/:<.*/, ":<id>")),
            required: own.required.map((part) => part.replace(/:<.*/, ":<id>")),
            rows: own.rows,
        });

    return descriptor(target, { model, layers, contract });
}
