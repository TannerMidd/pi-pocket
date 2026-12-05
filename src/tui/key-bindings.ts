/**
 * Single action & key-binding table for pocket-tui: drives footer hints, help overlay, key dispatch, and
 * phone-friendly action menu labels/shortcuts.
 */
export type KeyContext =
    "global" | "start" | "picker" | "session" | "transcript" | "waiting" | "waiting-ask";

/** Dispatchable screen-level action identifiers driven directly by `KEY_BINDINGS`. */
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
    | "retryFailed"
    | "prevTurn"
    | "nextTurn";

export type KeyOverrides = Partial<Record<ScreenActionId, readonly string[]>>;

export interface KeyBinding {
    context: KeyContext;
    action?: ScreenActionId;
    match?: readonly string[];
    matchWhenEmpty?: readonly string[];
    requireBusy?: boolean;
    allowRepeat?: boolean;
    key: string;
    short: string;
    description: string;
    footerOrder?: number;
    pinFooter?: boolean;
    when?: "idle" | "busy";
    /** Optional phone-friendly action menu key & label bound to this action (single source of truth). */
    menu?: { key: string; label: string };
}

type Extra = Omit<KeyBinding, "context" | "key" | "short" | "description">;

const b = (
    context: KeyContext,
    key: string,
    short: string,
    description: string,
    extra?: Extra,
): KeyBinding => ({ context, key, short, description, ...extra });

