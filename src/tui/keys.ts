/**
 * Single key-binding table for pocket-tui. Both the footer hints and the help overlay read from this table so keys are
 * defined in one place and stay in sync.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

export type KeyContext = "global" | "picker" | "session" | "transcript" | "waiting";

export interface KeyBinding {
    /** Where the key applies. */
    context: KeyContext;
    /** Human-readable key label shown in help and the footer. */
    key: string;
    /** Short label for the footer (1-2 words). */
    short: string;
    /** Full description for the help overlay. */
    description: string;
    /** Priority in the compact footer (lower number = more important; omitted = not in footer). */
    footerOrder?: number;
    /** Optional condition for when this binding is featured in the footer. */
    when?: "idle" | "busy";
}

export const KEY_BINDINGS: readonly KeyBinding[] = [
    // Picker
    {
        context: "picker",
        key: "Enter",
        short: "open",
        description: "Open the selected session",
        footerOrder: 1,
    },
    {
        context: "picker",
        key: "Ctrl+N",
        short: "new",
        description: "Start a new session in a chosen folder",
        footerOrder: 2,
    },
    {
        context: "picker",
        key: "Tab",
        short: "group",
        description: "Toggle Recent vs Folders grouping",
        footerOrder: 3,
    },
    {
        context: "picker",
        key: "Ctrl+R",
        short: "rename",
        description: "Rename the selected session (or F2)",
        footerOrder: 4,
    },
    {
        context: "picker",
        key: "Ctrl+X",
        short: "archive",
        description: "Archive or unarchive the selected session (with confirmation)",
        footerOrder: 5,
    },
    {
        context: "picker",
        key: "Ctrl+A",
        short: "archived",
        description: "Show or hide archived sessions",
    },
    {
        context: "picker",
        key: "↑↓",
        short: "move",
        description: "Move selection in the session list",
    },
    {
        context: "picker",
        key: "Type",
        short: "filter",
        description: "Fuzzy-filter sessions by number, title, or folder",
    },
    {
        context: "picker",
        key: "Esc",
        short: "back",
        description: "Clear filter, or return to the open session",
    },
    {
        context: "picker",
        key: "?",
        short: "help",
        description: "Show keyboard shortcuts (when filter is empty, or F1)",
    },

    // Session (composer focused)
    {
        context: "session",
        key: "Esc",
        short: "stop",
        description: "Stop Pi while it works",
        footerOrder: 1,
        when: "busy",
    },
    {
        context: "session",
        key: "Enter",
        short: "send",
        description: "Send the message",
        footerOrder: 1,
        when: "idle",
    },
    {
        context: "session",
        key: "Tab",
        short: "focus",
        description: "Switch focus between composer, waiting card, and transcript",
        footerOrder: 2,
    },
    {
        context: "session",
        key: "Ctrl+O",
        short: "sessions",
        description: "Open the session picker",
        footerOrder: 4,
    },
    {
        context: "session",
        key: "?",
        short: "help",
        description: "Show keyboard shortcuts (when composer is empty, or F1)",
        footerOrder: 5,
    },
    {
        context: "session",
        key: "Ctrl+C",
        short: "quit",
        description: "Clear the message box, or quit when empty",
    },
    {
        context: "session",
        key: "Shift/Alt+Enter · Ctrl+J",
        short: "newline",
        description: "Insert a new line (\\ + Enter also works in every terminal)",
    },
    {
        context: "session",
        key: "Ctrl+L",
        short: "model",
        description: "Open the model and thinking-level picker (or /model)",
        footerOrder: 3,
    },
    {
        context: "session",
        key: "Ctrl+Q",
        short: "queue",
        description: "Edit, withdraw, or change mode of queued/held messages",
    },
    {
        context: "session",
        key: "Ctrl+T",
        short: "mode",
        description: "While Pi works, cycle send mode: steer / queue / interrupt",
    },
    {
        context: "session",
        key: "Alt+A / Ctrl+U",
        short: "attach",
        description: "Attach a local file by path (Ctrl+K removes last chip when empty)",
    },
    {
        context: "session",
        key: "Alt+S / Alt+G",
        short: "sub/bg",
        description: "Open subagents list (Alt+S) or background tasks (Alt+G); Alt+P shows people",
    },
    {
        context: "session",
        key: "/ · @ · ! / !!",
        short: "cmds",
        description: "Slash commands, @ file mentions, ! shell (shared), !! shell (private)",
    },
    {
        context: "session",
        key: "↑",
        short: "history",
        description: "Recall earlier messages when the composer is empty",
    },
    {
        context: "session",
        key: "Ctrl+↑/↓",
        short: "select",
        description: "Move selection through transcript entries without leaving the composer",
    },
    {
        context: "session",
        key: "Alt+E / Ctrl+E",
        short: "expand",
        description: "Open or fold the selected (or latest) tool call or thought",
    },
    {
        context: "session",
        key: "PgUp/PgDn",
        short: "scroll",
        description: "Scroll the transcript",
    },
    {
        context: "session",
        key: "Ctrl+Home/End",
        short: "top/end",
        description: "Jump to the start or end of the transcript",
    },
    {
        context: "session",
        key: "Ctrl+D",
        short: "quit",
        description: "Quit when the message box is empty",
    },

    // Transcript focused
    {
        context: "transcript",
        key: "↑↓/jk",
        short: "select",
        description: "Select the previous or next transcript entry",
        footerOrder: 1,
    },
    {
        context: "transcript",
        key: "Enter",
        short: "toggle",
        description: "Open or fold a selected tool call or thought",
        footerOrder: 2,
    },
    {
        context: "transcript",
        key: "c",
        short: "copy",
        description: "Copy the selected entry to the clipboard",
        footerOrder: 3,
    },
    {
        context: "transcript",
        key: "Tab/Esc",
        short: "composer",
        description: "Return focus to the message composer",
        footerOrder: 4,
    },
    {
        context: "transcript",
        key: "?",
        short: "help",
        description: "Show keyboard shortcuts",
        footerOrder: 5,
    },

    // Waiting card (approvals / ask)
    {
        context: "waiting",
        key: "y/n",
        short: "allow/deny",
        description: "Allow or decline a pending approval",
        footerOrder: 1,
    },
    {
        context: "waiting",
        key: "↑↓/Space/Enter",
        short: "answer",
        description: "Choose and submit answers to Pi's questions",
        footerOrder: 2,
    },
    {
        context: "waiting",
        key: "Ctrl+D",
        short: "decline",
        description: "Decline Pi's question card",
        footerOrder: 3,
    },
    {
        context: "waiting",
        key: "Tab/Esc",
        short: "composer",
        description: "Return focus to the message box",
        footerOrder: 4,
    },

    // Global
    {
        context: "global",
        key: "F1",
        short: "help",
        description: "Open or close this help overlay from anywhere",
    },
    {
        context: "global",
        key: "Ctrl+O",
        short: "sessions",
        description: "Open the session picker from anywhere",
    },
    {
        context: "global",
        key: "Ctrl+N",
        short: "new session",
        description: "Start a new session from anywhere",
    },
];

