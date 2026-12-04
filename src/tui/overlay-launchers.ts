/**
 * Modal overlay launchers and session/queue/attachment mutation handlers for pocket-tui:
 * Help, New session, Rename, Archive confirm, Model picker, Queue manager, Attach local file, Subagents, and
 * Background tasks overlays.
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { BackgroundOverlay } from "./background-overlay.ts";
import type { Composer } from "./composer.ts";
import { DetailOverlay } from "./detail-overlay.ts";
import { FindOverlay } from "./find-overlay.ts";
import { shortModelName } from "./format.ts";
import { helpBindings, type KeyContext, type KeyOverrides } from "./keys.ts";
import { type ActionMenuItem, ActionMenuOverlay } from "./list-view.ts";
import type { Live, ModelSummary, SessionSummary } from "./live.ts";
import { ModelPickerOverlay } from "./model-picker.ts";
import { NewSessionOverlay } from "./new-session.ts";
import {
    AttachOverlay,
    ConfirmOverlay,
    HelpOverlay,
    InputOverlay,
    type OverlayManager,
} from "./overlays.ts";
import { type QueueEntry, QueueOverlay } from "./queue-overlay.ts";
import { sanitizeLine } from "./sanitize.ts";
import { readLocalFileBounded, resolveLocalAttachPath } from "./session-controller.ts";
import type { Row, SubagentSummary } from "./state.ts";
import { SubagentsOverlay, SubagentTranscriptOverlay } from "./subagents-overlay.ts";

export interface OverlayHost {
    readonly live: Live;
    readonly overlays: OverlayManager;
    readonly composer: Composer;
    /** Local working directory where pocket-tui was launched (finding 21: never use remote server cwd). */
    readonly localCwd: string;
    readonly keyOverrides?: KeyOverrides;
    getHelpContext?(): KeyContext;
    draftKey(sessionId: number): string;
    focusComposer(): void;
    openSession(id: number): void;
    getTerminalRows(): number;
    getTranscriptRows(): readonly Row[];
    getRowByKey(key: string): Row | undefined;
    jumpToRow(row: Row): void;
    fetchFullIfNeeded(row: Row): Promise<{ fetched: boolean; error?: string }>;
    copyRow(row: Row): void;
    flash(message: string): void;
    requestRender(): void;
}

/** Opens modal overlays and performs their backing server mutations. */
export class OverlayLaunchers {
    readonly #host: OverlayHost;

    constructor(host: OverlayHost) {
        this.#host = host;
    }

