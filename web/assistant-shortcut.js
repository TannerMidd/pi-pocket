// Assistant mode's hold-to-talk shortcut: the platform's default or the person's own (`prefs().assistantShortcut`),
// matched on `event.code` so keyboard layouts do not matter, shown as key names, and recorded in App settings.
// Leaf module: no Preact or view dependency.
import { prefs } from "./theme.js";

const nav = () => globalThis.navigator;

/** The platform's name, read when asked so that a test can stub it. */
const platform = () => nav()?.userAgentData?.platform || nav()?.platform || "";

/** Whether this is an Apple device, where Option is Alt and Cmd is Meta. */
export const onApple = () => /mac|iphone|ipad|ios/i.test(platform());

/** Whether this is Windows. */
export const onWindows = () => /^win/i.test(platform());

/**
 * The default. Windows opens the window menu on Alt+Space (and Alt+Shift+Space), before the page sees it, so Windows
 * gets Ctrl+Shift+Space, which neither Windows nor Edge uses. Elsewhere Alt+Space (Option+Space on macOS), with Shift
 * also held or not, as before: a desktop that takes Alt+Space often leaves Alt+Shift+Space free.
 */
export function defaultShortcut() {
    return onWindows()
        ? { code: "Space", ctrl: true, alt: false, shift: true, meta: false }
        : { code: "Space", ctrl: false, alt: true, shift: false, meta: false, anyShift: true };
}

const valid = (value) =>
    value !== null &&
    typeof value === "object" &&
    typeof value.code === "string" &&
    value.code !== "" &&
    (value.ctrl || value.alt || value.shift || value.meta);

/** The person's shortcut, or the default when none is chosen. */
export function assistantShortcut() {
    const own = prefs().assistantShortcut;

    return valid(own)
        ? {
              code: own.code,
              ctrl: own.ctrl === true,
              alt: own.alt === true,
              shift: own.shift === true,
              meta: own.meta === true,
          }
        : defaultShortcut();
}

/**
 * Whether Alt (Option on Apple) is down. On Apple, Chromium and Safari report Option as `altKey` alone, while Firefox
 * (`widget/cocoa/nsCocoaUtils.mm`) also sets `AltGraph`: either counts. Elsewhere AltGr types characters, so it is
 * not Alt.
 */
export function altActive(event, apple = onApple()) {
    const altGraph = Boolean(event.getModifierState?.("AltGraph"));

    return apple ? Boolean(event.altKey || altGraph) : Boolean(event.altKey) && !altGraph;
}

/** Whether `event` presses `shortcut`: the same key, and exactly its modifiers. */
export function matchesShortcut(event, shortcut = assistantShortcut(), apple = onApple()) {
    if (event.code !== shortcut.code) {
        return false;
    }

    if (!apple && event.getModifierState?.("AltGraph")) {
        return false;
    }

    return (
        altActive(event, apple) === shortcut.alt &&
        Boolean(event.ctrlKey) === shortcut.ctrl &&
        Boolean(event.metaKey) === shortcut.meta &&
        (shortcut.anyShift === true || Boolean(event.shiftKey) === shortcut.shift)
    );
}

/** Whether every modifier `shortcut` needs is still down: when one is not, a hold whose keyup got lost ends. */
export function modifiersHeld(event, shortcut = assistantShortcut(), apple = onApple()) {
    return (
        (!shortcut.ctrl || Boolean(event.ctrlKey)) &&
        (!shortcut.alt || altActive(event, apple)) &&
        (!shortcut.shift || Boolean(event.shiftKey)) &&
        (!shortcut.meta || Boolean(event.metaKey))
    );
}

const MODIFIER_KEYS = {
    Control: "ctrl",
    Alt: "alt",
    AltGraph: "alt",
    Shift: "shift",
    Meta: "meta",
    OS: "meta",
};

/** Whether the keyup of `event` lets go of the shortcut: its main key, or one of its modifiers. */
export function releasesShortcut(event, shortcut = assistantShortcut(), apple = onApple()) {
    // AltGr is Alt only on Apple keyboards, where Firefox reports Option as it.
    const modifier = event.key === "AltGraph" && !apple ? undefined : MODIFIER_KEYS[event.key];

    return (
        event.code === shortcut.code ||
        (modifier !== undefined && shortcut[modifier] === true) ||
        !modifiersHeld(event, shortcut, apple)
    );
}

