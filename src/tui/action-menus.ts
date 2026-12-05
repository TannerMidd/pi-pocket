/**
 * Phone-friendly printable action menu item builders driven from the single `KEY_BINDINGS` table.
 */
import type { SendMode } from "./composer-strips.ts";
import { defined } from "./format.ts";
import { effectiveActionHint } from "./keys.ts";
import { KEY_BINDINGS, type KeyOverrides, type ScreenActionId } from "./key-bindings.ts";
import type { ActionMenuItem } from "./list-view.ts";
import type { RunningShell, SessionSummary } from "./live-types.ts";
import type { PickerGroupMode } from "./picker-model.ts";
import type { Approval } from "./state.ts";
import type { Row } from "./row-helpers.ts";

function actionItem(
    action: ScreenActionId,
    onRun: () => void,
    options: { overrides?: KeyOverrides; id?: string; label?: string } = {},
): ActionMenuItem {
    const binding = KEY_BINDINGS.find(
        (entry) => entry.action === action && entry.menu !== undefined,
    );
    const hint = effectiveActionHint(action, options.overrides);

    return {
        id: options.id ?? action,
        label: options.label ?? binding?.menu?.label ?? action,
        ...defined({ key: binding?.menu?.key, hint }),
        onRun,
    };
}

export function buildStartActionMenuItems(options: {
    current: SessionSummary | undefined;
    totalActive: number;
    keyOverrides?: KeyOverrides | undefined;
    onNew: () => void;
    onOpen: (id: number) => void;
    onAllSessions: () => void;
    onStartFilter: () => void;
    onHelp: () => void;
    onQuit: () => void;
}): ActionMenuItem[] {
    const { current, keyOverrides: overrides } = options;

    return [
        actionItem("newSession", options.onNew, { overrides, id: "new" }),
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
              ]),
        {
            id: "all-sessions",
            key: "s",
            label: `All sessions (${options.totalActive})`,
            hint: "s / Tab",
            onRun: options.onAllSessions,
        },
        {
            id: "filter",
            key: "/",
            label: "Filter sessions",
            hint: "/",
            onRun: options.onStartFilter,
        },
        actionItem("help", options.onHelp, { overrides }),
        {
            id: "quit",
            key: "q",
            label: "Quit pocket-tui",
            hint: "Ctrl+C / Ctrl+D",
            onRun: options.onQuit,
        },
    ];
}

export function buildPickerActionMenuItems(options: {
    current: SessionSummary | undefined;
    groupMode: PickerGroupMode;
    showArchived: boolean;
    keyOverrides?: KeyOverrides | undefined;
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
    const { current, keyOverrides: overrides } = options;

    return [
        actionItem("newSession", options.onNew, { overrides, id: "new" }),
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
        actionItem("help", options.onHelp, { overrides }),
        { id: "quit", key: "q", label: "Quit pocket-tui", hint: "Ctrl+C", onRun: options.onQuit },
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
    keyOverrides?: KeyOverrides | undefined;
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
    const { selected, keyOverrides: overrides, declinableApproval: declinable } = options;
    // Bind the stop-shell menu action to the exact displayed shell task, never "latest at click time".
    const shell = options.shells.length > 0 ? options.shells[options.shells.length - 1] : undefined;
    const sessionId = options.sessionId;
    const items: ActionMenuItem[] = [
        actionItem("sessions", options.onSessions, { overrides }),
        actionItem("newSession", options.onNew, { overrides, id: "new" }),
        actionItem("openModelPicker", options.onModel, { overrides, id: "model" }),
        actionItem("openAttach", options.onAttach, { overrides, id: "attach" }),
    ];

    if ((options.pendingUploadCount ?? 0) > 0 && options.onCancelUpload !== undefined) {
        items.push({
            id: "cancel-upload",
            key: "k",
            label: "Cancel pending upload",
            hint: "Ctrl+K",
            onRun: options.onCancelUpload,
        });
    }

    if (declinable !== undefined && options.onDeclineApproval !== undefined) {
        items.push({
            id: `decline:${declinable.id}`,
            key: "d",
            label:
                declinable.form !== undefined
                    ? "Decline waiting question"
                    : `Decline ${declinable.tool}`,
            hint: "/decline",
            onRun: () => options.onDeclineApproval!(declinable),
        });
    }

    if (options.busy) {
        items.push(
            actionItem("cycleSendMode", options.onCycleSendMode, {
                overrides,
                id: "mode",
                label: `Cycle send mode (${options.sendMode === "followUp" ? "queue" : options.sendMode})`,
            }),
            {
                id: "stop-pi",
                key: "p",
                label: "Stop Pi",
                hint: "Esc",
                onRun: () => options.onStopRun(sessionId),
            },
        );
    }

    if (shell !== undefined) {
        items.push(
            actionItem("stopShell", () => options.onStopShell(shell), {
                overrides,
                id: `stop-shell:${shell.sessionId}:${shell.taskId}`,
                label: `Stop shell ($ ${shell.command})`,
            }),
        );
    }

    if (options.pendingRetryCount > 0) {
        items.push(
            actionItem("retryFailed", options.onRetryFailed, {
                overrides,
                id: "retry-failed",
                label: `Retry failed send (${options.pendingRetryCount})`,
            }),
        );
    }

    items.push(
        actionItem("openQueue", options.onQueue, { overrides, id: "queue" }),
        actionItem("openSubagents", options.onSubagents, { overrides, id: "subagents" }),
        actionItem("openBackground", options.onBackground, { overrides, id: "bg" }),
    );

    if (selected !== undefined) {
        items.push(
            actionItem("openDetail", () => options.onViewDetail(selected), {
                overrides,
                id: "view",
            }),
            {
                id: "copy",
                key: "c",
                label: "Copy selected entry",
                hint: "c",
                onRun: () => options.onCopyRow(selected),
            },
        );
    }

    items.push(
        actionItem("openFind", options.onFind, { overrides, id: "find" }),
        actionItem("showPeople", options.onPeople, { overrides, id: "people" }),
        actionItem("help", options.onHelp, { overrides }),
        { id: "quit", key: "q", label: "Quit pocket-tui", hint: "Ctrl+C", onRun: options.onQuit },
    );

    return items;
}
