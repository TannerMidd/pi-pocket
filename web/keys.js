// The keys of actions, anywhere in the app: the app's own (`ACTIONS`) and those that extensions put in the launcher
// (`pocket.launcher`). One table says which key runs what: `app.js` runs it, and the Keyboard shortcuts sheet, the
// launcher, and the tooltips show it. A person changes a key in the sheet (`prefs().keys`), and a key has one action:
// the person's choice comes first, then the app's own, then an extension's. Allow, Deny, Send, and what spends are not
// here, and stay out. Imports only `box-keys.js`, so Node tests it: `app.js` gives it the rest (`bindActions`).
import { matchesKey, parseActionKey } from "./box-keys.js";

const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");

/** The app's own actions: what each does, in the sheet's words, and the key it starts with. */
export const ACTIONS = {
    "core:previous-session": { label: "Previous session", keys: "Alt+ArrowUp" },
    "core:next-session": { label: "Next session", keys: "Alt+ArrowDown" },
    "core:new-session": { label: "New session", keys: "Alt+N" },
    "core:sidebar": { label: "Fold or unfold the sidebar", keys: "Mod+B" },
    "core:pip": { label: "Toggle PiP", keys: "Alt+A" },
    "core:peeks": { label: "Show or hide peek tiles", keys: "Alt+P" },
    "core:next-widget": { label: "Go to the next widget", keys: "Alt+W" },
    "core:thinking": { label: "Show thinking folded or open, or turn it off", keys: "Alt+T" },
    "core:find": { label: "Find in this session", keys: "Mod+F" },
    "core:dictation": { label: "Start or stop dictation", keys: "Alt+V" },
};

/** Where each character is on a US keyboard (`event.code`): with Alt, a key is a place, as Option types other signs. */
const PLACES = {
    ...Object.fromEntries(
        [..."abcdefghijklmnopqrstuvwxyz"].map((c) => [c, `Key${c.toUpperCase()}`]),
    ),
    ...Object.fromEntries([..."0123456789"].map((c) => [c, `Digit${c}`])),
    " ": "Space",
    "`": "Backquote",
    "-": "Minus",
    "=": "Equal",
    "[": "BracketLeft",
    "]": "BracketRight",
    "\\": "Backslash",
    ";": "Semicolon",
    "'": "Quote",
    ",": "Comma",
    ".": "Period",
    "/": "Slash",
};
const CHARACTERS = Object.fromEntries(Object.entries(PLACES).map(([char, code]) => [code, char]));

const ARROWS = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };

/** What `app.js` gives: how each action of the app runs, the person's keys, extensions' actions, Assistant mode's keys. */
let bound = { actions: {}, choices: () => ({}), extensions: () => [], assistant: () => null };

/** Set by `app.js`, once. An action is `{ run, when, available, overPage }`: see `runKey` and `actionKeys`. */
export function bindActions(given) {
    bound = { ...bound, ...given };
}

// ─── One key ──────────────────────────────────────────────────────────────────

/** The last part of a key, as text that `parseKey` reads back. */
const nameOf = (key) => (key === " " ? "Space" : key.length === 1 ? key.toUpperCase() : key);

/** A parsed key as text again, the same for each way to write it: what is saved, and compared. */
export const writeKey = (key) =>
    [
        key.ctrlKey && "Ctrl",
        key.altKey && "Alt",
        key.shiftKey && "Shift",
        key.metaKey && "Meta",
        nameOf(key.key),
    ]
        .filter(Boolean)
        .join("+");

/** A parsed key's names, as `Keys` draws them: `Mod` is ⌘ on Apple's systems, and Ctrl elsewhere. */
export const keyNames = (key, apple = APPLE) =>
    [
        key.ctrlKey && (apple ? "Ctrl" : "Mod"),
        key.altKey && "Alt",
        key.shiftKey && "Shift",
        key.metaKey && (apple ? "Mod" : "Meta"),
        ARROWS[key.key] ?? nameOf(key.key),
    ].filter(Boolean);

/** A parsed key in words: "Alt+N", "⌘B". */
export const keyText = (key, apple = APPLE) =>
    keyNames(key, apple)
        .map((name) => (name === "Mod" ? (apple ? "⌘" : "Ctrl") : name))
        .join("+")
        .replace("⌘+", "⌘");

/** The keys of an event, or of Assistant mode's shortcut, by their place on the keyboard. */
export const keyAt = ({ code, ctrl, alt, shift, meta }) => ({
    ctrlKey: ctrl === true,
    altKey: alt === true,
    shiftKey: shift === true,
    metaKey: meta === true,
    key: CHARACTERS[code] ?? code,
});

