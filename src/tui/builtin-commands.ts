/**
 * Built-in slash command execution and pure formatting helpers extracted from `actions.ts`.
 */
import type { SlashCommandDef } from "./commands.ts";
import type { Composer, SendMode } from "./composer.ts";
import { formatCost, formatTokens, shortModelName, tilde } from "./format.ts";
import type { Live, ModelSummary } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import { type CopyResult, copyToClipboard } from "./rex-bridge.ts";
import { fullEntryIdsToFetch, type SessionController } from "./session-controller.ts";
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

/** Format the confirmation toast after answering an approval or ask card. */
export function formatApprovalFlash(approval: Approval, allow: boolean): string {
    if (approval.form !== undefined) {
        return allow ? "Answered." : "Declined.";
    }

    return allow ? "Allowed." : "Declined.";
}

export interface BuiltinCommandHost {
    readonly live: Live;
    readonly composer: Composer;
    readonly launchers: OverlayLaunchers;
    draftKey(sessionId: number): string;
    getTranscriptRows(): readonly Row[];
    getSelectedRow(): Row | undefined;
    openSessionActionMenu(): void;
    showPicker(): void;
    showPeopleFlash(): void;
    stopRun(): Promise<void>;
    stopShell(): Promise<void>;
    declineActiveWaiting(): Promise<void>;
    retryFailed(drop?: boolean): Promise<void>;
    copyRow(row: Row): Promise<void>;
    flash(message: string): void;
}

