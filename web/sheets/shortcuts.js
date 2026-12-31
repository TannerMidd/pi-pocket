// The keyboard shortcuts, as a list. The keys of actions (`keys.js`) change here, with a press on them; the others are
// handled where they work, and stay.
import { useState } from "preact/hooks";
import { heldShortcut, plainShortcut } from "../pip-settings.js";
import { boxKeyRows } from "../box-keys.js";
import { settingsRows } from "../settings-rows.js";
import { actionKeys, keyNames, keyText, recordAction, withKey } from "../keys.js";
import { screenRows } from "../screen-view.js";
import { closeSheet } from "../store.js";
import { changeKeys, prefs } from "../theme.js";
import { html, Keys, Sheet } from "../ui.js";

// Each row: an action's id (`keys.js`), whose key a person can change, or the keys, what they do, and when they work,
// where that depends on a feature that can be off. An "or" between keys means either one, and a "…" a run from one to
// the other.
const SHORTCUTS = [
    [
        "Sessions",
        [
            ["Mod K", "Launcher: sessions, actions, themes"],
            ["Alt 1 … Alt 9", "Jump to a session (pinned & recent order)"],
            ["1 … 5", "On the home screen: jump to a recent session"],
            "core:previous-session",
            "core:next-session",
            "core:new-session",
            ["Mod 1 … Mod 9", "In New session: start in a favorite folder"],
            ["Alt", "Hold to see session numbers"],
            "core:sidebar",
            ["Mod Click", "In the sidebar: select a session; drag to select every one you pass"],
            ["Shift Click", "In the sidebar: select a run of sessions"],
        ],
    ],
    [
        "Folder picker",
        [
            ["Mod L", "Type a folder path"],
            ["/ or ~", "Start typing a path from root or home"],
            ["Backspace", "Up one folder"],
            ["Mod Enter", "Confirm the selected or current folder"],
        ],
    ],
    [
        "Panels",
        [
            "core:browser",
            "core:files",
            "core:changes",
            "core:pip",
            () =>
                settingsRows(
                    "shortcuts",
                    () => heldShortcut(Chords),
                    () => plainShortcut(Chords),
                ),
            "core:peeks",
            "core:next-widget",
            "core:thinking",
            "core:find",
        ],
    ],
    [
        "Message box",
        [
            ["/", "Commands"],
            ["@", "Mention a file or folder"],
            ["!", "Run a command (!! keeps it from Pi)"],
            ["↑", "In an empty box: what you sent before"],
            ["Mod Enter", "Send with the other mode (Steer / Queue)"],
            ["Ctrl R", "Search what you sent before"],
            "core:dictation",
            ["Esc Esc", "Stop Pi while it works"],
        ],
    ],
    [
        "Changes",
        [
            ["j or k", "The next or previous file"],
            ["n or p", "The next or previous change"],
            ["v", "Mark the file viewed, or not"],
            ["s", "The layout: auto, split, or unified"],
            ["w", "Wrap long lines, or not"],
        ],
    ],
    [
        "Anywhere",
        [
            ["?", "This list, outside a text field"],
            ["Esc", "Close what is open"],
            ["Mod Click", "Reveal file path in server file manager (owner)"],
        ],
    ],
];

/** A row's keys: written out, or a function that reads them. */
const chordsOf = (keys) => (typeof keys === "function" ? keys() : keys);

/** Keys as chips, each key of a chord in its own, with the "or" and "…" between chords left plain. */
function Chords({ keys }) {
    return keys
        .split(/ (or|…) /)
        .map((key) =>
            key === "or" || key === "…"
                ? html`<span class="muted">${key}</span>`
                : html`<span class="shortcut-chord"><${Keys} keys=${key} /></span>`,
        );
}

const PROMPT = "Press the new keys. Esc cancels.";

/**
 * An action and its key, a button that records another one. While it is open: what the last press came to, and what else
 * the person can do. `open` is that state (`{ recording, text, refused, key }`), or null; `set` changes it.
 */
