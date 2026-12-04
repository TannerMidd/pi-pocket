/**
 * Single key-binding table for pocket-tui: types (`KeyContext`, `ScreenActionId`, `KeyOverrides`, `KeyBinding`)
 * and the `KEY_BINDINGS` table driving footer hints, the help overlay, and key dispatch (findings 27 & 36).
 */
export type KeyContext = "global" | "picker" | "session" | "transcript" | "waiting" | "waiting-ask";

/** Dispatchable screen-level action identifiers driven directly by `KEY_BINDINGS` (finding 36). */
export type ScreenActionId =
    | "help"
    | "sessions"
    | "newSession"
    | "selectPrev"
    | "selectNext"
    | "toggleExpand"
    | "openDetail"
    | "openFind"
    | "openSubagents"
    | "openBackground"
    | "showPeople"
    | "openModelPicker"
    | "openQueue"
    | "cycleSendMode"
    | "openAttach"
    | "stopShell"
    | "retryFailed";

export type KeyOverrides = Partial<Record<ScreenActionId, readonly string[]>>;

export interface KeyBinding {
    /** Where the key applies. */
    context: KeyContext;
    /** Optional action ID: when present, this row drives key dispatch in `key-router.ts` as well as help/footer. */
    action?: ScreenActionId;
    /** Exact key patterns matched by `matchesKey` for dispatch. */
    match?: readonly string[];
    /** Additional key patterns matched only when the composer is empty. */
    matchWhenEmpty?: readonly string[];
    /** Only dispatch when Pi is busy. */
    requireBusy?: boolean;
    /** Whether key repeat events should re-trigger this action (default false). */
    allowRepeat?: boolean;
    /** Human-readable key label shown in help and the footer. */
    key: string;
    /** Short label for the footer (1-2 words). */
    short: string;
    /** Full description for the help overlay. */
    description: string;
    /** Priority in the compact footer (lower number = more important; omitted = not in footer). */
    footerOrder?: number;
    /** Always reserve room for this affordance in narrow footers (e.g. `? help` / `m menu` at 40 cols). */
    pinFooter?: boolean;
    /** Optional condition for when this binding is featured in the footer. */
    when?: "idle" | "busy";
}

