/**
 * Interactive message & command actions for pocket-tui: sending messages, `!`/`!!` shell commands, slash commands,
 * stopping runs, answering approvals/ask cards, clipboard copy, and people summary flashes.
 */
import { ApiError } from "./client.ts";
import { parseShellCommand, parseSlashCommand, type SlashCommandDef } from "./commands.ts";
import type { Composer } from "./composer.ts";
import { formatCost, formatTokens, shortModelName, tilde } from "./format.ts";
import type { Live, ModelSummary } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import { copyToClipboard, formatPeopleSummary } from "./rex-bridge.ts";
import type { SessionController } from "./session-controller.ts";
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
    setApprovalPending(approvalId: string | undefined): void;
    getTranscriptRows(): readonly Row[];
    clearTranscriptSelection(): void;
    scrollToEnd(): void;
    focusComposer(): void;
    updateFooter(): void;
    showPicker(): void;
    flash(message: string): void;
    requestRender(): void;
    copyToClipboard?(text: string): void;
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

    copyRow(row: Row): void {
        const text = rowCopyText(row);

        if (text === "") {
            this.#host.flash("Nothing to copy.");

            return;
        }

        if (this.#host.copyToClipboard !== undefined) {
            this.#host.copyToClipboard(text);
        } else {
            copyToClipboard(text);
        }

        this.#host.flash("Copied to clipboard.");
    }

    async send(text: string): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const draftKey = this.#host.draftKey(session);
        const message = text.trim();
        const attachments = [...this.#host.composer.attachments];

        if (
            (message === "" && attachments.length === 0) ||
            this.#host.composer.isSending(draftKey)
        ) {
            return;
        }

        // Finding 6: recognize `!`/`!!` shell commands independently of attached chips, and retain chips.
        const shell = parseShellCommand(message);

        if (shell !== null) {
            const fingerprint = JSON.stringify({
                kind: "shell",
                command: shell.command,
                context: shell.context,
            });
            const requestId = this.#host.composer.requestIdFor(draftKey, fingerprint);

            this.#host.composer.addToHistory(message, draftKey);
            this.#host.composer.setText("", draftKey);
            const sentRevision = this.#host.composer.draftRevision(draftKey);

            this.#host.composer.setSending(draftKey, true);
            this.#host.requestRender();

            try {
                const res = await this.#host.live.client.runShell(
                    session,
                    shell.command,
                    shell.context,
                    requestId,
                );

                if (res?.taskId === undefined) {
                    throw new ApiError(
                        0,
                        "The answer could not be read. Send it again: it goes once.",
                    );
                }

                this.#host.composer.clearRequestId(draftKey, requestId);
                this.#host.flash(
                    shell.context
                        ? `Running !${shell.command}`
                        : `Running !!${shell.command} (visible to people, not sent to Pi)`,
                );
            } catch (error) {
                const uncertain = error instanceof ApiError && error.status === 0;

                if (!uncertain) {
                    this.#host.composer.clearRequestId(draftKey, requestId);
                }

                this.#host.composer.recoverDraft(draftKey, { text: message }, sentRevision);
                this.#host.flash(
                    uncertain
                        ? `Outcome unknown (send again to retry safely): ${(error as Error).message}`
                        : `Shell failed: ${(error as Error).message}`,
                );
            } finally {
                this.#host.composer.setSending(draftKey, false);
                this.#host.requestRender();
            }

            return;
        }

        // Finding 6: recognize built-in/extension slash commands independently of attached chips, and retain chips.
        const parsed = parseSlashCommand(message, this.#host.sessions.slashCommands());

        if (
            parsed !== null &&
            (parsed.command.source === "builtin" || parsed.command.source === "extension")
        ) {
            this.#host.composer.addToHistory(message, draftKey);
            this.#host.composer.setText("", draftKey);
            const sentRevision = this.#host.composer.draftRevision(draftKey);

            await this.#runSlashCommand(
                session,
                draftKey,
                message,
                sentRevision,
                parsed.command,
                parsed.arg,
            );
            this.#host.requestRender();

            return;
        }

        const busy = this.#host.live.state.view?.live.busy === true;
        const mode = busy ? this.#host.composer.sendMode : undefined;
        const fingerprint = JSON.stringify({
            kind: "submit",
            text: message,
            mode: mode ?? null,
            attachments: attachments.map((file) => file.id || file.path),
        });
        const requestId = this.#host.composer.requestIdFor(draftKey, fingerprint);

        this.#host.composer.addToHistory(message, draftKey);
        this.#host.composer.setText("", draftKey);
        this.#host.composer.clearAttachments(draftKey);
        const sentRevision = this.#host.composer.draftRevision(draftKey);

        this.#host.composer.setSending(draftKey, true);
        this.#host.clearTranscriptSelection();
        this.#host.scrollToEnd();
        this.#host.requestRender();

        try {
            const res = await this.#host.live.client.submit(session, message, requestId, {
                ...(mode === undefined ? {} : { mode }),
                ...(attachments.length === 0 ? {} : { attachments }),
            });

            if (res?.submissionId === undefined) {
                throw new ApiError(0, "The answer could not be read. Send it again: it goes once.");
            }

            this.#host.composer.clearRequestId(draftKey, requestId);
        } catch (error) {
            const uncertain = error instanceof ApiError && error.status === 0;

            if (!uncertain) {
                this.#host.composer.clearRequestId(draftKey, requestId);
            }

            // Findings 5 & 14: recover text and attachments strictly into the originating session's draft,
            // preserving requestId on uncertain failures so retry deduplicates cleanly.
            this.#host.composer.recoverDraft(
                draftKey,
                { text: message, attachments },
                sentRevision,
            );
            this.#host.flash(
                uncertain
                    ? `Outcome unknown (send again to retry safely): ${(error as Error).message}`
                    : `Not sent: ${(error as Error).message}`,
            );
        } finally {
            this.#host.composer.setSending(draftKey, false);
            this.#host.requestRender();
        }
    }

    async #runSlashCommand(
        session: number,
        draftKey: string,
        rawInput: string,
        sentRevision: number,
        command: SlashCommandDef,
        arg: string,
    ): Promise<void> {
        const state = this.#host.live.state;
        const view = state.view;
        const launchers = this.#host.launchers;

        try {
            if (command.source === "extension" && command.extensionId !== undefined) {
                const fingerprint = JSON.stringify({
                    kind: "extension",
                    commandId: command.extensionId,
                    args: arg,
                });
                const requestId = this.#host.composer.requestIdFor(draftKey, fingerprint);

                this.#host.composer.setSending(draftKey, true);
                this.#host.requestRender();

                try {
                    const res = await this.#host.live.client.extensionCommand(
                        session,
                        command.extensionId,
                        arg,
                        requestId,
                    );

                    if (res?.taskId === undefined) {
                        throw new ApiError(
                            0,
                            "The answer could not be read. Send it again: it goes once.",
                        );
                    }

                    this.#host.composer.clearRequestId(draftKey, requestId);

                    if (res.type === "toast" && typeof res.message === "string") {
                        this.#host.flash(res.message);
                    }
                } catch (error) {
                    const uncertain = error instanceof ApiError && error.status === 0;

                    if (!uncertain) {
                        this.#host.composer.clearRequestId(draftKey, requestId);
                    }

                    this.#host.composer.recoverDraft(draftKey, { text: rawInput }, sentRevision);
                    this.#host.flash(
                        uncertain
                            ? `/${command.name}: outcome unknown (send again to retry safely)`
                            : `/${command.name}: ${(error as Error).message}`,
                    );
                } finally {
                    this.#host.composer.setSending(draftKey, false);
                }

                return;
            }

            switch (command.name) {
                case "model":
                    if (arg === "") {
                        launchers.openModelPicker();
                    } else {
                        const found = matchModelQuery(state.models, arg);

                        if (found.length === 1) {
                            await launchers.applyModel(
                                session,
                                found[0]!,
                                view?.agent?.thinkingLevel ?? "off",
                            );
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
                    if (arg === "") {
                        launchers.openAttachPrompt();
                    } else {
                        await launchers.attachLocalFile(arg);
                    }

                    break;

                case "queue":
                    launchers.openQueueOverlay();
                    break;

                case "stop":
                    await this.stopRun();
                    break;

                case "copy": {
                    const rows = this.#host.getTranscriptRows();
                    const last = [...rows].reverse().find((row) => row.kind === "assistant");

                    if (last === undefined) {
                        this.#host.flash("Pi has not replied yet.");
                    } else {
                        this.copyRow(last);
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

                case "help":
                    launchers.openHelp();
                    break;

                default:
                    this.#host.flash(`Unknown command /${command.name}`);
                    break;
            }
        } catch (error) {
            if (command.source === "extension") {
                this.#host.composer.recoverDraft(draftKey, { text: rawInput }, sentRevision);
            }

            this.#host.flash(`/${command.name}: ${(error as Error).message}`);
        }
    }

    async stopRun(): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        try {
            await this.#host.live.client.stop(session);
            this.#host.flash("Stopping…");
        } catch (error) {
            this.#host.flash(`Cannot stop: ${(error as Error).message}`);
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

        this.#answering.add(approval.id);
        this.#host.setApprovalPending(approval.id);
        this.#host.requestRender();

        try {
            await this.#host.live.client.answer(approval.id, allow, values);
            this.#host.flash(formatApprovalFlash(approval, allow));
            this.#host.focusComposer();
        } catch (error) {
            this.#host.flash((error as Error).message);
        } finally {
            this.#answering.delete(approval.id);
            this.#host.setApprovalPending(undefined);
            this.#host.updateFooter();
            this.#host.requestRender();
        }
    }
}
