// The keyboard shortcuts, as a list. The keys themselves are handled in app.js.
import { shortcutChords } from "../assistant-shortcut.js";
import { assistantEnabled } from "../assistant-mode.js";
import { boxKeyRows } from "../box-keys.js";
import { browserAvailable } from "../browser.js";
import { pipAvailable } from "../pip.js";
import { closeSheet } from "../store.js";
import { html, Keys, Sheet } from "../ui.js";
import { voiceAvailable } from "../voice.js";

// Each row: its keys, what they do, and when they work, where that depends on a feature that can be off. An "or"
// between keys means either one, and a "…" a run from one to the other.
const SHORTCUTS = [
    [
        "Sessions",
        [
            ["Mod K", "Launcher: sessions, actions, themes"],
            ["Alt 1 … Alt 9", "Jump to a session (pinned & recent order)"],
            ["1 … 5", "On the home screen: jump to a recent session"],
            ["Alt ↑ or Alt ↓", "Previous or next session"],
            ["Alt N", "New session"],
            ["Mod 1 … Mod 9", "In New session: start in a favorite folder"],
            ["Alt", "Hold to see session numbers"],
            ["Mod B", "Fold or unfold the sidebar"],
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
            ["Alt B", "Open or close the browser", browserAvailable],
            ["Alt E", "Toggle Files & Changes panel"],
            ["Alt A", "Toggle PiP", pipAvailable],
            [
                // The person's own keys, or the platform's default, read as the sheet draws.
                shortcutChords,
                "Hold for Assistant mode (change in App settings)",
                assistantEnabled,
            ],
            ["Alt P", "Show or hide peek tiles"],
            ["Alt T", "Show thinking folded or open, or turn it off"],
            ["Mod F", "Find in this session"],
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
            ["Alt V", "Start or stop dictation", voiceAvailable],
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

export function ShortcutsSheet() {
    // Extensions' keys in the message boxes (`pocket.composerKey`), right after the box's own.
    const keys = boxKeyRows();
    const groups = SHORTCUTS.flatMap((group) =>
        group[0] === "Message box" && keys.length > 0
            ? [group, ["Message box: from extensions", keys]]
            : [group],
    );

    return html`<${Sheet}
        title="Keyboard shortcuts"
        onClose=${closeSheet}
        className="shortcuts-sheet"
    >
        <div class="shortcut-groups">
            ${groups.map(
                ([title, rows]) => html`<div class="group" key=${title}>
                    <div class="group-title">${title}</div>
                    <dl class="shortcuts">
                        ${rows
                            .filter(([, , works]) => works?.() ?? true)
                            .map(
                                ([keys, text]) => html`<dt><${Chords} keys=${chordsOf(keys)} /></dt>
                            <dd>${text}</dd>`,
                            )}
                    </dl>
                </div>`,
            )}
            <p class="muted small">
                Launcher prefixes: <kbd>></kbd> actions, <kbd>@</kbd> sessions, <kbd>#</kbd> themes.
            </p>
        </div>
    <//>`;
}
