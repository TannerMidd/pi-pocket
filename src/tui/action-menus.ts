/**
 * Phone-friendly printable action menu item builders for the Picker and Session screens (finding 27).
 */
import type { SendMode } from "./composer.ts";
import { effectiveActionHint, type KeyOverrides } from "./keys.ts";
import type { ActionMenuItem } from "./list-view.ts";
import type { RunningShell, SessionSummary } from "./live.ts";
import type { PickerGroupMode } from "./picker.ts";
import type { Approval, Row } from "./state.ts";

export function buildPickerActionMenuItems(options: {
    current: SessionSummary | undefined;
    groupMode: PickerGroupMode;
    showArchived: boolean;
    keyOverrides?: KeyOverrides;
    onNew: () => void;
    onOpen: (id: number) => void;
    onRename: (session: SessionSummary) => void;
    onArchive: (session: SessionSummary) => void;
    onStartFilter: () => void;
    onToggleGroupMode: () => void;
    onToggleArchived: () => void;
    onHelp: () => void;
    onQuit: () => void;
}): ActionMenuItem[] {
    const { current } = options;
    const hint = (action: Parameters<typeof effectiveActionHint>[0], fallback: string) =>
        effectiveActionHint(action, options.keyOverrides) ?? fallback;

    return [
        {
            id: "new",
            key: "n",
            label: "New session",
            hint: hint("newSession", "Ctrl+N"),
            onRun: options.onNew,
        },
        ...(current === undefined
            ? []
            : [
                  {
                      id: "open",
                      key: "o",
                      label: `Open #${current.id}`,
                      hint: "Enter",
                      onRun: () => options.onOpen(current.id),
                  },
                  {
                      id: "rename",
                      key: "r",
                      label: `Rename #${current.id}`,
                      hint: "Ctrl+R",
                      onRun: () => options.onRename(current),
                  },
                  {
                      id: "archive",
                      key: "x",
                      label: current.archived ? `Restore #${current.id}` : `Archive #${current.id}`,
                      hint: "Ctrl+X",
                      onRun: () => options.onArchive(current),
                  },
              ]),
        {
            id: "filter",
            key: "/",
            label: "Filter sessions",
            hint: "search",
            onRun: options.onStartFilter,
        },
        {
            id: "group",
            key: "g",
            label: options.groupMode === "recent" ? "Group by folder" : "Group by recent",
            hint: "Tab",
            onRun: options.onToggleGroupMode,
        },
        {
            id: "archived",
            key: "a",
            label: options.showArchived ? "Hide archived sessions" : "Show archived sessions",
            hint: "Ctrl+A",
            onRun: options.onToggleArchived,
        },
        {
            id: "help",
            key: "?",
            label: "Keyboard shortcuts",
            hint: hint("help", "F1"),
            onRun: options.onHelp,
        },
        {
            id: "quit",
            key: "q",
            label: "Quit pocket-tui",
            hint: "Ctrl+C",
            onRun: options.onQuit,
        },
    ];
}

