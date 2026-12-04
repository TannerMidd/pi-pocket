/**
 * Interactive message & command actions for pocket-tui: sending messages, `!`/`!!` shell commands, extension/built-in
 * slash commands, separate immutable retries (findings 14 & 39), stopping runs/shells, scoped approval answers
 * (findings 40 & 42), clipboard copy, and people summary flashes.
 */
import { randomUUID } from "node:crypto";
import {
    copyRowWithFetch,
    formatApprovalFlash,
    formatSessionSummaryFlash,
    matchModelQuery,
    runBuiltinSlashCommand,
} from "./builtin-commands.ts";
import { ApiError } from "./client.ts";
import { isIncompleteShellPrefix, parseShellCommand, parseSlashCommand } from "./commands.ts";
import type { Composer, DraftSlotHandle, FailedOperation } from "./composer.ts";
import type { Live } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import { type CopyResult, formatPeopleSummary } from "./rex-bridge.ts";
import type { SessionController } from "./session-controller.ts";
import type { Approval, Row } from "./state.ts";

export { formatApprovalFlash, formatSessionSummaryFlash, matchModelQuery };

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
    getActiveApproval(): { approval: Approval; canDecline: boolean } | undefined;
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
    nextCopyGeneration(): number;
    isCopyGenerationCurrent(gen: number): boolean;
    copyToClipboard?(text: string): Promise<CopyResult | void> | CopyResult | void;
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

    async copyRow(row: Row): Promise<void> {
        await copyRowWithFetch(this.#host, row);
    }

    /**
     * Pre-submit gate called before `Editor.submitValue()` clears draft text, cursor, and undo history (finding 48).
     * Returns false to keep the draft intact in place when submission is currently blocked.
     */
    canSubmitActiveDraft(text: string): boolean {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return false;
        }

        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));

        if (!this.#host.live.isSessionAuthenticated(session)) {
            this.#host.flash(
                this.#host.live.state.signIn
                    ? "Sign in again before sending (press r after logging in)."
                    : "Waiting for authenticated session view…",
            );
            this.#host.requestRender();

            return false;
        }

        const message = text.trim();

        if (isIncompleteShellPrefix(message)) {
            this.#host.flash(
                "Enter a shell command after ! (shared with Pi) or !! (visible to people, not sent to Pi).",
            );
            this.#host.requestRender();

            return false;
        }

        if (this.#host.composer.slotHasPendingUploads(slot)) {
            const isShell = parseShellCommand(message) !== null;
            const parsed = parseSlashCommand(message, this.#host.sessions.slashCommands());
            const isCommand =
                isShell ||
                (parsed !== null &&
                    (parsed.command.source === "builtin" || parsed.command.source === "extension"));

            if (!isCommand) {
                this.#host.flash(
                    "Attachment upload still in progress. Wait for it to finish, or press Ctrl+K to cancel.",
                );
                this.#host.requestRender();

                return false;
            }
        }

        return true;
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

        // Finding 14: replay an unmodified uncertain failure verbatim (preserving requestId, mode, and attachments).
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

        // Finding 6: reserve bare `!`/`!!` so incomplete shell prefixes never fall through to Pi with chips.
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
            await runBuiltinSlashCommand(
                {
                    live: this.#host.live,
                    composer: this.#host.composer,
                    launchers: this.#host.launchers,
                    draftKey: (id) => this.#host.draftKey(id),
                    getTranscriptRows: () => this.#host.getTranscriptRows(),
                    getSelectedRow: () => this.#host.getSelectedRow(),
                    openSessionActionMenu: () => this.#host.openSessionActionMenu(),
                    showPicker: () => this.#host.showPicker(),
                    showPeopleFlash: () => this.showPeopleFlash(),
                    stopRun: () => this.stopRun(),
                    stopShell: () => this.stopShell(),
                    declineActiveWaiting: () => this.declineActiveWaiting(),
                    retryFailed: (drop) => this.retryFailed(drop),
                    copyRow: (row) => this.copyRow(row),
                    flash: (msg) => this.#host.flash(msg),
                },
                session,
                parsed.command,
                parsed.arg,
            );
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
                    this.#host.live.trackRunningShell({
                        sessionId: op.sessionId,
                        taskId: res.taskId,
                        command: op.command,
                        context: op.context,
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
                const submitModeRevision = this.#host.composer.slotSendModeRevision(slot);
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

                // Finding 55: reset interrupt only on the originating slot and only if mode was not changed in flight.
                if (
                    this.#host.composer.isSlotAlive(slot) &&
                    op.mode === "interrupt" &&
                    this.#host.composer.slotSendModeRevision(slot) === submitModeRevision &&
                    this.#host.composer.slotSendMode(slot) === "interrupt"
                ) {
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

    async stopRun(expectedSessionId?: number): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        if (expectedSessionId !== undefined && expectedSessionId !== session) {
            this.#host.flash("Switched away from that session; nothing stopped.");

            return;
        }

        const busy = this.#host.live.state.view?.live.busy === true;
        const shells = this.#host.live.runningShellsFor(session);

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

    /**
     * Stop a running `!` / `!!` shell task separately from stopping Pi (findings 26 & 50).
     * When `taskId` is given (e.g. from an action menu label), targets ONLY that `(sessionId, taskId)` and
     * never falls back to a newer shell task if the named one already finished.
     */
    async stopShell(taskId?: number, sessionId?: number): Promise<void> {
        const session = sessionId ?? this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const shells = this.#host.live.runningShellsFor(session);

        if (taskId !== undefined) {
            const target = shells.find((each) => each.taskId === taskId);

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

            return;
        }

        if (shells.length === 0) {
            this.#host.flash("No running shell command in this session.");

            return;
        }

        const target = shells[shells.length - 1]!;

        try {
            await this.#host.live.client.stopShell(session, target.taskId);
            this.#host.flash(`Stopping shell: $ ${target.command}`);
        } catch (error) {
            this.#host.flash(`Cannot stop shell: ${(error as Error).message}`);
        }
    }

    /** Decline the currently displayed waiting approval or ask card (printable phone path, finding 27). */
    async declineActiveWaiting(): Promise<void> {
        const active = this.#host.getActiveApproval();

        if (active === undefined) {
            this.#host.flash("No waiting approval or question to decline.");

            return;
        }

        if (!active.canDecline) {
            this.#host.flash("You do not have permission to decline this request.");

            return;
        }

        this.#host.resetApprovalForm(active.approval.id);
        await this.answer(active.approval, false);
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
            this.#host.focusComposerIfStill({
                sessionId: originSession,
                approvalId: approval.id,
                focusGeneration,
            });
        } catch (error) {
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