/** Dispatch a built-in slash command against `host`. */
export async function runBuiltinSlashCommand(
    host: BuiltinCommandHost,
    session: number,
    command: SlashCommandDef,
    arg: string,
): Promise<void> {
    const state = host.live.state;
    const view = state.view;
    const launchers = host.launchers;

    try {
        switch (command.name) {
            case "model":
                if (arg === "") {
                    launchers.openModelPicker();
                } else {
                    const found = matchModelQuery(state.models, arg);

                    if (found.length === 1) {
                        await launchers.applyModel(session, found[0]!, undefined);
                    } else {
                        launchers.openModelPicker(found.length === 0 ? "" : arg);
                    }
                }

                break;

            case "thinking": {
                if (arg === "") {
                    launchers.openModelPicker();
                    break;
                }

                const levels = view?.agent?.levels ?? ["off"];
                const level = arg.toLowerCase();

                if (!levels.includes(level)) {
                    host.flash(
                        levels.length > 1
                            ? `Thinking can be: ${levels.join(", ")}`
                            : "Current model does not support thinking levels.",
                    );
                    break;
                }

                await host.live.client.configure(session, { thinkingLevel: level });
                host.flash(`Thinking: ${level}`);
                break;
            }

            case "compact":
                await host.live.client.compact(session, arg || undefined);
                host.flash("Compacting context…");
                break;

            case "reset":
                await host.live.client.reset(session, arg || undefined);
                host.flash("Started a new context.");
                break;

            case "new":
                if (arg === "") {
                    launchers.openNewSession();
                } else {
                    await launchers.createSession(arg, false);
                }

                break;

            case "name":
                if (arg === "") {
                    const summary = state.sessions.find((s) => s.id === session);

                    if (summary !== undefined) {
                        launchers.openRenameSession(summary);
                    }
                } else {
                    await launchers.renameSession(session, arg);
                }

                break;

            case "cwd":
                if (arg === "") {
                    host.flash(
                        `Folder: ${tilde(view?.agent?.cwd ?? view?.cwd ?? "", state.server?.home)}`,
                    );
                } else {
                    await host.live.client.configure(session, { cwd: arg });
                    host.flash(`Changed folder to ${arg}`);
                }

                break;

            case "plan": {
                const next = !(view?.plan.on ?? false);

                await host.live.client.setPlan(session, next);
                host.flash(next ? "Plan mode is on." : "Plan mode is off.");
                break;
            }

            case "instructions":
                if (arg === "") {
                    host.flash(
                        view?.agent?.instructions
                            ? `Instructions: ${view.agent.instructions.slice(0, 80)}`
                            : "No session instructions set.",
                    );
                } else {
                    await host.live.client.setInstructions(session, arg);
                    host.flash("Updated session instructions.");
                }

                break;

            case "until":
                if (arg === "") {
                    host.flash("Usage: /until <command>");
                } else {
                    await host.live.client.setGoal(session, arg);
                    host.flash(`Goal set: ${arg}`);
                }

                break;

            case "attach":
                launchers.openAttachPrompt(arg === "" ? undefined : arg);
                break;

            case "cancel-upload": {
                const cancelled = host.composer.cancelPendingUploads(host.draftKey(session));

                host.flash(
                    cancelled > 0
                        ? `Cancelled ${cancelled} pending upload${cancelled === 1 ? "" : "s"}.`
                        : "No pending attachment upload to cancel.",
                );
                break;
            }

            case "decline":
                await host.declineActiveWaiting();
                break;

            case "queue":
                launchers.openQueueOverlay();
                break;

            case "mode": {
                const lower = arg.toLowerCase();
                let nextMode: SendMode;

                if (lower === "") {
                    nextMode = host.composer.cycleSendMode();
                } else if (lower === "steer") {
                    nextMode = host.composer.setSendMode("steer");
                } else if (lower === "queue" || lower === "followup") {
                    nextMode = host.composer.setSendMode("followUp");
                } else if (lower === "interrupt") {
                    nextMode = host.composer.setSendMode("interrupt");
                } else {
                    host.flash("Usage: /mode [steer|queue|interrupt]");
                    break;
                }

                host.flash(`Send mode: ${nextMode === "followUp" ? "queue" : nextMode}`);
                break;
            }

            case "stop":
                await host.stopRun();
                break;

            case "stop-shell":
                await host.stopShell();
                break;

            case "retry":
                await host.retryFailed(
                    arg.toLowerCase() === "drop" || arg.toLowerCase() === "clear",
                );
                break;

            case "restore-draft": {
                const slot = host.composer.slotFor(host.draftKey(session));
                const restored = host.composer.restoreStashedDraft(slot);

                host.flash(
                    restored === undefined
                        ? "No saved draft to restore."
                        : `Restored ${restored.label}.`,
                );
                break;
            }

            case "view": {
                const selected = host.getSelectedRow();
                const rows = host.getTranscriptRows();
                const target = selected ?? rows[rows.length - 1];

                if (target === undefined) {
                    host.flash("No transcript entry to inspect.");
                } else {
                    launchers.openDetailOverlay(target);
                }

                break;
            }

            case "find":
                launchers.openFindOverlay(arg === "" ? undefined : arg);
                break;

            case "copy": {
                const rows = host.getTranscriptRows();
                const last = [...rows].reverse().find((row) => row.kind === "assistant");

                if (last === undefined) {
                    host.flash("Pi has not replied yet.");
                } else {
                    await host.copyRow(last);
                }

                break;
            }

            case "session":
                host.flash(formatSessionSummaryFlash(view, state.server?.home));
                break;

            case "resume":
                host.showPicker();
                break;

            case "subagents":
                launchers.openSubagentsOverlay();
                break;

            case "bg":
                launchers.openBackgroundOverlay();
                break;

            case "people":
                host.showPeopleFlash();
                break;

            case "menu":
                host.openSessionActionMenu();
                break;

            case "help":
                launchers.openHelp();
                break;

            default:
                host.flash(`Unknown command /${command.name}`);
                break;
        }
    } catch (error) {
        host.flash(`/${command.name}: ${(error as Error).message}`);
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

export interface CopyRowHost {
    readonly live: Live;
    readonly sessions: SessionController;
    getTranscriptRows(): readonly Row[];
    nextCopyGeneration(): number;
    isCopyGenerationCurrent(gen: number): boolean;
    flash(message: string): void;
    copyToClipboard?(text: string): Promise<CopyResult | void> | CopyResult | void;
}

/**
 * Copy `row` to the clipboard, fetching its full entry from the server first when clipped/partial (finding 25),
 * guarding against late overwrites and cross-session row-key collisions (finding 51), and clearly warning when
 * copied content remains truncated.
 */
export async function copyRowWithFetch(host: CopyRowHost, row: Row): Promise<void> {
    const gen = host.nextCopyGeneration();
    const originSession = host.live.state.session;
    const originAuthGen = host.live.state.authGeneration;
    let target = row;
    let fetchError: string | undefined;

    if (fullEntryIdsToFetch(row).length > 0) {
        host.flash("Fetching full entry for copy…");
        const res = await host.sessions.fetchFullIfNeeded(row, originSession);

        if (
            !host.isCopyGenerationCurrent(gen) ||
            host.live.state.authGeneration !== originAuthGen ||
            host.live.state.session !== originSession
        ) {
            return;
        }

        fetchError = res.error;
        const refreshed = host.getTranscriptRows().find((candidate) => candidate.key === row.key);

        if (refreshed !== undefined) {
            target = refreshed;
        }
    }

    const text = rowCopyText(target);

    if (text === "") {
        if (host.isCopyGenerationCurrent(gen)) {
            host.flash("Nothing to copy.");
        }

        return;
    }

    const copyResult: CopyResult | undefined =
        host.copyToClipboard !== undefined
            ? ((await host.copyToClipboard(text)) ?? undefined)
            : await copyToClipboard(text);

    if (!host.isCopyGenerationCurrent(gen)) {
        return;
    }

    if (copyResult !== undefined && !copyResult.ok) {
        host.flash(copyResult.message);

        return;
    }

    const cutReason = truncationWarning(target);
    const baseMsg = copyResult?.message ?? "Copied to clipboard.";

    if (fetchError !== undefined) {
        host.flash(`Copied preview (could not fetch full entry: ${fetchError}).`);
    } else if (cutReason !== undefined) {
        host.flash(`${baseMsg.replace(/\.$/, "")} (cut: ${cutReason}).`);
    } else {
        host.flash(baseMsg);
    }
}