const KEY_NAMES = {
    Space: "Space",
    Enter: "Enter",
    Backspace: "Backspace",
    Delete: "Delete",
    Insert: "Insert",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Backquote: "`",
    Minus: "-",
    Equal: "=",
    BracketLeft: "[",
    BracketRight: "]",
    Backslash: "\\",
    Semicolon: ";",
    Quote: "'",
    Comma: ",",
    Period: ".",
    Slash: "/",
    IntlBackslash: "\\",
};

/** A key's name from its `code`: the key at that place on a US keyboard. */
export function keyName(code) {
    const plain = /^(?:Key|Digit)(.)$/.exec(code);

    if (plain) {
        return plain[1];
    }

    const numpad = /^Numpad(.+)$/.exec(code);

    if (numpad) {
        return `Num${numpad[1]}`;
    }

    return KEY_NAMES[code] ?? code;
}

/** The shortcut as key names, modifiers first: ["Ctrl", "Shift", "Space"]. */
export function shortcutKeys(
    shortcut = assistantShortcut(),
    apple = onApple(),
    windows = onWindows(),
) {
    return [
        shortcut.ctrl && "Ctrl",
        shortcut.alt && (apple ? "Option" : "Alt"),
        shortcut.shift && "Shift",
        shortcut.meta && (apple ? "Cmd" : windows ? "Win" : "Meta"),
        keyName(shortcut.code),
    ].filter(Boolean);
}

/** The shortcut as text: "Ctrl+Shift+Space". */
export const shortcutText = (
    shortcut = assistantShortcut(),
    apple = onApple(),
    windows = onWindows(),
) => shortcutKeys(shortcut, apple, windows).join("+");

/** The shortcut as the Shortcuts sheet writes keys: chips with "or" between chords. */
export function shortcutChords(shortcut = assistantShortcut(), apple = onApple()) {
    const keys = shortcutKeys(shortcut, apple).join(" ");

    if (!shortcut.anyShift) {
        return keys;
    }

    return `${keys} or ${shortcutKeys({ ...shortcut, shift: true }, apple).join(" ")}`;
}

const LETTER = /^Key[A-Z]$/;
const DIGIT = /^Digit[0-9]$/;
const TYPES =
    /^(?:Key[A-Z]|Digit[0-9]|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter|Equal|Comma)|Space|Enter|Backquote|Minus|Equal|Bracket(?:Left|Right)|Backslash|Semicolon|Quote|Comma|Period|Slash|IntlBackslash)$/;

/** Ctrl (Cmd on Apple) with a letter: what the browser, text editing, or the app does with it. */
const MOD_LETTERS = {
    KeyW: "closes the tab",
    KeyT: "opens a new tab",
    KeyN: "opens a new window",
    KeyK: "opens the launcher",
    KeyB: "folds the sidebar",
    KeyF: "finds in this session",
    KeyL: "goes to the address bar",
    KeyR: "reloads the page",
    KeyQ: "quits the browser",
    KeyC: "copies",
    KeyV: "pastes",
    KeyX: "cuts",
    KeyA: "selects all",
    KeyZ: "undoes",
    KeyY: "redoes",
};

/** Alt (Option) with a key: the app's own shortcuts (`app.js`), on every platform. */
const APP_ALT_KEYS = {
    KeyA: "opens PiP",
    KeyV: "starts dictation",
    KeyN: "starts a new session",
    KeyB: "opens the browser panel",
    KeyE: "opens the Files tile",
    KeyP: "shows peek tiles",
    KeyT: "shows thinking",
    ArrowUp: "goes to the previous session",
    ArrowDown: "goes to the next session",
};

/** Alt with a key, on Windows and Linux: the browser's. */
const BROWSER_ALT_KEYS = {
    KeyD: "goes to the address bar",
    KeyF: "opens the browser menu",
    ArrowLeft: "goes back",
    ArrowRight: "goes forward",
    Home: "opens the home page",
    F4: "closes the window",
};

/** Option with a key, on macOS: text editing, and the dead keys that start an accented letter. */
const OPTION_KEYS = {
    ArrowLeft: "moves by word",
    ArrowRight: "moves by word",
    Backspace: "deletes a word",
    Delete: "deletes a word",
    KeyE: "types an accent",
    KeyI: "types an accent",
    KeyN: "types an accent",
    KeyU: "types an accent",
    Backquote: "types an accent",
};

/**
 * Why the app, the browser, or the system already uses `combo`, in a few words, or "" when it is free. The list holds
 * the shortcuts that matter most, not every one of every browser.
 */
