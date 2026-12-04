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

const UNREADABLE_RESPONSE = "The answer could not be read. Send it again: it goes once.";

function assertFiniteId(value: unknown): void {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new ApiError(0, UNREADABLE_RESPONSE);
    }
}

const SHELL_PREFIX_HINT =
    "Enter a shell command after ! (shared with Pi) or !! (visible to people, not sent to Pi).";
const PENDING_UPLOAD_HINT =
    "Attachment upload still in progress. Wait for it to finish, or press Ctrl+K to cancel.";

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

    #flashAndRender(message: string): void {
        this.#host.flash(message);
        this.#host.requestRender();
    }

    #authRequiredMessage(verb: string): string {
        return this.#host.live.state.signIn
            ? `Sign in again before ${verb} (press r after logging in).`
            : "Waiting for authenticated session view…";
    }

    #isImmediateCommand(message: string): boolean {
        if (parseShellCommand(message) !== null) {
            return true;
        }

        const parsed = parseSlashCommand(message, this.#host.sessions.slashCommands());

        return (
            parsed !== null &&
            (parsed.command.source === "builtin" || parsed.command.source === "extension")
        );
    }

    #restoreDraftIfEmpty(slot: DraftSlotHandle, text: string): void {
        if (
            text.trim() !== "" &&
            this.#host.composer.isSlotAlive(slot) &&
            slot.editor.getText().trim() === ""
        ) {
            this.#host.composer.setSlotText(slot, text);
        }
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
            this.#flashAndRender(this.#authRequiredMessage("sending"));

            return false;
        }

        const message = text.trim();

        if (isIncompleteShellPrefix(message)) {
            this.#flashAndRender(SHELL_PREFIX_HINT);

            return false;
        }

        if (this.#host.composer.slotHasPendingUploads(slot) && !this.#isImmediateCommand(message)) {
            this.#flashAndRender(PENDING_UPLOAD_HINT);

            return false;
        }

        return true;
    }

    async #submitNewOperation(
        slot: DraftSlotHandle,
        historyText: string,
        op: FailedOperation,
    ): Promise<void> {
        this.#host.composer.addToSlotHistory(slot, historyText);
        await this.#executeOperation(slot, op, { fromRetryQueue: false, clearEditorFirst: true });
    }

    async send(text: string): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        // Finding 38: capture one stable slot object for the entire send, recovery, and unlock lifecycle.
        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));

        if (!this.#host.live.isSessionAuthenticated(session)) {
            this.#restoreDraftIfEmpty(slot, text);
            this.#flashAndRender(this.#authRequiredMessage("sending"));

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

        if (isIncompleteShellPrefix(message)) {
            this.#restoreDraftIfEmpty(slot, text);
            this.#flashAndRender(SHELL_PREFIX_HINT);

            return;
        }

        const shell = parseShellCommand(message);

        if (shell !== null) {
            return this.#submitNewOperation(slot, message, {
                kind: "shell",
                sessionId: session,
                rawInput: message,
                command: shell.command,
                context: shell.context,
                requestId: randomUUID(),
                uncertain: false,
                error: "",
            });
        }

        const parsed = parseSlashCommand(message, this.#host.sessions.slashCommands());

        if (parsed !== null && parsed.command.source === "extension") {
            if (parsed.command.extensionId !== undefined) {
                await this.#submitNewOperation(slot, message, {
                    kind: "extension",
                    sessionId: session,
                    rawInput: message,
                    commandName: parsed.command.name,
                    commandId: parsed.command.extensionId,
                    args: parsed.arg,
                    requestId: randomUUID(),
                    uncertain: false,
                    error: "",
                });
            }

            return;
        }

        if (parsed !== null && parsed.command.source === "builtin") {
            this.#host.composer.addToSlotHistory(slot, message);
            this.#host.composer.setSlotText(slot, "");
            await runBuiltinSlashCommand(
                {
                    ...this.#host,
                    showPeopleFlash: () => this.showPeopleFlash(),
                    stopRun: () => this.stopRun(),
                    stopShell: () => this.stopShell(),
                    declineActiveWaiting: () => this.declineActiveWaiting(),
                    retryFailed: (drop) => this.retryFailed(drop),
                    copyRow: (row) => this.copyRow(row),
                },
                session,
                parsed.command,
                parsed.arg,
            );
            this.#host.requestRender();

            return;
        }

        if (this.#host.composer.slotHasPendingUploads(slot)) {
            this.#restoreDraftIfEmpty(slot, text);
            this.#flashAndRender(PENDING_UPLOAD_HINT);

            return;
        }

        const mode =
            this.#host.live.state.view?.live.busy === true
                ? this.#host.composer.slotSendMode(slot)
                : undefined;

        await this.#submitNewOperation(slot, message, {
            kind: "submit",
            sessionId: session,
            text: message,
            ...(mode === undefined ? {} : { mode }),
            attachments,
            requestId: randomUUID(),
            uncertain: false,
            error: "",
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

            this.#flashAndRender(
                count > 0
                    ? `Discarded ${count} failed item${count === 1 ? "" : "s"}.`
                    : "No failed sends to discard.",
            );

            return;
        }

        const blocked = !this.#host.live.isSessionAuthenticated(session)
            ? this.#authRequiredMessage("retrying")
            : this.#host.composer.isSlotSending(slot)
              ? "Wait for the current send to finish before retrying."
              : undefined;

        if (blocked !== undefined) {
            this.#flashAndRender(blocked);

            return;
        }

        const op = this.#host.composer.takePendingRetry(slot);

        if (op === undefined) {
            this.#flashAndRender("No failed sends to retry.");

            return;
        }

        await this.#executeOperation(slot, op, { fromRetryQueue: true, clearEditorFirst: false });
    }

    async #runOperation(slot: DraftSlotHandle, op: FailedOperation): Promise<void> {
        if (op.kind === "shell") {
            const res = await this.#host.live.client.runShell(
                op.sessionId,
                op.command,
                op.context,
                op.requestId,
            );

            assertFiniteId(res?.taskId);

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

            return;
        }

        if (op.kind === "extension") {
            const res = await this.#host.live.client.extensionCommand(
                op.sessionId,
                op.commandId,
                op.args,
                op.requestId,
            );

            assertFiniteId(res?.taskId);

            if (
                this.#host.composer.isSlotAlive(slot) &&
                res.type === "toast" &&
                typeof res.message === "string"
            ) {
                this.#host.flash(res.message);
            }

            return;
        }

        const submitModeRevision = this.#host.composer.slotSendModeRevision(slot);
        const res = await this.#host.live.client.submit(op.sessionId, op.text, op.requestId, {
            ...(op.mode === undefined ? {} : { mode: op.mode }),
            ...(op.attachments.length === 0 ? {} : { attachments: [...op.attachments] }),
        });

        assertFiniteId(res?.submissionId);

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
            await this.#runOperation(slot, op);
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
            const placed: "editor" | "queued" = options.fromRetryQueue
                ? (this.#host.composer.restorePendingRetry(slot, failedOp), "queued")
                : this.#host.composer.recordFailedOperation(slot, failedOp);

            const retryHint =
                placed === "queued"
                    ? "use /retry or Alt+R to retry unchanged"
                    : "send again to retry safely";
            const msg =
                op.kind === "extension"
                    ? uncertain
                        ? `/${op.commandName}: outcome unknown (${retryHint})`
                        : `/${op.commandName}: ${errMsg}`
                    : uncertain
                      ? `Outcome unknown (${retryHint}): ${errMsg}`
                      : op.kind === "shell"
                        ? `Shell failed (${placed === "queued" ? "/retry to retry · " : ""}${errMsg})`
                        : `Not sent: ${errMsg}`;

            this.#host.flash(msg);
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

        const shells = this.#host.live.runningShellsFor(session);

        if (this.#host.live.state.view?.live.busy !== true && shells.length > 0) {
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

        const target =
            taskId !== undefined
                ? shells.find((each) => each.taskId === taskId)
                : shells[shells.length - 1];

        if (target === undefined) {
            this.#host.flash(
                taskId !== undefined
                    ? "That shell command is no longer running."
                    : "No running shell command in this session.",
            );

            return;
        }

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

        if (active === undefined || !active.canDecline) {
            this.#host.flash(
                active === undefined
                    ? "No waiting approval or question to decline."
                    : "You do not have permission to decline this request.",
            );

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
        if (this.#host.live.state.signIn || this.#answering.has(approval.id)) {
            if (this.#host.live.state.signIn) {
                this.#host.flash("Sign in again before answering approvals.");
            }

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