const pressedOf = ({ key, code, ctrlKey, altKey, shiftKey, metaKey }) => ({
    key: key ?? "",
    code,
    ctrlKey,
    altKey,
    shiftKey,
    metaKey,
});

/** Whether a press is this key: by its place with Alt, as the app's own keys always were, else by its character. */
function hits(key, pressed) {
    const code = key.altKey ? PLACES[key.key] : undefined;

    return matchesKey(
        key,
        code === undefined ? pressed : { ...pressed, key: pressed.code === code ? key.key : "" },
    );
}

/** Whether a press in a text field is the field's: what Option types, Ctrl as macOS edits with it, moving, deleting. */
function editsText({ key, ctrlKey, altKey, metaKey }, apple) {
    if (apple && !metaKey && ctrlKey !== altKey) {
        return true;
    }

    return (
        /^(Arrow|Home|End|Page|Backspace|Delete|Insert)/.test(key) &&
        !(altKey && !ctrlKey && !metaKey && /^Arrow(Up|Down)$/.test(key))
    );
}

// ─── Who has which key ────────────────────────────────────────────────────────

/**
 * Give each action its key. `entries` are `{ id, label, keys, core }`, `choices` a person's `{ [id]: key or null }`, and
 * `reserved` names what a key belongs to that cannot be changed here. Each row has its `key` (null for none), whether
 * the person chose it (`changed`), and, where another has the key it asks for, `wanted` and the other's name in `taken`.
 */
export function resolveKeys(entries, choices = {}, reserved = () => null) {
    const rows = entries.map((entry) => {
        const choice = Object.hasOwn(choices, entry.id) ? choices[entry.id] : undefined;
        const own = parseActionKey(choice);
        const changed = choice === null || own !== null;

        return {
            ...entry,
            changed,
            wanted: changed ? own : parseActionKey(entry.keys),
            key: null,
            taken: null,
        };
    });
    const holders = new Map();

    for (const turn of [
        (row) => row.changed,
        (row) => !row.changed && row.core,
        (row) => !row.changed && !row.core,
    ]) {
        for (const row of rows.filter((each) => each.wanted !== null && turn(each))) {
            const name = writeKey(row.wanted);

            row.taken = reserved(row.wanted) ?? holders.get(name) ?? null;

            if (row.taken === null) {
                row.key = row.wanted;
                holders.set(name, row.label);
            }
        }
    }

    return rows;
}

/** What has a key that no action can take, or null: the sessions' numbers, and Assistant mode's keys. */
function reservedBy(key) {
    if (key.altKey && !key.ctrlKey && !key.metaKey && /^[1-9]$/.test(key.key)) {
        return "Jump to a session";
    }

    const assistant = bound.assistant();

    if (!assistant) {
        return null;
    }

    const name = writeKey(key);

    return writeKey(keyAt(assistant)) === name ||
        (assistant.anyShift && writeKey(keyAt({ ...assistant, shift: true })) === name)
        ? "Assistant mode"
        : null;
}

/** Every action this person has here, with its key now. An action whose feature is off is not there, and holds no key. */
export function actionKeys() {
    const core = Object.entries(ACTIONS)
        .filter(([id]) => bound.actions[id]?.available?.() ?? true)
        .map(([id, action]) => ({ id, core: true, ...action, ...bound.actions[id] }));
    const added = bound
        .extensions()
        .filter((item) => item.id)
        .map(({ id, label, keyLabel, module, keys, run, runKey, overPage, when }) => ({
            id,
            // Only the loader can supply a saved core id. Installed actions keep their old priority and Shift behavior.
            core: id.startsWith("core:"),
            label: keyLabel ?? label,
            module,
            keys,
            run: runKey ?? run,
            overPage,
            when,
        }));

    return resolveKeys([...core, ...added], bound.choices() ?? {}, reservedBy);
}

export const actionRow = (id) => actionKeys().find((row) => row.id === id);

/** An action's key for `Keys` ("Alt N"), or undefined when it has none. */
export function actionChips(id) {
    const key = actionRow(id)?.key;

    return key ? keyNames(key).join(" ") : undefined;
}

/** An action's key in words ("Alt+N"), or "" when it has none. */
export function actionText(id) {
    const key = actionRow(id)?.key;

    return key ? keyText(key) : "";
}

/** The end of an action's tooltip: " (Alt+N)", or nothing. */
export function keyHint(id) {
    const text = actionText(id);

    return text && ` (${text})`;
}

/** The action that a key belongs to, in words, or null: for Assistant mode's own recorder. */
export function actionWith(key) {
    const name = writeKey(key);

    return actionKeys().find((row) => row.key && writeKey(row.key) === name)?.label ?? null;
}

// ─── A key pressed ────────────────────────────────────────────────────────────