/** The prioritized footer hints for `context` (3-5 items). */
export function footerBindingList(
    context: Exclude<KeyContext, "global">,
    busy = false,
): KeyBinding[] {
    const state = busy ? "busy" : "idle";

    return KEY_BINDINGS.filter(
        (binding) =>
            binding.context === context &&
            binding.footerOrder !== undefined &&
            (binding.when === undefined || binding.when === state),
    ).sort((a, b) => (a.footerOrder ?? 99) - (b.footerOrder ?? 99));
}

/**
 * Format footer hints for `context` to fit cleanly within `maxWidth`, dropping lower-priority hints instead of
 * mid-word truncation.
 */
export function footerHints(
    context: Exclude<KeyContext, "global">,
    options: {
        busy?: boolean;
        maxWidth?: number;
        styleKey?: (key: string) => string;
        styleLabel?: (label: string) => string;
        sep?: string;
    } = {},
): string {
    const {
        busy = false,
        maxWidth = Infinity,
        styleKey = (key) => key,
        styleLabel = (label) => label,
        sep = " · ",
    } = options;
    const list = footerBindingList(context, busy);
    const sepWidth = visibleWidth(sep);
    let out = "";
    let used = 0;

    for (const binding of list) {
        const piece = `${styleKey(binding.key)} ${styleLabel(binding.short)}`;
        const pieceWidth = visibleWidth(piece);

        if (used === 0) {
            if (pieceWidth <= maxWidth) {
                out = piece;
                used = pieceWidth;
            } else {
                break;
            }
        } else if (used + sepWidth + pieceWidth <= maxWidth) {
            out += sep + piece;
            used += sepWidth + pieceWidth;
        }
    }

    return out;
}

/** The bindings to show in the help overlay, optionally filtered by context. */
export function helpBindings(context?: KeyContext): readonly KeyBinding[] {
    return context === undefined
        ? KEY_BINDINGS
        : KEY_BINDINGS.filter((binding) => binding.context === context);
}