export function refusal(combo, apple = onApple(), windows = onWindows()) {
    const label = shortcutText(combo, apple, windows);
    const mod = apple ? combo.meta && !combo.ctrl : combo.ctrl && !combo.meta;
    const only = (name) =>
        ["ctrl", "alt", "shift", "meta"].every((each) => Boolean(combo[each]) === (each === name));
    const { code } = combo;

    if (code === "Escape") {
        return "Esc closes things in the app.";
    }

    if (code === "Tab") {
        return `${label} moves focus or switches tabs and windows.`;
    }

    // A lock key toggles: some systems send no keyup until it is pressed again, so it cannot be held.
    if (/^(?:CapsLock|NumLock|ScrollLock)$/.test(code)) {
        return `${keyName(code)} toggles, so it cannot be held.`;
    }

    if (windows && combo.meta) {
        return "Windows keeps the shortcuts with the Windows key.";
    }

    // Browsers on macOS send no keyup for a key let go while Cmd is down, so a hold would not end.
    if (apple && combo.meta) {
        return "macOS does not report the key coming up while Cmd is held.";
    }

    if (windows && code === "Space" && combo.alt && !combo.ctrl && !combo.meta) {
        return `Windows opens the window menu on ${label}.`;
    }

    if (code === "Space" && only("ctrl")) {
        return `Input methods switch on ${label}.`;
    }

    if (only("ctrl") && code === "KeyR") {
        return `${label} searches what you sent before.`;
    }

    if (!apple && only("shift") && code === "F10") {
        return `${label} opens the context menu.`;
    }

    if (!apple && only("ctrl") && code === "F4") {
        return `${label} closes the tab.`;
    }

    if (combo.alt && !combo.ctrl && !combo.meta) {
        if (DIGIT.test(code) && code !== "Digit0") {
            return `${label} jumps to a session.`;
        }

        const does = APP_ALT_KEYS[code] ?? (apple ? OPTION_KEYS[code] : BROWSER_ALT_KEYS[code]);

        if (does) {
            return `${label} ${does}.`;
        }
    }

    if (mod && !combo.alt) {
        if (!combo.shift && MOD_LETTERS[code]) {
            return `${label} ${MOD_LETTERS[code]}.`;
        }

        if (LETTER.test(code) || DIGIT.test(code)) {
            return `Browsers and text editing use ${label}.`;
        }

        if (
            /^(?:Enter|Backspace|Delete|Insert|Arrow.+|Home|End|Page(?:Up|Down)|Minus|Equal)$/.test(
                code,
            )
        ) {
            return `${label} edits text, sends, or zooms.`;
        }
    }

    if (
        only("shift") &&
        (TYPES.test(code) ||
            /^(?:Arrow.+|Home|End|Page(?:Up|Down)|Backspace|Delete|Insert)$/.test(code))
    ) {
        return `${label} types, edits, or selects text.`;
    }

    if (/^F(?:5|11|12)$/.test(code) && !combo.alt) {
        return `Browsers use ${label}.`;
    }

    return "";
}

const MODIFIER_CODES = /^(?:Control|Alt|Shift|Meta|OS)(?:Left|Right)?$|^AltGraph$|^Fn/;

/**
 * Read a keydown while recording: `{ pending: true }` for a modifier alone (keep waiting), `{ cancel: true }` for Esc,
 * `{ reason }` when the combination cannot be used, or `{ shortcut }` to keep.
 */
export function recordKey(event, apple = onApple(), windows = onWindows()) {
    if (MODIFIER_CODES.test(event.code) || MODIFIER_KEYS[event.key] || event.code === "") {
        return { pending: true };
    }

    const shortcut = {
        code: event.code,
        ctrl: Boolean(event.ctrlKey),
        alt: altActive(event, apple),
        shift: Boolean(event.shiftKey),
        meta: Boolean(event.metaKey),
    };
    const plain = !shortcut.ctrl && !shortcut.alt && !shortcut.shift && !shortcut.meta;

    if (event.code === "Escape" && plain) {
        return { cancel: true };
    }

    if (!apple && event.getModifierState?.("AltGraph")) {
        return { reason: "AltGr types characters. Choose other keys." };
    }

    if (plain) {
        return {
            reason: apple
                ? "Hold Ctrl, Option, or Shift with the key."
                : windows
                  ? "Hold Ctrl, Alt, or Shift with the key."
                  : "Hold Ctrl, Alt, Shift, or Meta with the key.",
        };
    }

    const reason = refusal(shortcut, apple, windows);

    return reason ? { reason } : { shortcut };
}