/** The action that a press runs. A key the app starts with also works with Shift held, unless that is another's. */
export function pressedAction(event) {
    const pressed = pressedOf(event);

    // Typing asks nothing of the table.
    if (!pressed.ctrlKey && !pressed.altKey && !pressed.metaKey && !/^F\d/.test(pressed.key)) {
        return undefined;
    }

    const rows = actionKeys().filter((row) => row.key);

    return (
        rows.find((row) => hits(row.key, pressed)) ??
        (pressed.altKey && pressed.shiftKey && !pressed.ctrlKey && !pressed.metaKey
            ? rows.find(
                  (row) =>
                      row.core && !row.changed && hits(row.key, { ...pressed, shiftKey: false }),
              )
            : undefined)
    );
}

/** The launcher, session numbers and global actions stay with the app even while a panel forwards other keys. */
export function reservedKey(event) {
    const mod = event.ctrlKey || event.metaKey;

    if (mod && !event.altKey) {
        const key = event.key.toLowerCase();

        if (key === "k" || (key === "b" && !actionRow("core:sidebar").changed)) {
            return true;
        }
    }

    return (
        (event.altKey && !mod && /^Digit[1-9]$/.test(event.code)) ||
        pressedAction(event)?.overPage === true
    );
}

/**
 * Run the action that a keydown asks for, and take the key from the browser. False when there is none, or it cannot run
 * now: the key then does what it does without the app. `typing` says that the keys go to a text field, and `covered` that
 * a sheet or the launcher is open, where an extension's action does not run.
 */
export function runKey(event, { typing = false, covered = false, apple = APPLE } = {}) {
    // Option types characters on Apple keyboards, and AltGr does on many layouts.
    if (event.getModifierState?.("AltGraph") || (typing && editsText(event, apple))) {
        return false;
    }

    const row = pressedAction(event);

    if (!row?.run || (row.when && !row.when())) {
        return false;
    }

    if (row.core) {
        if (row.run() === false) {
            return false;
        }
    } else if (covered) {
        return false;
    } else if (!event.repeat) {
        // Held down, it runs once.
        row.run();
    }

    event.preventDefault();

    return true;
}

// ─── Another key ──────────────────────────────────────────────────────────────

/**
 * Read a keydown while the person records a key for action `id`: `{ pending: true }` for a modifier alone, `{ cancel:
 * true }` for Esc, `{ reason }` for a key that an action cannot have, else the `key`, and `taken`, the other action that
 * has it now. Only a real press counts: a script's event records nothing.
 */
export function recordAction(event, id, apple = APPLE) {
    if (
        !event.isTrusted ||
        event.isComposing ||
        /^(Control|Alt|AltGraph|Shift|Meta|OS|Fn|CapsLock)$/.test(event.key)
    ) {
        return { pending: true };
    }

    const plain = !event.ctrlKey && !event.altKey && !event.metaKey;

    if (event.key === "Escape" && plain) {
        return { cancel: true };
    }

    if (event.getModifierState?.("AltGraph")) {
        return { reason: "That key types a character here." };
    }

    const pressed = pressedOf(event);
    const key = parseActionKey(
        writeKey(event.altKey ? { ...pressed, key: CHARACTERS[event.code] ?? event.key } : pressed),
        apple,
    );

    if (key === null) {
        return {
            reason: plain
                ? `Hold Ctrl${apple ? ", Option, or ⌘" : " or Alt"} with the key.`
                : "The app or text editing needs that key.",
        };
    }

    const fixed = reservedBy(key);

    if (fixed) {
        return { reason: `${keyText(key, apple)} is for “${fixed}”.` };
    }

    const name = writeKey(key);
    const taken = actionKeys().find(
        (row) => row.id !== id && row.key && writeKey(row.key) === name,
    );

    return { key, ...(taken ? { taken } : {}) };
}

/**
 * The person's choices once action `id` has `key` (null for no key, undefined for the one it starts with). An action
 * that the person gave the same key loses it. One that started with it has none until this one lets go.
 */
export function withKey(choices, id, key, rows = actionKeys()) {
    const next = { ...choices };
    const row = rows.find((each) => each.id === id);
    const name = key && writeKey(key);
    const first = parseActionKey(row?.keys);
    const same = (other) => other.id !== id && other.wanted && writeKey(other.wanted) === name;

    if (name) {
        for (const other of rows) {
            if (other.changed && same(other)) {
                next[other.id] = null;
            }
        }
    }

    // The key it starts with is no choice, unless another action starts with it too, and can come first.
    const again = name && first && writeKey(first) === name;

    if (
        key === undefined ||
        (again && (row.core || !rows.some((each) => !each.changed && same(each))))
    ) {
        delete next[id];
    } else {
        next[id] = name;
    }

    return next;
}