function ActionRow({ row, open, set }) {
    const recording = open?.recording === true;
    const label =
        row.module && row.module !== row.label ? `${row.label} (${row.module})` : row.label;
    const keys = row.key ? keyText(row.key) : "no key";

    const record = () => set({ recording: true, text: PROMPT });

    const save = (key, text) => {
        changeKeys((choices) => withKey(choices, row.id, key));
        set({ recording: false, text });
    };

    const use = (key) => save(key, `Changed to ${keyText(key)}.`);

    const onKeyDown = (event) => {
        if (!recording) {
            // Esc held down: its repeats after the first cancelled must not close the sheet too.
            if (event.key === "Escape" && event.repeat) {
                event.preventDefault();
            }

            return;
        }

        // Tab moves on, as everywhere: to the choices beside the key, and out of the row, which cancels.
        if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
            return;
        }

        // Ahead of the app's own shortcuts, the sheet's Esc, and the browser's where it lets a page have them.
        event.preventDefault();
        event.stopPropagation();

        const { pending, cancel, reason, key, taken } = recordAction(event, row.id);

        if (pending) {
            return;
        }

        if (cancel) {
            set(null);
        } else if (reason) {
            set({ recording: true, text: reason, refused: true });
        } else if (taken) {
            set({
                recording: true,
                text: `${keyText(key)} is for “${taken.label}”.`,
                refused: true,
                key,
            });
        } else {
            use(key);
        }
    };

    // The buttons go once pressed: the key keeps the focus, for the next press and for the keyboard.
    const choose = (run) => (event) => {
        event.currentTarget.closest(".shortcut-row").querySelector(".shortcut-key").focus();
        run();
    };

    const choice = (name, run) => html`<button
        type="button"
        class="button small ghost"
        onMouseDown=${(event) => event.preventDefault()}
        onClick=${choose(run)}
    >
        ${name}
    </button>`;

    return html`<div
        class="shortcut-row"
        onFocusOut=${(event) =>
            open && !event.currentTarget.contains(event.relatedTarget) && set(null)}
    >
        <dt>
            <button
                type="button"
                class=${`shortcut-key ${recording ? "recording" : ""}`}
                data-action=${row.id}
                data-recording=${recording}
                aria-label=${recording ? `${label}: press the new keys` : `${label}: ${keys}. Change`}
                aria-pressed=${recording}
                onClick=${(event) => {
                    // Safari leaves a clicked button unfocused, and the keys go to what has focus.
                    event.currentTarget.focus();

                    if (recording) {
                        set(null);
                    } else {
                        record();
                    }
                }}
                onKeyDown=${onKeyDown}
            >
                ${
                    recording
                        ? "Press keys…"
                        : row.key
                          ? html`<${Keys} keys=${keyNames(row.key).join(" ")} />`
                          : "Add key"
                }
            </button>
        </dt>
        <dd>
            ${label}
            ${
                row.taken &&
                !recording &&
                html`<span class="shortcut-note">${keyText(row.wanted)} is for “${row.taken}”.</span>`
            }
            ${
                open &&
                html`<span
                        class=${`shortcut-note ${open.refused ? "refused" : ""}`}
                        role="status"
                        aria-live="polite"
                    >
                        ${open.text}
                    </span>
                    <div class="shortcut-actions">
                        ${open.key && choice("Use it here", () => use(open.key))}
                        ${row.wanted && choice("No key", () => save(null, "It has no key now."))}
                        ${
                            row.changed &&
                            choice("Reset", () =>
                                save(undefined, "Reset to the key it started with."),
                            )
                        }
                    </div>`
            }
        </dd>
    </div>`;
}

export function ShortcutsSheet() {
    // The action whose key is open to change: one at a time.
    const [editing, setEditing] = useState(null);
    const actions = actionKeys();
    const added = actions.filter((row) => !row.core).map((row) => row.id);
    // Extensions' keys in the message boxes (`pocket.composerKey`), right after the box's own.
    const keys = boxKeyRows();
    const groups = SHORTCUTS.flatMap((group) =>
        group[0] === "Message box" && keys.length > 0
            ? [group, ["Message box: from extensions", keys]]
            : [group],
    );

    if (added.length > 0) {
        groups.splice(-2, 0, ["Actions from extensions", added]);
    }

    const draw = (each) => {
        if (typeof each === "function") {
            return each();
        }

        if (typeof each !== "string") {
            const [keys, text, works] = each;

            return (
                (works?.() ?? true) &&
                html`<dt><${Chords} keys=${chordsOf(keys)} /></dt>
                    <dd>${text}</dd>`
            );
        }

        // An action whose feature is off has no row.
        const row = actions.find(({ id }) => id === each);

        return (
            row &&
            html`<${ActionRow}
                key=${each}
                row=${row}
                open=${editing?.id === each ? editing : null}
                set=${(open) =>
                    setEditing((now) =>
                        open ? { ...open, id: each } : now?.id === each ? null : now,
                    )}
            />`
        );
    };

    const drawGroup = ([title, rows]) => html`<div class="group" key=${title}>
        <div class="group-title">${title}</div>
        <dl class="shortcuts">${rows.map(draw)}</dl>
    </div>`;
    const canReset = Object.keys(prefs().keys ?? {}).length > 0;

    // On the press, an open row keeps the focus: it would close, and move the button from under the pointer.
    const hold = (event) => event.preventDefault();

    const resetAll = () => {
        // A button for it goes with the last change: the focus stays in the sheet.
        document.querySelector(".shortcuts-sheet")?.focus();
        changeKeys(() => ({}));
    };

    const footer = html`<p class="muted small">
            Launcher prefixes: <kbd>></kbd> actions, <kbd>@</kbd> sessions, <kbd>#</kbd> themes.
        </p>
        <p class="muted small shortcut-foot">
            Press an outlined key to change it in this browser.
            ${
                canReset &&
                html`<button
                    type="button"
                    class="button small ghost"
                    onMouseDown=${hold}
                    onClick=${resetAll}
                >
                    Reset all
                </button>`
            }
        </p>`;

    // A group's id is its title in small letters: "folder-picker". A key records only in the app's own row.
    const describe = () => {
        const { list, parts, required } = screenRows(
            "group",
            groups,
            ([title]) => ({ id: title.toLowerCase().replace(/[^a-z]+/g, "-"), title }),
            drawGroup,
        );

        return {
            model: { groups: list, canReset },
            replace() {
                const commands = screenRows(
                    "command",
                    actions,
                    (row) => ({
                        id: row.id,
                        label: row.label,
                        key: row.key ? keyText(row.key) : "",
                        changed: Boolean(row.changed),
                        recording: editing?.id === row.id,
                    }),
                    (row) => draw(row.id),
                );

                return { model: { commands: commands.list }, parts: commands.parts };
            },
            actions: { resetAll: () => canReset && resetAll() },
            parts: { ...parts, Footer: () => footer },
            required,
        };
    };

    return html`<${Sheet}
        title="Keyboard shortcuts"
        onClose=${closeSheet}
        className="shortcuts-sheet"
        describe=${describe}
    >
        <div class="shortcut-groups">${groups.map(drawGroup)} ${footer}</div>
    <//>`;
}
