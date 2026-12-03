/**
 * Single key-binding table for pocket-tui. Both the footer hints and the help overlay read from this table so keys are
 * defined in one place and stay in sync.
 */

export type KeyContext = "global" | "picker" | "session" | "waiting";

export interface KeyBinding {
    /** Where the key applies. */
    context: KeyContext;
    /** Human-readable key label shown in help and the footer. */
    key: string;
    /** Short label for the footer (2-3 words). */
    short: string;
    /** Full description for the help overlay. */
    description: string;
    /** Show in the compact footer for this context. */
    footer?: boolean;
    /** Optional condition for when this binding is featured in the footer. */
    when?: "idle" | "busy";
}

export const KEY_BINDINGS: readonly KeyBinding[] = [
    // Picker
    {
        context: "picker",
        key: "Type",
        short: "to filter",
        description: "Filter sessions by number, title, or folder",
        footer: true,
    },
    {
        context: "picker",
        key: "↑↓",
        short: "move",
        description: "Move selection in the session list",
        footer: true,
    },
    {
        context: "picker",
        key: "Enter",
        short: "open",
        description: "Open the selected session",
        footer: true,
    },
    {
        context: "picker",
        key: "Esc",
        short: "back",
        description: "Clear filter, or return to the open session",
        footer: true,
    },
    {
        context: "picker",
        key: "Ctrl+C",
        short: "quit",
        description: "Quit pocket-tui",
        footer: true,
    },

    // Session
    {
        context: "session",
        key: "Esc",
        short: "stop",
        description: "Stop Pi while it works",
        footer: true,
        when: "busy",
    },
    {
        context: "session",
        key: "Enter",
        short: "send",
        description: "Send the message",
        footer: true,
        when: "idle",
    },
    {
        context: "session",
        key: "Shift+Enter / Ctrl+J",
        short: "newline",
        description: "Insert a new line in the message box",
    },
    {
        context: "session",
        key: "PgUp/PgDn",
        short: "scroll",
        description: "Scroll the transcript",
        footer: true,
    },
    {
        context: "session",
        key: "Ctrl+Home / Ctrl+End",
        short: "top/bottom",
        description: "Jump to the start or end of the transcript",
    },
    {
        context: "session",
        key: "Tab",
        short: "waiting card",
        description: "Switch focus to a call waiting for you, and back",
    },
    {
        context: "session",
        key: "Ctrl+O",
        short: "sessions",
        description: "Open the session picker",
        footer: true,
    },
    {
        context: "session",
        key: "Ctrl+C",
        short: "quit",
        description: "Clear the message box, or quit when empty",
        footer: true,
    },
    {
        context: "session",
        key: "Ctrl+D",
        short: "quit",
        description: "Quit when the message box is empty",
    },

    // Waiting card (approvals / ask)
    {
        context: "waiting",
        key: "y / n",
        short: "allow/decline",
        description: "Allow or decline a pending approval",
    },
    {
        context: "waiting",
        key: "↑↓ / Space / Enter",
        short: "answer",
        description: "Choose and submit answers to Pi's questions",
    },
    {
        context: "waiting",
        key: "Ctrl+D",
        short: "decline",
        description: "Decline Pi's question card",
    },
    {
        context: "waiting",
        key: "Esc",
        short: "composer",
        description: "Return focus to the message box",
    },
];

/** The footer hints for `context`, formatted as `"Key action · ..."`. */
export function footerHints(context: "picker" | "session", busy = false): string {
    const state = busy ? "busy" : "idle";

    return KEY_BINDINGS.filter(
        (binding) =>
            binding.context === context &&
            binding.footer === true &&
            (binding.when === undefined || binding.when === state),
    )
        .map((binding) => `${binding.key} ${binding.short}`)
        .join(" · ");
}

/** The bindings to show in the help overlay, grouped by context. */
export function helpBindings(context?: KeyContext): readonly KeyBinding[] {
    return context === undefined
        ? KEY_BINDINGS
        : KEY_BINDINGS.filter((binding) => binding.context === context);
}
