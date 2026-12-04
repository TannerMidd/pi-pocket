/**
 * Interactive message & command actions for pocket-tui: sending messages, `!`/`!!` shell commands, slash commands,
 * stopping runs, answering approvals/ask cards, clipboard copy, and people summary flashes.
 */
import { randomUUID } from "node:crypto";
import { ApiError } from "./client.ts";
import {
    isIncompleteShellPrefix,
    parseShellCommand,
    parseSlashCommand,
    type SlashCommandDef,
} from "./commands.ts";
import type { Composer, DraftSlotHandle, FailedOperation, SendMode } from "./composer.ts";
import { formatCost, formatTokens, shortModelName, tilde } from "./format.ts";
import type { Live, ModelSummary } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import { type CopyResult, copyToClipboard, formatPeopleSummary } from "./rex-bridge.ts";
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

export interface ScreenActionsHost {
    readonly live: Live;
    readonly composer: Composer;
    readonly sessions: SessionController;
    readonly launchers: OverlayLaunchers;
    draftKey(sessionId: number): string;
    getFocusGeneration(): number;
    beginApprovalPending(approvalId: string): symbol;
    endApprovalPending(approvalId: string, token: symbol): void;
    resetApprovalForm(approvalId: string): void;
    getTranscriptRows(): readonly Row[];
    getSelectedRow(): Row | undefined;
    openSessionActionMenu(): void;
    clearTranscriptSelection(): void;
    scrollToEnd(): void;
    focusComposerIfStill(scope: {
        sessionId: number | undefined;
        approvalId: string;
        focusGeneration: number;
    }): void;
    updateFooter(): void;
    showPicker(): void;
    flash(message: string): void;
    requestRender(): void;
    copyToClipboard?(text: string): CopyResult | void;
}

/** Handles message submission, shell/slash commands, run aborts, approvals, and clipboard copy. */
export class ScreenActions {
    readonly #host: ScreenActionsHost;
    readonly #answering = new Set<string>();

    constructor(host: ScreenActionsHost) {
        this.#host = host;
    }

    showPeopleFlash(): void {
        this.#host.flash(formatPeopleSummary(this.#host.live.state));
    }

    /** Return a short reason if `row` still has clipped/truncated content, or undefined when complete. */
    #truncationWarning(row: Row): string | undefined {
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
     * Copy `row` to the clipboard, fetching its full entry from the server first when clipped/partial (finding 25),
     * and clearly warning when copied content remains truncated.
     */
    async copyRow(row: Row): Promise<void> {
        let target = row;
        let fetchError: string | undefined;

        if (fullEntryIdsToFetch(row).length > 0) {
            this.#host.flash("Fetching full entry for copy…");
            const res = await this.#host.sessions.fetchFullIfNeeded(row);

            fetchError = res.error;
            const refreshed = this.#host
                .getTranscriptRows()
                .find((candidate) => candidate.key === row.key);

            if (refreshed !== undefined) {
                target = refreshed;
            }
        }

        const text = rowCopyText(target);

        if (text === "") {
            this.#host.flash("Nothing to copy.");

            return;
        }

        let copyResult: CopyResult | undefined;

        if (this.#host.copyToClipboard !== undefined) {
            copyResult = this.#host.copyToClipboard(text) ?? undefined;
        } else {
            copyResult = copyToClipboard(text);
        }

        if (copyResult !== undefined && !copyResult.ok) {
            this.#host.flash(copyResult.message);

            return;
        }

        const cutReason = this.#truncationWarning(target);
        const baseMsg = copyResult?.message ?? "Copied to clipboard.";

        if (fetchError !== undefined) {
            this.#host.flash(`Copied preview (could not fetch full entry: ${fetchError}).`);
        } else if (cutReason !== undefined) {
            this.#host.flash(`${baseMsg.replace(/\.$/, "")} (cut: ${cutReason}).`);
        } else {
            this.#host.flash(baseMsg);
        }
    }