export const KEY_BINDINGS: readonly KeyBinding[] = [
    // Picker (phone-friendly printable keys + desktop Ctrl chords)
    {
        context: "picker",
        key: "Enter",
        short: "open",
        description: "Open the selected session",
        footerOrder: 1,
    },
    {
        context: "picker",
        key: "/",
        short: "filter",
        description: "Enter filter mode (type to fuzzy-filter; Esc clears)",
        footerOrder: 2,
    },
    {
        context: "picker",
        key: "m",
        short: "menu",
        description: "Open picker action menu (also . — no Ctrl/Alt needed)",
        footerOrder: 3,
        pinFooter: true,
    },
    {
        context: "picker",
        key: "?",
        short: "help",
        description: "Show keyboard shortcuts (or F1)",
        footerOrder: 4,
        pinFooter: true,
    },
    {
        context: "picker",
        key: "n / Ctrl+N",
        short: "new",
        description: "Start a new session in a chosen folder",
        footerOrder: 5,
    },
    {
        context: "picker",
        key: "g / Tab",
        short: "group",
        description: "Toggle Recent vs Folders grouping",
        footerOrder: 6,
    },
    {
        context: "picker",
        key: "r / Ctrl+R",
        short: "rename",
        description: "Rename the selected session (or F2)",
    },
    {
        context: "picker",
        key: "x / Ctrl+X",
        short: "archive",
        description: "Archive or unarchive the selected session (with confirmation)",
    },
    {
        context: "picker",
        key: "a / Ctrl+A",
        short: "archived",
        description: "Show or hide archived sessions",
    },
    {
        context: "picker",
        key: "↑↓ / jk",
        short: "move",
        description: "Move selection in the session list",
    },
    {
        context: "picker",
        key: "Esc / q",
        short: "back",
        description: "Exit filter, or return to the open session",
    },

    // Session (composer focused)
    {
        context: "session",
        key: "Esc",
        short: "stop",
        description: "Stop Pi while it works (dismisses popup first)",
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
        key: "/menu",
        short: "menu",
        description: "Open phone-friendly action menu (no Ctrl/Alt needed)",
        footerOrder: 3,
        pinFooter: true,
    },
    {
        context: "session",
        action: "openModelPicker",
        match: ["ctrl+l"],
        key: "Ctrl+L",
        short: "model",
        description: "Open the model and thinking-level picker (or /model)",
        footerOrder: 4,
    },
    {
        context: "session",
        action: "sessions",
        match: ["ctrl+o"],
        key: "Ctrl+O",
        short: "sessions",
        description: "Open the session picker (or /resume)",
        footerOrder: 5,
    },
    {
        context: "session",
        key: "?",
        short: "help",
        description: "Show keyboard shortcuts when composer is empty (or F1 / /help)",
        footerOrder: 6,
        pinFooter: true,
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
        action: "openQueue",
        match: ["ctrl+q"],
        key: "Ctrl+Q / /queue",
        short: "queue",
        description: "Edit, withdraw, or change mode of queued/held messages",
    },
    {
        context: "session",
        action: "cycleSendMode",
        match: ["ctrl+t"],
        requireBusy: true,
        key: "Ctrl+T / /mode",
        short: "mode",
        description: "While Pi works, cycle send mode: steer / queue / interrupt",
    },
    {
        context: "session",
        action: "openAttach",
        match: ["alt+a"],
        matchWhenEmpty: ["ctrl+u"],
        key: "Alt+A / Ctrl+U / /attach",
        short: "attach",
        description: "Attach a local file by path (Ctrl+K cancels upload or removes last chip)",
    },
    {
        context: "session",
        action: "stopShell",
        match: ["alt+x"],
        key: "Alt+X / /stop-shell",
        short: "stop shell",
        description: "Stop a running ! or !! shell command (separate from stopping Pi)",
    },
    {
        context: "session",
        action: "retryFailed",
        match: ["alt+r"],
        key: "Alt+R / /retry",
        short: "retry",
        description:
            "Retry a failed send, shell, or extension command unchanged (/retry drop clears)",
    },
    {
        context: "session",
        action: "openFind",
        match: ["alt+f"],
        key: "Alt+F / /find",
        short: "find",
        description: "Search loaded transcript entries and jump to a match",
    },
    {
        context: "session",
        action: "openSubagents",
        match: ["alt+s"],
        key: "Alt+S / /subagents",
        short: "subagents",
        description: "Open subagents list (and open a child session to answer its approvals)",
    },
    {
        context: "session",
        action: "openBackground",
        match: ["alt+g"],
        key: "Alt+G / /bg",
        short: "bg",
        description: "Open background tasks list",
    },
    {
        context: "session",
        action: "showPeople",
        match: ["alt+p"],
        key: "Alt+P / /people",
        short: "people",
        description: "Show who is present and typing in this session",
    },
    {
        context: "session",
        key: "/ · @ · ! / !!",
        short: "cmds",
        description: "Slash commands, @ file mentions, ! shell (shared), !! shell (not sent to Pi)",
    },
    {
        context: "session",
        key: "↑",
        short: "history",
        description: "Recall earlier messages when the composer is empty",
    },
    {
        context: "session",
        action: "selectPrev",
        match: ["ctrl+up", "alt+up"],
        allowRepeat: true,
        key: "Ctrl+↑ / Alt+↑",
        short: "prev",
        description: "Select the previous transcript entry without leaving the composer",
    },
    {
        context: "session",
        action: "selectNext",
        match: ["ctrl+down", "alt+down"],
        allowRepeat: true,
        key: "Ctrl+↓ / Alt+↓",
        short: "next",
        description: "Select the next transcript entry without leaving the composer",
    },
    {
        context: "session",
        action: "toggleExpand",
        match: ["alt+e"],
        matchWhenEmpty: ["ctrl+e"],
        key: "Alt+E / Ctrl+E",
        short: "expand",
        description: "Open or fold the selected (or latest) tool call or thought inline",
    },
    {
        context: "session",
        action: "openDetail",
        match: ["alt+v"],
        key: "Alt+V / /view",
        short: "detail",
        description: "Open the scrollable full-entry detail pager for selected/latest entry",
    },
    {
        context: "session",
        key: "PgUp/PgDn",
        short: "scroll",
        description: "Scroll the transcript (Tab then u/d/g/G works without PgUp/Ctrl)",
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

    // Transcript focused (all actions printable without Ctrl/Alt)
    {
        context: "transcript",
        key: "jk",
        short: "select",
        description: "Select previous/next entry (↑↓ also works; u/d page; g/G top/end)",
        footerOrder: 1,
    },
    {
        context: "transcript",
        key: "v",
        short: "detail",
        description: "Open scrollable full-entry detail pager (fetches untruncated data)",
        footerOrder: 2,
    },
    {
        context: "transcript",
        key: "c",
        short: "copy",
        description: "Fetch full entry and copy to clipboard",
        footerOrder: 3,
    },
    {
        context: "transcript",
        key: "Enter",
        short: "toggle",
        description: "Expand/fold tool call or thought inline (or open detail)",
        footerOrder: 4,
    },
    {
        context: "transcript",
        key: "m",
        short: "menu",
        description: "Open session action menu (also .)",
        footerOrder: 5,
        pinFooter: true,
    },
    {
        context: "transcript",
        key: "?",
        short: "help",
        description: "Show keyboard shortcuts",
        footerOrder: 6,
        pinFooter: true,
    },
    {
        context: "transcript",
        key: "Tab/Esc/i",
        short: "composer",
        description: "Return focus to the message composer",
    },

    // Waiting card: tool approval
    {
        context: "waiting",
        key: "y/n",
        short: "allow/deny",
        description: "Allow or decline a pending tool approval (←/→ or [/] switch cards)",
        footerOrder: 1,
    },
    {
        context: "waiting",
        key: "Tab/Esc",
        short: "back",
        description: "Move focus to transcript or return to composer",
        footerOrder: 2,
    },
    {
        context: "waiting",
        key: "?",
        short: "help",
        description: "Show keyboard shortcuts (or F1)",
        footerOrder: 3,
        pinFooter: true,
    },

    // Waiting card: ask question form (Part B: never shows y/n allow/deny!)
    {
        context: "waiting-ask",
        key: "↑↓/Space",
        short: "pick",
        description: "Choose options in Pi's question form (←/→ or [/] switch cards)",
        footerOrder: 1,
    },
    {
        context: "waiting-ask",
        key: "Enter",
        short: "send",
        description: "Submit answer or move to next question",
        footerOrder: 2,
    },
    {
        context: "waiting-ask",
        key: "d / Ctrl+D",
        short: "decline",
        description: "Decline Pi's question card (d on choices, Ctrl+D or /decline anytime)",
        footerOrder: 3,
    },
    {
        context: "waiting-ask",
        key: "Esc",
        short: "back",
        description: "Return focus to the message box",
        footerOrder: 4,
        pinFooter: true,
    },

    // Global
    {
        context: "global",
        action: "help",
        match: ["f1"],
        key: "F1",
        short: "help",
        description: "Open or close keyboard shortcuts help",
    },
    {
        context: "global",
        action: "sessions",
        match: ["ctrl+o"],
        key: "Ctrl+O",
        short: "sessions",
        description: "Open the session picker from anywhere",
    },
    {
        context: "global",
        action: "newSession",
        match: ["ctrl+n"],
        key: "Ctrl+N",
        short: "new session",
        description: "Start a new session from anywhere",
    },
];