    #listMaxHeight(chrome = 6): () => number {
        return () => Math.max(4, Math.floor(this.#host.getTerminalRows() * 0.82) - chrome);
    }

    openActionMenu(title: string, items: readonly ActionMenuItem[]): void {
        if (this.#host.overlays.open || items.length === 0) {
            return;
        }

        const overlay = new ActionMenuOverlay({
            title,
            items,
            onClose: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            maxHeight: this.#listMaxHeight(5),
        });

        this.#host.overlays.show(overlay, { width: "80%", minWidth: 34, maxHeight: "82%" });
    }

    openDetailOverlay(row: Row): void {
        if (this.#host.overlays.open) {
            return;
        }

        const overlay = new DetailOverlay({
            row,
            getRow: () => this.#host.getRowByKey(row.key),
            fetchFull: (target) => this.#host.fetchFullIfNeeded(target),
            onCopy: (target) => this.#host.copyRow(target),
            onClose: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            maxHeight: this.#listMaxHeight(5),
        });

        this.#host.overlays.show(overlay, { width: "92%", minWidth: 34, maxHeight: "88%" });
    }

    openFindOverlay(initialQuery?: string): void {
        if (this.#host.overlays.open) {
            return;
        }

        const overlay = new FindOverlay({
            getRows: () => this.#host.getTranscriptRows(),
            ...(initialQuery === undefined ? {} : { initialQuery }),
            onJump: (row) => {
                this.#host.overlays.closeTop();
                this.#host.jumpToRow(row);
            },
            onClose: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            onSelectionVanished: () =>
                this.#host.flash("Matches changed; press again to jump to the highlighted match."),
            maxHeight: this.#listMaxHeight(6),
        });

        this.#host.overlays.show(overlay, { width: "86%", minWidth: 34, maxHeight: "82%" });
    }

    openHelp(): void {
        if (this.#host.overlays.open) {
            return;
        }

        const help = new HelpOverlay(
            () => this.#host.overlays.closeTop(),
            helpBindings(undefined, this.#host.keyOverrides),
            () => Math.max(6, Math.floor(this.#host.getTerminalRows() * 0.82) - 4),
            this.#host.getHelpContext?.(),
        );

        this.#host.overlays.show(help, { width: "84%", minWidth: 36, maxHeight: "82%" });
    }

    openNewSession(): void {
        if (this.#host.overlays.open) {
            return;
        }

        const state = this.#host.live.state;
        const initialCwd = state.view?.agent?.cwd ?? state.view?.cwd ?? state.server?.defaultCwd;
        const recent = [...new Set(state.sessions.map((session) => session.cwd))].slice(0, 8);
        const overlay = new NewSessionOverlay({
            client: this.#host.live.client,
            favorites: state.folderFavorites,
            recent,
            ...(initialCwd === undefined ? {} : { initialCwd }),
            ...(state.server?.home === undefined ? {} : { home: state.server.home }),
            onCreate: (cwd, worktree) => {
                this.#host.overlays.closeTop();
                void this.createSession(cwd, worktree);
            },
            onCancel: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            maxHeight: this.#listMaxHeight(8),
        });

        this.#host.overlays.show(overlay, { width: "84%", minWidth: 36, maxHeight: "82%" });
    }

    async createSession(cwd: string, worktree: boolean): Promise<void> {
        try {
            const created = await this.#host.live.client.createSession({
                cwd,
                ...(worktree ? { worktree: true } : {}),
            });

            this.#host.openSession(created.id);
        } catch (error) {
            this.#host.flash(`Could not create session: ${(error as Error).message}`);
        }
    }

    openRenameSession(session: SessionSummary): void {
        if (this.#host.overlays.open) {
            return;
        }

        const overlay = new InputOverlay({
            title: `Rename #${session.id}`,
            // Finding 1: sanitize server-provided session titles before populating the editable Input buffer.
            initialValue: sanitizeLine(session.title ?? ""),
            placeholder: "Session title",
            onSubmit: (value) => {
                this.#host.overlays.closeTop();
                const title = value.trim();

                if (title !== "") {
                    void this.renameSession(session.id, title);
                }
            },
            onCancel: () => this.#host.overlays.closeTop(),
        });

        this.#host.overlays.show(overlay, { width: "76%", minWidth: 34 });
    }

    async renameSession(id: number, title: string): Promise<void> {
        try {
            await this.#host.live.client.updateSession(id, { title });
            this.#host.flash(`Renamed #${id}.`);
        } catch (error) {
            this.#host.flash(`Could not rename: ${(error as Error).message}`);
        }
    }

    openArchiveConfirm(session: SessionSummary): void {
        if (this.#host.overlays.open) {
            return;
        }

        const archive = session.archived !== true;
        const name = session.title ?? `Session #${session.id}`;
        const overlay = new ConfirmOverlay(
            archive ? "Archive session?" : "Restore session?",
            `${archive ? "Archive" : "Unarchive"} #${session.id} "${name}"?`,
            (confirmed) => {
                this.#host.overlays.closeTop();

                if (confirmed) {
                    void this.#setArchived(session.id, archive);
                }
            },
        );

        this.#host.overlays.show(overlay, { width: "72%", minWidth: 34 });
    }

    async #setArchived(id: number, archived: boolean): Promise<void> {
        try {
            await this.#host.live.client.updateSession(id, { archived });
            this.#host.flash(archived ? `Archived #${id}.` : `Restored #${id}.`);
        } catch (error) {
            this.#host.flash(`Could not update session: ${(error as Error).message}`);
        }
    }

    openModelPicker(initialQuery?: string): void {
        if (this.#host.overlays.open) {
            return;
        }

        const state = this.#host.live.state;
        const session = state.session;

        if (session === undefined) {
            return;
        }

        const overlay = new ModelPickerOverlay({
            models: state.models,
            currentModel: state.view?.agent?.model ?? null,
            currentThinking: state.view?.agent?.thinkingLevel ?? "off",
            ...(initialQuery === undefined ? {} : { initialQuery }),
            onSelect: (model, thinkingLevel) => {
                this.#host.overlays.closeTop();
                void this.applyModel(session, model, thinkingLevel);
            },
            onCancel: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            maxHeight: this.#listMaxHeight(8),
        });

        this.#host.overlays.show(overlay, { width: "84%", minWidth: 36, maxHeight: "82%" });
    }

    async applyModel(session: number, model: ModelSummary, thinkingLevel?: string): Promise<void> {
        try {
            // Finding 31: omit thinkingLevel unless explicitly changed so the server preserves its remembered level.
            await this.#host.live.client.configure(session, {
                model: { provider: model.provider, modelId: model.id },
                ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
            });
            this.#host.flash(
                thinkingLevel === undefined
                    ? `Model: ${shortModelName(model.name)}`
                    : `Model: ${shortModelName(model.name)} (thinking: ${thinkingLevel})`,
            );
        } catch (error) {
            this.#host.flash(`Could not switch model: ${(error as Error).message}`);
        }
    }

    openQueueOverlay(): void {
        if (this.#host.overlays.open) {
            return;
        }

        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const getEntries = (): QueueEntry[] => {
            const view = this.#host.live.state.view;

            if (view === undefined) {
                return [];
            }

            return [
                ...view.inbox.map((item): QueueEntry => ({ kind: "queued", item })),
                ...view.held.map((item): QueueEntry => ({ kind: "held", item })),
            ];
        };

        const overlay = new QueueOverlay(getEntries, {
            onEditQueued: (item) => {
                this.#host.overlays.closeTop();
                void this.#editQueued(session, item.id);
            },
            onWithdrawQueued: (item) => {
                void this.#queueAction(
                    () => this.#host.live.client.withdrawQueued(session, item.id),
                    "Withdrawn from queue.",
                );
            },
            onMoveQueued: (item, nextMode) => {
                void this.#queueAction(
                    () => this.#host.live.client.moveQueued(session, item.id, nextMode),
                    `Moved to ${nextMode === "steer" ? "steer" : "follow-up"}.`,
                );
            },
            onEditHeld: (item) => {
                this.#host.overlays.closeTop();
                void this.#editHeld(session, item.key);
            },
            onDropHeld: (item) => {
                void this.#queueAction(
                    () => this.#host.live.client.heldAction(session, "drop", item.key),
                    "Dropped held message.",
                );
            },
            onSendAllHeld: () => {
                this.#host.overlays.closeTop();
                void this.#sendAllHeld(session);
            },
            onClose: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            onSelectionVanished: () =>
                this.#host.flash("Queue changed; press again to act on the highlighted message."),
            maxHeight: this.#listMaxHeight(6),
        });

        this.#host.overlays.show(overlay, { width: "84%", minWidth: 36, maxHeight: "75%" });
    }

    async #queueAction(work: () => Promise<unknown>, okMessage: string): Promise<void> {
        try {
            await work();
            this.#host.flash(okMessage);
        } catch (error) {
            this.#host.flash((error as Error).message);
        }

        this.#host.requestRender();
    }

    async #editQueued(session: number, submissionId: number): Promise<void> {
        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));
        const revision = this.#host.composer.slotRevision(slot);

        try {
            const edited = await this.#host.live.client.editQueued(session, submissionId);

            if (!this.#host.composer.isSlotAlive(slot)) {
                return;
            }

            const outcome = this.#host.composer.applyQueuedEdit(
                slot,
                {
                    text: edited.text,
                    attachments: edited.attachments ?? [],
                },
                revision,
            );

            if (this.#host.live.state.session === session) {
                this.#host.focusComposer();
                this.#host.flash(
                    outcome === "stashed-previous"
                        ? "Loaded queued message; previous draft saved aside (/restore-draft)."
                        : outcome === "stashed-incoming"
                          ? "Kept your newer typing; queued message saved aside (/restore-draft)."
                          : "Moved queued message into composer.",
                );
            }
        } catch (error) {
            this.#host.flash((error as Error).message);
        }

        this.#host.requestRender();
    }

    async #editHeld(session: number, key: string): Promise<void> {
        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));
        const revision = this.#host.composer.slotRevision(slot);

        try {
            const edited = await this.#host.live.client.heldAction(session, "edit", key);

            if (!this.#host.composer.isSlotAlive(slot)) {
                return;
            }

            const outcome = this.#host.composer.applyQueuedEdit(
                slot,
                {
                    text: edited.text ?? "",
                    attachments: edited.attachments ?? [],
                },
                revision,
            );

            if (this.#host.live.state.session === session) {
                this.#host.focusComposer();
                this.#host.flash(
                    outcome === "stashed-previous"
                        ? "Loaded held message; previous draft saved aside (/restore-draft)."
                        : outcome === "stashed-incoming"
                          ? "Kept your newer typing; held message saved aside (/restore-draft)."
                          : "Moved held message into composer.",
                );
            }
        } catch (error) {
            this.#host.flash((error as Error).message);
        }

        this.#host.requestRender();
    }

    async #sendAllHeld(session: number): Promise<void> {
        try {
            const res = await this.#host.live.client.heldAction(session, "send");

            this.#host.flash(`Sent ${res.sent ?? 0} held message(s).`);
        } catch (error) {
            this.#host.flash((error as Error).message);
        }

        this.#host.requestRender();
    }

    openAttachPrompt(initialValue?: string): void {
        if (this.#host.overlays.open || this.#host.live.state.session === undefined) {
            return;
        }

        const view = this.#host.live.state.view;
        const serverCwd = view?.agent?.cwd ?? view?.cwd;
        const serverHome = this.#host.live.state.server?.home;
        const overlay = new AttachOverlay({
            localCwd: this.#host.localCwd,
            ...(serverCwd === undefined ? {} : { serverCwd }),
            ...(serverHome === undefined ? {} : { serverHome }),
            ...(initialValue === undefined ? {} : { initialValue }),
            onSubmit: (resolvedPath) => {
                this.#host.overlays.closeTop();
                void this.attachLocalFile(resolvedPath, { alreadyResolved: true });
            },
            onCancel: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
        });

        this.#host.overlays.show(overlay, { width: "84%", minWidth: 34 });
    }

    async attachLocalFile(
        rawPath: string,
        options: { alreadyResolved?: boolean; maxBytes?: number } = {},
    ): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));
        // Finding 21: resolve relative local paths against the local launch directory, never the server workspace.
        const fullPath =
            options.alreadyResolved === true
                ? rawPath
                : resolveLocalAttachPath(rawPath, this.#host.localCwd);
        const name = basename(fullPath) || "attachment";
        const uploadId = randomUUID();
        const abort = new AbortController();

        this.#host.composer.addPendingUploadToSlot(slot, {
            id: uploadId,
            name,
            resolvedPath: fullPath,
            abort: () => abort.abort(),
        });
        this.#host.flash(`Uploading ${fullPath}…`);
        this.#host.requestRender();

        try {
            const bytes = await readLocalFileBounded(fullPath, {
                ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
                signal: abort.signal,
            });
            const uploaded = await this.#host.live.client.uploadFile(
                session,
                name,
                bytes,
                "application/octet-stream",
                abort.signal,
            );

            if (!abort.signal.aborted && this.#host.composer.isSlotAlive(slot)) {
                this.#host.composer.addAttachmentToSlot(slot, uploaded);
                this.#host.flash(
                    this.#host.live.state.session === session
                        ? `Attached ${uploaded.name} (${fullPath}).`
                        : `Attached ${uploaded.name} to #${session}.`,
                );
            }
        } catch (error) {
            if (!this.#host.composer.isSlotAlive(slot)) {
                return;
            }

            if ((error as Error).name === "AbortError" || abort.signal.aborted) {
                this.#host.flash(`Cancelled upload of ${name}.`);
            } else {
                this.#host.flash(`Could not attach file: ${(error as Error).message}`);
            }
        } finally {
            this.#host.composer.removePendingUploadFromSlot(slot, uploadId);
            this.#host.requestRender();
        }
    }

    openSubagentsOverlay(): void {
        if (this.#host.overlays.open || this.#host.live.state.view === undefined) {
            return;
        }

        const overlay = new SubagentsOverlay({
            getSubagents: () => this.#host.live.state.view?.subagents ?? [],
            onOpen: (agent) => this.#openSubagentTranscript(agent),
            onOpenSession: (agent) => {
                this.#host.overlays.closeAll();
                this.#host.openSession(agent.conversationId);
            },
            onClose: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            onSelectionVanished: () =>
                this.#host.flash("Subagents changed; press again to act on the highlighted agent."),
            maxHeight: this.#listMaxHeight(6),
        });

        this.#host.overlays.show(overlay, { width: "86%", minWidth: 36, maxHeight: "82%" });
    }

    #openSubagentTranscript(agent: SubagentSummary): void {
        const viewer = new SubagentTranscriptOverlay({
            client: this.#host.live.client,
            agent,
            onOpenSession: () => {
                this.#host.overlays.closeAll();
                this.#host.openSession(agent.conversationId);
            },
            onClose: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            maxHeight: this.#listMaxHeight(6),
        });

        this.#host.overlays.show(viewer, { width: "92%", minWidth: 36, maxHeight: "88%" }, () =>
            viewer.dispose(),
        );
    }

    openBackgroundOverlay(): void {
        const session = this.#host.live.state.session;

        if (this.#host.overlays.open || session === undefined) {
            return;
        }

        const overlay = new BackgroundOverlay({
            client: this.#host.live.client,
            session,
            onClose: () => this.#host.overlays.closeTop(),
            onRender: () => this.#host.requestRender(),
            onFlash: (msg) => this.#host.flash(msg),
            maxHeight: this.#listMaxHeight(6),
        });

        this.#host.overlays.show(overlay, { width: "86%", minWidth: 36, maxHeight: "82%" });
    }
}