    async send(text: string): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        // Finding 38: capture one stable slot object for the entire send, recovery, and unlock lifecycle.
        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));

        // Findings 37 & 38: refuse sends until an authenticated view matches both person and session.
        if (!this.#host.live.isSessionAuthenticated(session)) {
            if (
                text.trim() !== "" &&
                this.#host.composer.isSlotAlive(slot) &&
                slot.editor.getText().trim() === ""
            ) {
                this.#host.composer.setSlotText(slot, text);
            }

            this.#host.flash(
                this.#host.live.state.signIn
                    ? "Sign in again before sending (press r after logging in)."
                    : "Waiting for authenticated session view…",
            );
            this.#host.requestRender();

            return;
        }

        const message = text.trim();
        const attachments = [...this.#host.composer.slotAttachments(slot)];

        if (
            (message === "" && attachments.length === 0) ||
            this.#host.composer.isSlotSending(slot)
        ) {
            return;
        }

        // Finding 14: if retrying an unmodified uncertain failure from the editor, replay its exact immutable op
        // (preserving requestId, mode, and attachments even if busy/idle changed).
        const matchedRetry = this.#host.composer.takeMatchingEditorRetry(
            slot,
            message,
            attachments,
        );

        if (matchedRetry !== undefined) {
            await this.#executeOperation(slot, matchedRetry, {
                fromRetryQueue: false,
                clearEditorFirst: true,
            });

            return;
        }

        // Finding 6: recognize `!`/`!!` shell commands independently of attached chips, and retain chips.
        // Also reserve bare `!` or `!!` so an incomplete shell prefix never falls through to Pi with chips!
        if (isIncompleteShellPrefix(message)) {
            if (slot.editor.getText().trim() === "") {
                this.#host.composer.setSlotText(slot, text);
            }

            this.#host.flash(
                "Enter a shell command after ! (shared with Pi) or !! (visible to people, not sent to Pi).",
            );
            this.#host.requestRender();

            return;
        }

        const shell = parseShellCommand(message);

        if (shell !== null) {
            const op: FailedOperation = {
                kind: "shell",
                sessionId: session,
                rawInput: message,
                command: shell.command,
                context: shell.context,
                requestId: randomUUID(),
                uncertain: false,
                error: "",
            };

            this.#host.composer.addToSlotHistory(slot, message);
            await this.#executeOperation(slot, op, {
                fromRetryQueue: false,
                clearEditorFirst: true,
            });

            return;
        }

        // Finding 6: recognize built-in/extension slash commands independently of attached chips, and retain chips.
        const parsed = parseSlashCommand(message, this.#host.sessions.slashCommands());

        if (parsed !== null && parsed.command.source === "extension") {
            if (parsed.command.extensionId !== undefined) {
                const op: FailedOperation = {
                    kind: "extension",
                    sessionId: session,
                    rawInput: message,
                    commandName: parsed.command.name,
                    commandId: parsed.command.extensionId,
                    args: parsed.arg,
                    requestId: randomUUID(),
                    uncertain: false,
                    error: "",
                };

                this.#host.composer.addToSlotHistory(slot, message);
                await this.#executeOperation(slot, op, {
                    fromRetryQueue: false,
                    clearEditorFirst: true,
                });
            }

            return;
        }

        if (parsed !== null && parsed.command.source === "builtin") {
            this.#host.composer.addToSlotHistory(slot, message);
            this.#host.composer.setSlotText(slot, "");
            await this.#runBuiltinCommand(session, parsed.command, parsed.arg);
            this.#host.requestRender();

            return;
        }

        // Finding 21: do not send a composed message while its local file attachment upload is still pending.
        if (this.#host.composer.slotHasPendingUploads(slot)) {
            if (text.trim() !== "" && slot.editor.getText().trim() === "") {
                this.#host.composer.setSlotText(slot, text);
            }

            this.#host.flash(
                "Attachment upload still in progress. Wait for it to finish, or press Ctrl+K to cancel.",
            );
            this.#host.requestRender();

            return;
        }

        const busy = this.#host.live.state.view?.live.busy === true;
        const mode = busy ? this.#host.composer.slotSendMode(slot) : undefined;
        const op: FailedOperation = {
            kind: "submit",
            sessionId: session,
            text: message,
            ...(mode === undefined ? {} : { mode }),
            attachments,
            requestId: randomUUID(),
            uncertain: false,
            error: "",
        };

        this.#host.composer.addToSlotHistory(slot, message);
        await this.#executeOperation(slot, op, {
            fromRetryQueue: false,
            clearEditorFirst: true,
        });
    }

    /** Retry or discard queued separate failed operations on the active session slot (findings 14 & 39). */
    async retryFailed(drop = false): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));

        if (drop) {
            const count = this.#host.composer.dropPendingRetries(slot);

            this.#host.flash(
                count > 0
                    ? `Discarded ${count} failed item${count === 1 ? "" : "s"}.`
                    : "No failed sends to discard.",
            );
            this.#host.requestRender();

            return;
        }

        if (!this.#host.live.isSessionAuthenticated(session)) {
            this.#host.flash(
                this.#host.live.state.signIn
                    ? "Sign in again before retrying (press r after logging in)."
                    : "Waiting for authenticated session view…",
            );
            this.#host.requestRender();

            return;
        }

        if (this.#host.composer.isSlotSending(slot)) {
            this.#host.flash("Wait for the current send to finish before retrying.");
            this.#host.requestRender();

            return;
        }

        const op = this.#host.composer.takePendingRetry(slot);

        if (op === undefined) {
            this.#host.flash("No failed sends to retry.");
            this.#host.requestRender();

            return;
        }

        await this.#executeOperation(slot, op, {
            fromRetryQueue: true,
            clearEditorFirst: false,
        });
    }

    async #executeOperation(
        slot: DraftSlotHandle,
        op: FailedOperation,
        options: { fromRetryQueue: boolean; clearEditorFirst: boolean },
    ): Promise<void> {
        if (options.clearEditorFirst) {
            this.#host.composer.setSlotText(slot, "");

            if (op.kind === "submit") {
                this.#host.composer.clearSlotAttachments(slot);
            }
        }

        this.#host.composer.setSlotSending(slot, true);

        if (op.kind === "submit") {
            this.#host.clearTranscriptSelection();
            this.#host.scrollToEnd();
        }

        this.#host.requestRender();

        try {
            if (op.kind === "shell") {
                const res = await this.#host.live.client.runShell(
                    op.sessionId,
                    op.command,
                    op.context,
                    op.requestId,
                );

                if (typeof res?.taskId !== "number" || !Number.isFinite(res.taskId)) {
                    throw new ApiError(
                        0,
                        "The answer could not be read. Send it again: it goes once.",
                    );
                }

                if (this.#host.composer.isSlotAlive(slot)) {
                    // Finding 26: retain the running shell taskId so the person can see and stop it separately from Pi.
                    this.#host.live.trackRunningShell({
                        sessionId: op.sessionId,
                        taskId: res.taskId,
                        command: op.command,
                        context: op.context,
                        startedAt: this.#host.live.serverNow(),
                    });
                    this.#host.flash(
                        op.context
                            ? `Running !${op.command} (/stop-shell to stop)`
                            : `Running !!${op.command} (visible to people, not sent to Pi · /stop-shell to stop)`,
                    );
                }
            } else if (op.kind === "extension") {
                const res = await this.#host.live.client.extensionCommand(
                    op.sessionId,
                    op.commandId,
                    op.args,
                    op.requestId,
                );

                if (typeof res?.taskId !== "number" || !Number.isFinite(res.taskId)) {
                    throw new ApiError(
                        0,
                        "The answer could not be read. Send it again: it goes once.",
                    );
                }

                if (
                    this.#host.composer.isSlotAlive(slot) &&
                    res.type === "toast" &&
                    typeof res.message === "string"
                ) {
                    this.#host.flash(res.message);
                }
            } else {
                const res = await this.#host.live.client.submit(
                    op.sessionId,
                    op.text,
                    op.requestId,
                    {
                        ...(op.mode === undefined ? {} : { mode: op.mode }),
                        ...(op.attachments.length === 0
                            ? {}
                            : { attachments: [...op.attachments] }),
                    },
                );

                if (typeof res?.submissionId !== "number" || !Number.isFinite(res.submissionId)) {
                    throw new ApiError(
                        0,
                        "The answer could not be read. Send it again: it goes once.",
                    );
                }

                // Finding 31: Interrupt is a one-send choice; reset to steer immediately after a successful interrupt.
                if (this.#host.composer.isSlotAlive(slot) && op.mode === "interrupt") {
                    this.#host.composer.setSlotSendMode(slot, "steer");
                }
            }
        } catch (error) {
            if (!this.#host.composer.isSlotAlive(slot)) {
                return;
            }

            const uncertain = error instanceof ApiError && error.status === 0;
            const errMsg = (error as Error).message;
            const failedOp: FailedOperation = {
                ...op,
                requestId: uncertain ? op.requestId : randomUUID(),
                uncertain,
                error: errMsg,
            };

            let placed: "editor" | "queued";

            if (options.fromRetryQueue) {
                this.#host.composer.restorePendingRetry(slot, failedOp);
                placed = "queued";
            } else {
                placed = this.#host.composer.recordFailedOperation(slot, failedOp);
            }

            const retryHint =
                placed === "queued"
                    ? "use /retry or Alt+R to retry unchanged"
                    : "send again to retry safely";

            if (op.kind === "shell") {
                this.#host.flash(
                    uncertain
                        ? `Outcome unknown (${retryHint}): ${errMsg}`
                        : `Shell failed (${placed === "queued" ? "/retry to retry · " : ""}${errMsg})`,
                );
            } else if (op.kind === "extension") {
                this.#host.flash(
                    uncertain
                        ? `/${op.commandName}: outcome unknown (${retryHint})`
                        : `/${op.commandName}: ${errMsg}`,
                );
            } else {
                this.#host.flash(
                    uncertain ? `Outcome unknown (${retryHint}): ${errMsg}` : `Not sent: ${errMsg}`,
                );
            }
        } finally {
            this.#host.composer.setSlotSending(slot, false);
            this.#host.requestRender();
        }
    }

    async #runBuiltinCommand(
        session: number,
        command: SlashCommandDef,
        arg: string,
    ): Promise<void> {
        const state = this.#host.live.state;
        const view = state.view;
        const launchers = this.#host.launchers;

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
                        this.#host.flash(
                            levels.length > 1
                                ? `Thinking can be: ${levels.join(", ")}`
                                : "Current model does not support thinking levels.",
                        );
                        break;
                    }

                    await this.#host.live.client.configure(session, { thinkingLevel: level });
                    this.#host.flash(`Thinking: ${level}`);
                    break;
                }

                case "compact":
                    await this.#host.live.client.compact(session, arg || undefined);
                    this.#host.flash("Compacting context…");
                    break;

                case "reset":
                    await this.#host.live.client.reset(session, arg || undefined);
                    this.#host.flash("Started a new context.");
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
                        this.#host.flash(
                            `Folder: ${tilde(view?.agent?.cwd ?? view?.cwd ?? "", state.server?.home)}`,
                        );
                    } else {
                        await this.#host.live.client.configure(session, { cwd: arg });
                        this.#host.flash(`Changed folder to ${arg}`);
                    }

                    break;

                case "plan": {
                    const next = !(view?.plan.on ?? false);

                    await this.#host.live.client.setPlan(session, next);
                    this.#host.flash(next ? "Plan mode is on." : "Plan mode is off.");
                    break;
                }

                case "instructions":
                    if (arg === "") {
                        this.#host.flash(
                            view?.agent?.instructions
                                ? `Instructions: ${view.agent.instructions.slice(0, 80)}`
                                : "No session instructions set.",
                        );
                    } else {
                        await this.#host.live.client.setInstructions(session, arg);
                        this.#host.flash("Updated session instructions.");
                    }

                    break;

                case "until":
                    if (arg === "") {
                        this.#host.flash("Usage: /until <command>");
                    } else {
                        await this.#host.live.client.setGoal(session, arg);
                        this.#host.flash(`Goal set: ${arg}`);
                    }

                    break;

                case "attach":
                    // Finding 21: show the resolved local path in AttachOverlay before uploading.
                    launchers.openAttachPrompt(arg === "" ? undefined : arg);
                    break;

                case "queue":
                    launchers.openQueueOverlay();
                    break;

                case "mode": {
                    const lower = arg.toLowerCase();
                    let nextMode: SendMode;

                    if (lower === "") {
                        nextMode = this.#host.composer.cycleSendMode();
                    } else if (lower === "steer") {
                        nextMode = this.#host.composer.setSendMode("steer");
                    } else if (lower === "queue" || lower === "followup") {
                        nextMode = this.#host.composer.setSendMode("followUp");
                    } else if (lower === "interrupt") {
                        nextMode = this.#host.composer.setSendMode("interrupt");
                    } else {
                        this.#host.flash("Usage: /mode [steer|queue|interrupt]");
                        break;
                    }

                    this.#host.flash(`Send mode: ${nextMode === "followUp" ? "queue" : nextMode}`);
                    break;
                }

                case "stop":
                    await this.stopRun();
                    break;

                case "stop-shell":
                    await this.stopShell();
                    break;

                case "retry":
                    await this.retryFailed(
                        arg.toLowerCase() === "drop" || arg.toLowerCase() === "clear",
                    );
                    break;

                case "restore-draft": {
                    const slot = this.#host.composer.slotFor(this.#host.draftKey(session));
                    const restored = this.#host.composer.restoreStashedDraft(slot);

                    this.#host.flash(
                        restored === undefined
                            ? "No saved draft to restore."
                            : `Restored ${restored.label}.`,
                    );
                    break;
                }

                case "view": {
                    const selected = this.#host.getSelectedRow();
                    const rows = this.#host.getTranscriptRows();
                    const target = selected ?? rows[rows.length - 1];

                    if (target === undefined) {
                        this.#host.flash("No transcript entry to inspect.");
                    } else {
                        launchers.openDetailOverlay(target);
                    }

                    break;
                }

                case "find":
                    launchers.openFindOverlay(arg === "" ? undefined : arg);
                    break;

                case "copy": {
                    const rows = this.#host.getTranscriptRows();
                    const last = [...rows].reverse().find((row) => row.kind === "assistant");

                    if (last === undefined) {
                        this.#host.flash("Pi has not replied yet.");
                    } else {
                        await this.copyRow(last);
                    }

                    break;
                }

                case "session":
                    this.#host.flash(formatSessionSummaryFlash(view, state.server?.home));
                    break;

                case "resume":
                    this.#host.showPicker();
                    break;

                case "subagents":
                    launchers.openSubagentsOverlay();
                    break;

                case "bg":
                    launchers.openBackgroundOverlay();
                    break;

                case "people":
                    this.showPeopleFlash();
                    break;

                case "menu":
                    this.#host.openSessionActionMenu();
                    break;

                case "help":
                    launchers.openHelp();
                    break;

                default:
                    this.#host.flash(`Unknown command /${command.name}`);
                    break;
            }
        } catch (error) {
            this.#host.flash(`/${command.name}: ${(error as Error).message}`);
        }
    }

    async stopRun(): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const busy = this.#host.live.state.view?.live.busy === true;
        const shells = this.#host.live.runningShellsFor(session);

        // Finding 26: never imply a shell task stopped when only Pi is idle/aborted.
        if (!busy && shells.length > 0) {
            this.#host.flash(
                `Pi is idle. Shell "$ ${shells[0]!.command}" is still running — use /stop-shell (or Alt+X) to stop it.`,
            );

            return;
        }

        try {
            await this.#host.live.client.stop(session);
            this.#host.flash(
                shells.length > 0
                    ? "Stopping Pi… (running shell stays active; use /stop-shell to stop it)"
                    : "Stopping Pi…",
            );
        } catch (error) {
            this.#host.flash(`Cannot stop Pi: ${(error as Error).message}`);
        }
    }

    /** Stop a running `!` / `!!` shell task separately from stopping Pi (finding 26). */
    async stopShell(taskId?: number): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const shells = this.#host.live.runningShellsFor(session);

        if (shells.length === 0) {
            this.#host.flash("No running shell command in this session.");

            return;
        }

        const target =
            taskId === undefined
                ? shells[shells.length - 1]!
                : shells.find((each) => each.taskId === taskId);

        if (target === undefined) {
            this.#host.flash("That shell command is no longer running.");

            return;
        }

        try {
            await this.#host.live.client.stopShell(session, target.taskId);
            this.#host.flash(`Stopping shell: $ ${target.command}`);
        } catch (error) {
            this.#host.flash(`Cannot stop shell: ${(error as Error).message}`);
        }
    }

    async answer(
        approval: Approval,
        allow: boolean,
        values?: Record<string, string>,
    ): Promise<void> {
        if (this.#host.live.state.signIn) {
            this.#host.flash("Sign in again before answering approvals.");

            return;
        }

        if (this.#answering.has(approval.id)) {
            return;
        }

        const originSession = this.#host.live.state.session;
        const focusGeneration = this.#host.getFocusGeneration();
        const pendingToken = this.#host.beginApprovalPending(approval.id);

        this.#answering.add(approval.id);
        this.#host.requestRender();

        try {
            await this.#host.live.client.answer(approval.id, allow, values);
            this.#host.flash(formatApprovalFlash(approval, allow));
            // Finding 42: only move focus to the composer if mode, session, card, and focus generation are unchanged.
            this.#host.focusComposerIfStill({
                sessionId: originSession,
                approvalId: approval.id,
                focusGeneration,
            });
        } catch (error) {
            // Finding 40: recreate an empty first field on failed submit so secret/multi-field forms stay editable.
            this.#host.resetApprovalForm(approval.id);
            this.#host.flash((error as Error).message);
        } finally {
            this.#answering.delete(approval.id);
            this.#host.endApprovalPending(approval.id, pendingToken);
            this.#host.updateFooter();
            this.#host.requestRender();
        }
    }
}