export const KEY_BINDINGS: readonly KeyBinding[] = [
    // Start screen
    b("start", "1–9", "open", "Open numbered session 1 to 9 immediately", { footerOrder: 1 }),
    b("start", "Enter", "open", "Open the highlighted session"),
    b("start", "↑↓ / jk", "move", "Move selection in the start list"),
    b("start", "s / Tab / g", "all sessions", "Open the full session list", { footerOrder: 2 }),
    b("start", "/", "filter", "Open the full session list and start filtering"),
    b("start", "n / Ctrl+N", "new", "Start a new session in a chosen folder", { footerOrder: 3 }),
    b("start", "m / .", "menu", "Open action menu (no Ctrl/Alt needed)"),
    b("start", "? / F1", "help", "Show keyboard shortcuts", { footerOrder: 4, pinFooter: true }),
    b("start", "q / Ctrl+C / Ctrl+D", "quit", "Quit pocket-tui"),

    // Picker (full session list)
    b("picker", "Enter", "open", "Open the selected session", { footerOrder: 1 }),
    b("picker", "/", "filter", "Enter filter mode (type to fuzzy-filter; Esc clears)", {
        footerOrder: 2,
    }),
    b("picker", "m", "menu", "Open picker action menu (also . — no Ctrl/Alt needed)", {
        footerOrder: 3,
        pinFooter: true,
    }),
    b("picker", "?", "help", "Show keyboard shortcuts (or F1)", {
        footerOrder: 4,
        pinFooter: true,
    }),
    b(
        "picker",
        "Esc",
        "back",
        "Clear filter, or go back (the previous session, else the start screen)",
        { footerOrder: 5 },
    ),
    b("picker", "n / Ctrl+N", "new", "Start a new session in a chosen folder", { footerOrder: 6 }),
    b("picker", "g / Tab", "group", "Toggle Recent vs Folders grouping", { footerOrder: 7 }),
    b("picker", "r / Ctrl+R", "rename", "Rename the selected session (or F2)"),
    b(
        "picker",
        "x / Ctrl+X",
        "archive",
        "Archive or unarchive the selected session (with confirmation)",
    ),
    b("picker", "a / Ctrl+A", "archived", "Show or hide archived sessions"),
    b("picker", "↑↓ / jk", "move", "Move selection in the session list"),
    b("picker", "q", "back", "Return to the previous session (or start screen)"),
    b("picker", "Ctrl+D", "quit", "Quit pocket-tui when filter is empty"),

    // Session (composer focused)
    b("session", "Esc", "stop", "Stop Pi while it works (dismisses popup first)", {
        footerOrder: 1,
        when: "busy",
    }),
    b("session", "Enter", "send", "Send the message", { footerOrder: 1, when: "idle" }),
    b("session", "Tab", "focus", "Switch focus between composer, waiting card, and transcript", {
        footerOrder: 2,
    }),
    b("session", "/menu", "menu", "Open phone-friendly action menu (no Ctrl/Alt needed)", {
        footerOrder: 3,
        pinFooter: true,
    }),
    b("session", "Ctrl+L", "model", "Open the model and thinking-level picker (or /model)", {
        action: "openModelPicker",
        match: ["ctrl+l"],
        footerOrder: 4,
        menu: { key: "l", label: "Model & thinking" },
    }),
    b("session", "Ctrl+O", "sessions", "Open the session picker (or /resume)", {
        action: "sessions",
        match: ["ctrl+o"],
        footerOrder: 5,
        menu: { key: "s", label: "Switch session" },
    }),
    b("session", "?", "help", "Show keyboard shortcuts when composer is empty (or F1 / /help)", {
        footerOrder: 6,
        pinFooter: true,
    }),
    b("session", "Ctrl+C", "quit", "Clear the message box, or quit when empty"),
    b(
        "session",
        "Shift/Alt+Enter · Ctrl+J",
        "newline",
        "Insert a new line (\\ + Enter also works in every terminal)",
    ),
    b(
        "session",
        "Ctrl+Q / /queue",
        "queue",
        "Edit, withdraw, or change mode of queued/held messages",
        {
            action: "openQueue",
            match: ["ctrl+q"],
            menu: { key: "u", label: "Queued & held messages" },
        },
    ),
    b(
        "session",
        "Ctrl+T / /mode",
        "mode",
        "While Pi works, cycle send mode: steer / queue / interrupt",
        {
            action: "cycleSendMode",
            match: ["ctrl+t"],
            requireBusy: true,
            menu: { key: "t", label: "Cycle send mode" },
        },
    ),
    b(
        "session",
        "Alt+A / Ctrl+U / /attach",
        "attach",
        "Attach a local file by path (Ctrl+K cancels upload or removes last chip)",
        {
            action: "openAttach",
            match: ["alt+a"],
            matchWhenEmpty: ["ctrl+u"],
            menu: { key: "a", label: "Attach local file" },
        },
    ),
    b(
        "session",
        "Alt+X / /stop-shell",
        "stop shell",
        "Stop a running ! or !! shell command (separate from stopping Pi)",
        { action: "stopShell", match: ["alt+x"], menu: { key: "x", label: "Stop shell" } },
    ),
    b(
        "session",
        "Alt+R / /retry",
        "retry",
        "Retry a failed send, shell, or extension command unchanged (/retry drop clears)",
        { action: "retryFailed", match: ["alt+r"], menu: { key: "r", label: "Retry failed send" } },
    ),
    b(
        "session",
        "Alt+F / /find",
        "find",
        "Search loaded transcript entries and jump to a match (or Ctrl+Shift+F)",
        {
            action: "openFind",
            match: ["alt+f", "ctrl+shift+f"],
            menu: { key: "/", label: "Find in transcript" },
        },
    ),
    b(
        "session",
        "Alt+S / /subagents",
        "subagents",
        "Open subagents list (and open a child session to answer its approvals)",
        { action: "openSubagents", match: ["alt+s"], menu: { key: "g", label: "Subagents" } },
    ),
    b("session", "Alt+G / /bg", "bg", "Open background tasks list", {
        action: "openBackground",
        match: ["alt+g"],
        menu: { key: "b", label: "Background tasks" },
    }),
    b("session", "Alt+P / /people", "people", "Show who is present and typing in this session", {
        action: "showPeople",
        match: ["alt+p"],
        menu: { key: "w", label: "Who is here" },
    }),
    b(
        "session",
        "/ · @ · ! / !!",
        "cmds",
        "Slash commands, @ file mentions, ! shell (shared), !! shell (not sent to Pi)",
    ),
    b("session", "↑", "history", "Recall earlier messages when the composer is empty"),
    b(
        "session",
        "Ctrl+↑ / Alt+↑",
        "prev",
        "Select the previous transcript entry without leaving the composer",
        { action: "selectPrev", match: ["ctrl+up", "alt+up"], allowRepeat: true },
    ),
    b(
        "session",
        "Ctrl+↓ / Alt+↓",
        "next",
        "Select the next transcript entry without leaving the composer",
        { action: "selectNext", match: ["ctrl+down", "alt+down"], allowRepeat: true },
    ),
    b(
        "session",
        "Alt+E / Ctrl+E",
        "expand",
        "Open or fold the selected (or latest) activity group, tool step, or thought",
        { action: "toggleExpand", match: ["alt+e"], matchWhenEmpty: ["ctrl+e"] },
    ),
    b(
        "session",
        "Alt+V / /view",
        "detail",
        "Open the scrollable full-entry detail pager for selected/latest entry",
        { action: "openDetail", match: ["alt+v"], menu: { key: "v", label: "View full detail" } },
    ),
    b(
        "session",
        "PgUp/PgDn",
        "scroll",
        "Scroll the transcript (Tab then u/d/g/G works without PgUp/Ctrl)",
    ),
    b(
        "session",
        "Alt+PgUp",
        "prev turn",
        "Jump to the previous person's message without leaving the composer",
        { action: "prevTurn", match: ["alt+pageUp"], allowRepeat: true },
    ),
    b(
        "session",
        "Alt+PgDn",
        "next turn",
        "Jump to the next person's message without leaving the composer",
        { action: "nextTurn", match: ["alt+pageDown"], allowRepeat: true },
    ),
    b("session", "Ctrl+Home/End", "top/end", "Jump to the start or end of the transcript"),
    b("session", "Ctrl+D", "quit", "Quit when the message box is empty"),

    // Transcript focused
    b(
        "transcript",
        "jk",
        "select",
        "Select previous/next entry (↑↓ also works; u/d page; g/G top/end)",
        {
            footerOrder: 1,
        },
    ),
    b(
        "transcript",
        "v",
        "detail",
        "Open scrollable full-entry detail pager (fetches untruncated data)",
        {
            footerOrder: 2,
        },
    ),
    b("transcript", "c", "copy", "Fetch full entry and copy to clipboard", { footerOrder: 3 }),
    b(
        "transcript",
        "Enter / →←",
        "open",
        "Open or close an activity group; Enter on a step opens detail (e/Space expands inline)",
        {
            footerOrder: 4,
        },
    ),
    b("transcript", "[/]", "turns", "Jump to previous or next person's message", {
        footerOrder: 5,
    }),
    b("transcript", "m", "menu", "Open session action menu (also .)", {
        footerOrder: 6,
        pinFooter: true,
    }),
    b("transcript", "?", "help", "Show keyboard shortcuts", { footerOrder: 7, pinFooter: true }),
    b("transcript", "Tab/Esc/i", "composer", "Return focus to the message composer"),

    // Waiting card: tool approval
    b(
        "waiting",
        "y/n",
        "allow/deny",
        "Allow or decline a pending tool approval (←/→ or [/] switch cards)",
        { footerOrder: 1 },
    ),
    b("waiting", "Tab/Esc", "back", "Move focus to transcript or return to composer", {
        footerOrder: 2,
    }),
    b("waiting", "?", "help", "Show keyboard shortcuts (or F1)", {
        footerOrder: 3,
        pinFooter: true,
    }),

    // Waiting card: ask question form
    b(
        "waiting-ask",
        "↑↓/Space",
        "pick",
        "Choose options in Pi's question form (←/→ or [/] switch cards)",
        { footerOrder: 1 },
    ),
    b("waiting-ask", "Enter", "send", "Submit answer or move to next question", { footerOrder: 2 }),
    b(
        "waiting-ask",
        "d / Ctrl+D",
        "decline",
        "Decline Pi's question card (d on choices, Ctrl+D or /decline anytime)",
        { footerOrder: 3 },
    ),
    b("waiting-ask", "Esc", "back", "Return focus to the message box", {
        footerOrder: 4,
        pinFooter: true,
    }),

    // Global
    b("global", "F1", "help", "Open or close keyboard shortcuts help", {
        action: "help",
        match: ["f1"],
        menu: { key: "?", label: "Keyboard shortcuts" },
    }),
    b("global", "Ctrl+O", "sessions", "Open the session picker from anywhere", {
        action: "sessions",
        match: ["ctrl+o"],
    }),
    b("global", "Ctrl+N", "new session", "Start a new session from anywhere", {
        action: "newSession",
        match: ["ctrl+n"],
        menu: { key: "n", label: "New session" },
    }),
];
