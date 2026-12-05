/**
 * Interactive message & command actions for pocket-tui: sending messages, `!`/`!!` shell commands, extension/built-in
 * slash commands, separate immutable retries (findings 14 & 39), stopping runs/shells, scoped approval answers
 * (findings 40 & 42), clipboard copy, and people summary flashes.
 */
import { randomUUID } from "node:crypto";
import {
    copyRowWithFetch,
    formatApprovalFlash,
    formatFailedOpFlash,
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
import type { Scope } from "./scope.ts";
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
    beginCopyScope(): Scope;
    copyToClipboard?(text: string): Promise<CopyResult | void> | CopyResult | void;
}

function assertFiniteId(value: unknown): void {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new ApiError(0, "The answer could not be read. Send it again: it goes once.");
    }
}

const UNCERTAIN_HTTP_STATUSES = new Set([0, 408, 502, 503, 504]);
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

    #authMsg(verb: string): string {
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
        if (text.trim() !== "" && !slot.disposed && slot.editor.getText().trim() === "") {
            this.#host.composer.setSlotText(slot, text);
        }
    }

    /**
     * Pre-submit gate called before `Editor.submitValue()` clears draft text, cursor, and undo history (finding 48).
     */
    canSubmitActiveDraft(text: string): boolean {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return false;
        }

        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));
        const message = text.trim();
        const reason = !this.#host.live.isSessionAuthenticated(session)
            ? this.#authMsg("sending")
            : isIncompleteShellPrefix(message)
              ? SHELL_PREFIX_HINT
              : slot.pendingUploads.length > 0 && !this.#isImmediateCommand(message)
                ? PENDING_UPLOAD_HINT
                : undefined;

        if (reason !== undefined) {
            this.#flashAndRender(reason);

            return false;
        }

        return true;
    }

    async #submitNew(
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

        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));

        if (!this.#host.live.isSessionAuthenticated(session)) {
            this.#restoreDraftIfEmpty(slot, text);

            return this.#flashAndRender(this.#authMsg("sending"));
        }

        const message = text.trim();
        const attachments = [...slot.attachments];

        if ((message === "" && attachments.length === 0) || slot.sending) {
            return;
        }

        const matchedRetry = this.#host.composer.takeMatchingEditorRetry(
            slot,
            message,
            attachments,
        );

        if (matchedRetry !== undefined) {
            return this.#executeOperation(slot, matchedRetry, {
                fromRetryQueue: false,
                clearEditorFirst: true,
            });
        }

        if (isIncompleteShellPrefix(message)) {
            this.#restoreDraftIfEmpty(slot, text);

            return this.#flashAndRender(SHELL_PREFIX_HINT);
        }

        const base = { sessionId: session, requestId: randomUUID(), uncertain: false, error: "" };
        const shell = parseShellCommand(message);

        if (shell !== null) {
            return this.#submitNew(slot, message, {
                ...base,
                kind: "shell",
                rawInput: message,
                command: shell.command,
                context: shell.context,
            });
        }

        const parsed = parseSlashCommand(message, this.#host.sessions.slashCommands());

        if (parsed !== null && parsed.command.source === "extension") {
            if (parsed.command.extensionId !== undefined) {
                await this.#submitNew(slot, message, {
                    ...base,
                    kind: "extension",
                    rawInput: message,
                    commandName: parsed.command.name,
                    commandId: parsed.command.extensionId,
                    args: parsed.arg,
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

        if (slot.pendingUploads.length > 0) {
            this.#restoreDraftIfEmpty(slot, text);

            return this.#flashAndRender(PENDING_UPLOAD_HINT);
        }

        const mode = this.#host.live.state.view?.live.busy === true ? slot.sendMode : undefined;

        await this.#submitNew(slot, message, {
            ...base,
            kind: "submit",
            text: message,
            ...(mode === undefined ? {} : { mode }),
            attachments,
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

            return this.#flashAndRender(
                count > 0
                    ? `Discarded ${count} failed item${count === 1 ? "" : "s"}.`
                    : "No failed sends to discard.",
            );
        }

        const blocked = !this.#host.live.isSessionAuthenticated(session)
            ? this.#authMsg("retrying")
            : slot.sending
              ? "Wait for the current send to finish before retrying."
              : undefined;

        if (blocked !== undefined) {
            return this.#flashAndRender(blocked);
        }

        const op = this.#host.composer.takePendingRetry(slot);

        if (op === undefined) {
            return this.#flashAndRender("No failed sends to retry.");
        }

        await this.#executeOperation(slot, op, { fromRetryQueue: true, clearEditorFirst: false });
    }

    async #runOperation(
        op: FailedOperation,
        signal: AbortSignal,
    ): Promise<
        | { kind: "shell"; taskId: number }
        | { kind: "extension"; toast?: string }
        | { kind: "submit" }
    > {
        const client = this.#host.live.client;

        if (op.kind === "shell") {
            const res = await client.runShell(
                op.sessionId,
                op.command,
                op.context,
                op.requestId,
                signal,
            );

            assertFiniteId(res?.taskId);

            return { kind: "shell", taskId: res.taskId };
        }

        if (op.kind === "extension") {
            const res = await client.extensionCommand(
                op.sessionId,
                op.commandId,
                op.args,
                op.requestId,
                signal,
            );

            assertFiniteId(res?.taskId);

            return {
                kind: "extension",
                ...(res.type === "toast" && typeof res.message === "string"
                    ? { toast: res.message }
                    : {}),
            };
        }

        const res = await client.submit(
            op.sessionId,
            op.text,
            op.requestId,
            {
                ...(op.mode === undefined ? {} : { mode: op.mode }),
                ...(op.attachments.length === 0 ? {} : { attachments: [...op.attachments] }),
            },
            signal,
        );

        assertFiniteId(res?.submissionId);

        return { kind: "submit" };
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

        await this.#host.live.request((signal) => this.#runOperation(op, signal), {
            apply: (res): string | undefined => {
                this.#host.composer.setSlotSending(slot, false);

                if (res.ok) {
                    if (res.value.kind === "shell" && op.kind === "shell") {
                        this.#host.live.trackRunningShell({
                            sessionId: op.sessionId,
                            taskId: res.value.taskId,
                            command: op.command,
                            context: op.context,
                        });

                        return op.context
                            ? `Running !${op.command} (/stop-shell to stop)`
                            : `Running !!${op.command} (visible to people, not sent to Pi · /stop-shell to stop)`;
                    }

                    if (res.value.kind === "extension") {
                        return res.value.toast;
                    }

                    if (
                        op.kind === "submit" &&
                        op.mode === "interrupt" &&
                        slot.sendMode === "interrupt"
                    ) {
                        this.#host.composer.setSlotSendMode(slot, "steer");
                    }

                    return undefined;
                }

                const error = res.error;
                const uncertain =
                    error instanceof ApiError && UNCERTAIN_HTTP_STATUSES.has(error.status);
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

                return formatFailedOpFlash(op, placed, uncertain, errMsg);
            },
            feedback: (_res, flashMsg) => {
                if (flashMsg !== undefined) {
                    this.#host.flash(flashMsg);
                }
            },
            finally: () => this.#host.requestRender(),
        });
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

        const res = await this.#host.live.scope.call((signal) =>
            this.#host.live.client.stop(session, signal),
        );

        if (res !== undefined) {
            this.#host.flash(
                res.ok
                    ? shells.length > 0
                        ? "Stopping Pi… (running shell stays active; use /stop-shell to stop it)"
                        : "Stopping Pi…"
                    : `Cannot stop Pi: ${(res.error as Error).message}`,
            );
        }
    }

    /** Stop a running `!` / `!!` shell task separately from stopping Pi. */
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

        const res = await this.#host.live.scope.call((signal) =>
            this.#host.live.client.stopShell(session, target.taskId, signal),
        );

        if (res !== undefined) {
            this.#host.flash(
                res.ok
                    ? `Stopping shell: $ ${target.command}`
                    : `Cannot stop shell: ${(res.error as Error).message}`,
            );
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
        const originSession = this.#host.live.state.session;

        if (!this.#host.live.isSessionAuthenticated(originSession)) {
            return this.#host.flash(this.#authMsg("answering approvals"));
        }

        if (this.#answering.has(approval.id)) {
            return;
        }

        const scope = this.#host.live.scope;
        const focusGeneration = this.#host.getFocusGeneration();
        const pendingToken = this.#host.beginApprovalPending(approval.id);

        const release = () => {
            this.#answering.delete(approval.id);
            this.#host.endApprovalPending(approval.id, pendingToken);
        };

        const unsub = scope.onClose(release);

        this.#answering.add(approval.id);
        this.#host.requestRender();

        const res = await scope.call((signal) =>
            this.#host.live.client.answer(approval.id, allow, values, signal),
        );

        unsub();

        if (res === undefined) {
            return;
        }

        release();

        if (res.ok) {
            this.#host.flash(formatApprovalFlash(approval, allow));
            this.#host.focusComposerIfStill({
                sessionId: originSession,
                approvalId: approval.id,
                focusGeneration,
            });
        } else {
            this.#host.resetApprovalForm(approval.id);
            this.#host.flash((res.error as Error).message);
        }

        this.#host.updateFooter();
        this.#host.requestRender();
    }
}