export function buildSessionActionMenuItems(options: {
    busy: boolean;
    sessionId: number | undefined;
    sendMode: SendMode;
    shells: readonly RunningShell[];
    pendingUploadCount?: number;
    declinableApproval?: Approval | undefined;
    pendingRetryCount: number;
    selected: Row | undefined;
    keyOverrides?: KeyOverrides;
    onSessions: () => void;
    onNew: () => void;
    onModel: () => void;
    onAttach: () => void;
    onCancelUpload?: () => void;
    onDeclineApproval?: (approval: Approval) => void;
    onCycleSendMode: () => void;
    onStopRun: (sessionId: number | undefined) => void;
    onStopShell: (shell: RunningShell) => void;
    onRetryFailed: () => void;
    onQueue: () => void;
    onSubagents: () => void;
    onBackground: () => void;
    onViewDetail: (row: Row) => void;
    onCopyRow: (row: Row) => void;
    onFind: () => void;
    onPeople: () => void;
    onHelp: () => void;
    onQuit: () => void;
}): ActionMenuItem[] {
    const { selected } = options;
    const hint = (action: Parameters<typeof effectiveActionHint>[0], fallback: string) =>
        effectiveActionHint(action, options.keyOverrides) ?? fallback;
    // Finding 50: bind the stop-shell menu action to the exact displayed shell task, never "latest at click time".
    const displayedShell =
        options.shells.length > 0 ? options.shells[options.shells.length - 1] : undefined;
    const displayedSessionId = options.sessionId;
    const declinable = options.declinableApproval;

    return [
        {
            id: "sessions",
            key: "s",
            label: "Switch session",
            hint: hint("sessions", "Ctrl+O"),
            onRun: options.onSessions,
        },
        {
            id: "new",
            key: "n",
            label: "New session",
            hint: hint("newSession", "Ctrl+N"),
            onRun: options.onNew,
        },
        {
            id: "model",
            key: "l",
            label: "Model & thinking",
            hint: hint("openModelPicker", "Ctrl+L"),
            onRun: options.onModel,
        },
        {
            id: "attach",
            key: "a",
            label: "Attach local file",
            hint: hint("openAttach", "Alt+A"),
            onRun: options.onAttach,
        },
        ...((options.pendingUploadCount ?? 0) > 0 && options.onCancelUpload !== undefined
            ? [
                  {
                      id: "cancel-upload",
                      key: "k",
                      label: "Cancel pending upload",
                      hint: "Ctrl+K",
                      onRun: options.onCancelUpload,
                  },
              ]
            : []),
        ...(declinable !== undefined && options.onDeclineApproval !== undefined
            ? [
                  {
                      id: `decline:${declinable.id}`,
                      key: "d",
                      label:
                          declinable.form !== undefined
                              ? "Decline waiting question"
                              : `Decline ${declinable.tool}`,
                      hint: "/decline",
                      onRun: () => options.onDeclineApproval!(declinable),
                  },
              ]
            : []),
        ...(options.busy
            ? [
                  {
                      id: "mode",
                      key: "t",
                      label: `Cycle send mode (${options.sendMode === "followUp" ? "queue" : options.sendMode})`,
                      hint: hint("cycleSendMode", "Ctrl+T"),
                      onRun: options.onCycleSendMode,
                  },
                  {
                      id: "stop-pi",
                      key: "p",
                      label: "Stop Pi",
                      hint: "Esc",
                      onRun: () => options.onStopRun(displayedSessionId),
                  },
              ]
            : []),
        ...(displayedShell !== undefined
            ? [
                  {
                      id: `stop-shell:${displayedShell.sessionId}:${displayedShell.taskId}`,
                      key: "x",
                      label: `Stop shell ($ ${displayedShell.command})`,
                      hint: hint("stopShell", "Alt+X"),
                      onRun: () => options.onStopShell(displayedShell),
                  },
              ]
            : []),
        ...(options.pendingRetryCount > 0
            ? [
                  {
                      id: "retry-failed",
                      key: "r",
                      label: `Retry failed send (${options.pendingRetryCount})`,
                      hint: hint("retryFailed", "Alt+R"),
                      onRun: options.onRetryFailed,
                  },
              ]
            : []),
        {
            id: "queue",
            key: "u",
            label: "Queued & held messages",
            hint: hint("openQueue", "Ctrl+Q"),
            onRun: options.onQueue,
        },
        {
            id: "subagents",
            key: "g",
            label: "Subagents",
            hint: hint("openSubagents", "Alt+S"),
            onRun: options.onSubagents,
        },
        {
            id: "bg",
            key: "b",
            label: "Background tasks",
            hint: hint("openBackground", "Alt+G"),
            onRun: options.onBackground,
        },
        ...(selected !== undefined
            ? [
                  {
                      id: "view",
                      key: "v",
                      label: "View full detail",
                      hint: hint("openDetail", "Alt+V"),
                      onRun: () => options.onViewDetail(selected),
                  },
                  {
                      id: "copy",
                      key: "c",
                      label: "Copy selected entry",
                      hint: "c",
                      onRun: () => options.onCopyRow(selected),
                  },
              ]
            : []),
        {
            id: "find",
            key: "/",
            label: "Find in transcript",
            hint: hint("openFind", "Alt+F"),
            onRun: options.onFind,
        },
        {
            id: "people",
            key: "w",
            label: "Who is here",
            hint: hint("showPeople", "Alt+P"),
            onRun: options.onPeople,
        },
        {
            id: "help",
            key: "?",
            label: "Keyboard shortcuts",
            hint: hint("help", "F1"),
            onRun: options.onHelp,
        },
        {
            id: "quit",
            key: "q",
            label: "Quit pocket-tui",
            hint: "Ctrl+C",
            onRun: options.onQuit,
        },
    ];
}
