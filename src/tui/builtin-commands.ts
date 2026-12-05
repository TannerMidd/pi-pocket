/**
 * Built-in slash command execution and pure formatting helpers extracted from `actions.ts`.
 */
import type { ScreenActionsHost } from "./actions.ts";
import type { SlashCommandDef } from "./commands.ts";
import type { SendMode } from "./composer.ts";
import { formatCost, formatTokens, shortModelName, tilde } from "./format.ts";
import type { ModelSummary } from "./live.ts";
import { copyToClipboard } from "./rex-bridge.ts";
import type { ScopeResult } from "./scope.ts";
import { fullEntryIdsToFetch } from "./session-controller.ts";
import { type Approval, type Row, rowCopyText, type SessionView } from "./state.ts";

/** Match a `/model <query>` argument against the available models (exact match preferred over multi-word substring). */
export function matchModelQuery(models: readonly ModelSummary[], query: string): ModelSummary[] {
    const needle = query.trim().toLowerCase();

    if (needle === "") {
        return [];
    }

    const exact = models.filter((model) =>
        [`${model.provider}/${model.id}`, model.id, model.name].some(
            (each) => each.toLowerCase() === needle,
        ),
    );

    if (exact.length > 0) {
        return exact;
    }

    const words = needle.split(/\s+/);

    return models.filter((model) =>
        words.every((word) =>
            `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(word),
        ),
    );
}

/** Build the `/session` summary flash string from a session view. */
export function formatSessionSummaryFlash(view: SessionView | undefined, home?: string): string {
    const model = shortModelName(view?.agent?.modelName ?? view?.agent?.model?.modelId ?? "?");
    const win = view?.agent?.contextWindow;
    const ctx =
        win !== undefined && win > 0 && view?.stats?.contextTokens !== undefined
            ? `ctx ${Math.round((view.stats.contextTokens / win) * 100)}% of ${formatTokens(win)}`
            : "";
    const cost = formatCost(view?.stats?.cost ?? 0);
    const cwd = tilde(view?.agent?.cwd ?? view?.cwd ?? "", home);

    return [model, ctx, cost, cwd].filter(Boolean).join(" · ");
}

/** Format the flash message for a failed send, shell, or extension operation. */
export function formatFailedOpFlash(
    op: { kind: "submit" | "shell" | "extension"; commandName?: string },
    placed: "editor" | "queued",
    uncertain: boolean,
    errMsg: string,
): string {
    const retryHint =
        placed === "queued"
            ? "use /retry or Alt+R to retry unchanged"
            : "send again to retry safely";

    if (op.kind === "extension") {
        return uncertain
            ? `/${op.commandName ?? ""}: outcome unknown (${retryHint})`
            : `/${op.commandName ?? ""}: ${errMsg}`;
    }

    if (uncertain) {
        return `Outcome unknown (${retryHint}): ${errMsg}`;
    }

    return op.kind === "shell"
        ? `Shell failed (${placed === "queued" ? "/retry to retry · " : ""}${errMsg})`
        : `Not sent: ${errMsg}`;
}

/** Format the confirmation toast after answering an approval or ask card. */
export function formatApprovalFlash(approval: Approval, allow: boolean): string {
    return allow ? (approval.form !== undefined ? "Answered." : "Allowed.") : "Declined.";
}

export type BuiltinCommandHost = ScreenActionsHost & {
    showPeopleFlash(): void;
    stopRun(): Promise<void>;
    stopShell(): Promise<void>;
    declineActiveWaiting(): Promise<void>;
    retryFailed(drop?: boolean): Promise<void>;
    copyRow(row: Row): Promise<void>;
};

type BuiltinHandler = (
    host: BuiltinCommandHost,
    session: number,
    arg: string,
) => Promise<void> | void;

const SEND_MODE_ARGS: Record<string, SendMode> = {
    steer: "steer",
    queue: "followUp",
    followup: "followUp",
    interrupt: "interrupt",
};

async function flashCommandResult(
    host: BuiltinCommandHost,
    name: string,
    pending: Promise<ScopeResult<unknown> | undefined>,
    okMessage: string,
): Promise<void> {
    const res = await pending;

    if (res !== undefined) {
        host.flash(res.ok ? okMessage : `/${name}: ${(res.error as Error).message}`);
    }
}

const BUILTIN_HANDLERS: Record<string, BuiltinHandler> = {
    model: async (host, session, arg) => {
        if (arg === "") {
            host.launchers.openModelPicker();

            return;
        }

        const found = matchModelQuery(host.live.state.models, arg);

        if (found.length === 1) {
            await host.launchers.applyModel(session, found[0]!, undefined);
        } else {
            host.launchers.openModelPicker(found.length === 0 ? "" : arg);
        }
    },
    thinking: async (host, session, arg) => {
        if (arg === "") {
            host.launchers.openModelPicker();

            return;
        }

        const levels = host.live.state.view?.agent?.levels ?? ["off"];
        const level = arg.toLowerCase();

        if (!levels.includes(level)) {
            host.flash(
                levels.length > 1
                    ? `Thinking can be: ${levels.join(", ")}`
                    : "Current model does not support thinking levels.",
            );

            return;
        }

        await flashCommandResult(
            host,
            "thinking",
            host.live.scope.call((signal) =>
                host.live.client.configure(session, { thinkingLevel: level }, signal),
            ),
            `Thinking: ${level}`,
        );
    },
    compact: (host, session, arg) =>
        flashCommandResult(
            host,
            "compact",
            host.live.scope.call((signal) =>
                host.live.client.compact(session, arg || undefined, signal),
            ),
            "Compacting context…",
        ),
    reset: (host, session, arg) =>
        flashCommandResult(
            host,
            "reset",
            host.live.scope.call((signal) =>
                host.live.client.reset(session, arg || undefined, signal),
            ),
            "Started a new context.",
        ),
    new: async (host, _session, arg) => {
        if (arg === "") {
            host.launchers.openNewSession();
        } else {
            await host.launchers.createSession(arg, false);
        }
    },
    name: async (host, session, arg) => {
        if (arg !== "") {
            await host.launchers.renameSession(session, arg);

            return;
        }

        const summary = host.live.state.sessions.find((s) => s.id === session);

        if (summary !== undefined) {
            host.launchers.openRenameSession(summary);
        }
    },
    cwd: async (host, session, arg) => {
        if (arg === "") {
            const view = host.live.state.view;

            host.flash(
                `Folder: ${tilde(view?.agent?.cwd ?? view?.cwd ?? "", host.live.state.server?.home)}`,
            );
        } else {
            await flashCommandResult(
                host,
                "cwd",
                host.live.scope.call((signal) =>
                    host.live.client.configure(session, { cwd: arg }, signal),
                ),
                `Changed folder to ${arg}`,
            );
        }
    },
    plan: (host, session) => {
        const next = !(host.live.state.view?.plan.on ?? false);

        return flashCommandResult(
            host,
            "plan",
            host.live.scope.call((signal) => host.live.client.setPlan(session, next, signal)),
            next ? "Plan mode is on." : "Plan mode is off.",
        );
    },
    instructions: async (host, session, arg) => {
        if (arg === "") {
            const inst = host.live.state.view?.agent?.instructions;

            host.flash(
                inst ? `Instructions: ${inst.slice(0, 80)}` : "No session instructions set.",
            );
        } else {
            await flashCommandResult(
                host,
                "instructions",
                host.live.scope.call((signal) =>
                    host.live.client.setInstructions(session, arg, signal),
                ),
                "Updated session instructions.",
            );
        }
    },
    until: async (host, session, arg) => {
        if (arg === "") {
            host.flash("Usage: /until <command>");
        } else {
            await flashCommandResult(
                host,
                "until",
                host.live.scope.call((signal) => host.live.client.setGoal(session, arg, signal)),
                `Goal set: ${arg}`,
            );
        }
    },
    attach: (host, _s, arg) => host.launchers.openAttachPrompt(arg === "" ? undefined : arg),
    "cancel-upload": (host, session) => {
        const n = host.composer.cancelPendingUploads(host.draftKey(session));

        host.flash(
            n > 0
                ? `Cancelled ${n} pending upload${n === 1 ? "" : "s"}.`
                : "No pending attachment upload to cancel.",
        );
    },
    decline: (host) => host.declineActiveWaiting(),
    queue: (host) => host.launchers.openQueueOverlay(),
    mode: (host, _s, arg) => {
        const lower = arg.toLowerCase();
        const mapped = lower === "" ? host.composer.cycleSendMode() : SEND_MODE_ARGS[lower];

        if (mapped === undefined) {
            host.flash("Usage: /mode [steer|queue|interrupt]");

            return;
        }

        const nextMode = lower === "" ? mapped : host.composer.setSendMode(mapped);

        host.flash(`Send mode: ${nextMode === "followUp" ? "queue" : nextMode}`);
    },
    stop: (host) => host.stopRun(),
    "stop-shell": (host) => host.stopShell(),
    retry: (host, _s, arg) => {
        const lower = arg.trim().toLowerCase();

        // Finding 75: accept only the documented `/retry [drop|clear]` grammar; never replay on typos.
        if (lower === "" || lower === "drop" || lower === "clear") {
            return host.retryFailed(lower !== "");
        }

        host.flash("Usage: /retry [drop]");
    },
    "restore-draft": (host, session) => {
        const restored = host.composer.restoreStashedDraft(
            host.composer.slotFor(host.draftKey(session)),
        );

        host.flash(
            restored === undefined ? "No saved draft to restore." : `Restored ${restored.label}.`,
        );
    },
    view: (host) => {
        const rows = host.getTranscriptRows();
        const target = host.getSelectedRow() ?? rows[rows.length - 1];

        if (target === undefined) {
            host.flash("No transcript entry to inspect.");
        } else {
            host.launchers.openDetailOverlay(target);
        }
    },
    find: (host, _s, arg) => host.launchers.openFindOverlay(arg === "" ? undefined : arg),
    copy: async (host) => {
        const rows = host.getTranscriptRows();
        let last: Row | undefined;

        for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i]!.kind === "assistant") {
                last = rows[i];
                break;
            }
        }

        if (last === undefined) {
            host.flash("Pi has not replied yet.");
        } else {
            await host.copyRow(last);
        }
    },
    session: (host) =>
        host.flash(formatSessionSummaryFlash(host.live.state.view, host.live.state.server?.home)),
    resume: (host) => host.showPicker(),
    subagents: (host) => host.launchers.openSubagentsOverlay(),
    bg: (host) => host.launchers.openBackgroundOverlay(),
    people: (host) => host.showPeopleFlash(),
    menu: (host) => host.openSessionActionMenu(),
    help: (host) => host.launchers.openHelp(),
};

/** Dispatch a built-in slash command against `host`. */
export async function runBuiltinSlashCommand(
    host: BuiltinCommandHost,
    session: number,
    command: SlashCommandDef,
    arg: string,
): Promise<void> {
    const handler = BUILTIN_HANDLERS[command.name];

    if (handler === undefined) {
        host.flash(`Unknown command /${command.name}`);

        return;
    }

    const res = await host.live.scope.call(async () => {
        await handler(host, session, arg);
    });

    if (res !== undefined && !res.ok) {
        host.flash(`/${command.name}: ${(res.error as Error).message}`);
    }
}

function truncationWarning(row: Row): string | undefined {
    if (row.kind === "call") {
        const clippedArgs =
            row.argsClipped !== undefined && Object.keys(row.argsClipped).length > 0;
        const clippedRes =
            row.resultClipped !== undefined &&
            (row.result === undefined || row.resultClipped > row.result.length);

        if (clippedArgs || clippedRes || row.partial === true) {
            return "tool data is truncated";
        }
    } else if (row.kind === "note" && row.truncated !== undefined && row.truncated > 0) {
        return `${row.truncated} chars truncated`;
    } else if (row.kind === "thinking" && row.partial === true) {
        return "thought is partial";
    }

    return undefined;
}

/**
 * Copy `row` to the clipboard, fetching its full entry from the server first when clipped/partial,
 * cancelling any older copy via a child scope, and warning when copied content remains truncated.
 */
export async function copyRowWithFetch(host: ScreenActionsHost, row: Row): Promise<void> {
    const copyScope = host.beginCopyScope();
    let target = row;
    let fetchError: string | undefined;

    if (fullEntryIdsToFetch(row).length > 0) {
        host.flash("Fetching full entry for copy…");
        const res = await copyScope.call(() => host.sessions.fetchFullIfNeeded(row, copyScope));

        if (res === undefined || !res.ok) {
            return;
        }

        fetchError = res.value.error;
        const refreshed = host.getTranscriptRows().find((candidate) => candidate.key === row.key);

        if (refreshed !== undefined) {
            target = refreshed;
        }
    }

    const text = rowCopyText(target);

    if (text === "") {
        host.flash("Nothing to copy.");

        return;
    }

    const copyResult = await copyScope.call(() =>
        Promise.resolve(
            host.copyToClipboard !== undefined ? host.copyToClipboard(text) : copyToClipboard(text),
        ),
    );

    if (copyResult === undefined || !copyResult.ok) {
        return;
    }

    const result = copyResult.value ?? undefined;

    if (result !== undefined && !result.ok) {
        host.flash(result.message);

        return;
    }

    const cutReason = truncationWarning(target);
    const baseMsg = result?.message ?? "Copied to clipboard.";

    if (fetchError !== undefined) {
        host.flash(`Copied preview (could not fetch full entry: ${fetchError}).`);
    } else if (cutReason !== undefined) {
        host.flash(`${baseMsg.replace(/\.$/, "")} (cut: ${cutReason}).`);
    } else {
        host.flash(baseMsg);
    }
}
