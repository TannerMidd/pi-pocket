/**
 * Modal overlay launchers and session/queue/attachment mutation handlers for pocket-tui:
 * Help, New session, Rename, Archive confirm, Model picker, Queue manager, Attach local file, Subagents, and
 * Background tasks overlays.
 */
import { type Component, type OverlayOptions } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { BackgroundOverlay } from "./background-overlay.ts";
import type { UploadedAttachment } from "./client.ts";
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
import type { Scope } from "./scope.ts";
import { readLocalFileBounded } from "./session-controller.ts";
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
    readonly #close = () => this.#host.overlays.closeTop();
    readonly #render = () => this.#host.requestRender();

    constructor(host: OverlayHost) {
        this.#host = host;
    }

    #listMaxHeight(chrome = 6): () => number {
        return () => Math.max(4, Math.floor(this.#host.getTerminalRows() * 0.82) - chrome);
    }

    #open(build: (scope: Scope) => Component, options: OverlayOptions, child = false): void {
        if (this.#host.overlays.open) {
            return;
        }

        const scope = child ? this.#host.live.scope.child() : this.#host.live.scope;

        this.#host.overlays.show(
            build(scope),
            options,
            child ? () => scope.close() : undefined,
            scope,
        );
    }

    openActionMenu(title: string, items: readonly ActionMenuItem[]): void {
        if (items.length === 0) {
            return;
        }

        this.#open(
            () =>
                new ActionMenuOverlay({
                    title,
                    items,
                    onClose: this.#close,
                    onRender: this.#render,
                    maxHeight: this.#listMaxHeight(5),
                }),
            { width: "80%", minWidth: 34, maxHeight: "82%" },
        );
    }

    openDetailOverlay(row: Row): void {
        this.#open(
            (scope) =>
                new DetailOverlay({
                    row,
                    scope,
                    getRow: () => this.#host.getRowByKey(row.key),
                    fetchFull: (target) => this.#host.fetchFullIfNeeded(target),
                    onCopy: (target) => this.#host.copyRow(target),
                    onClose: this.#close,
                    onRender: this.#render,
                    maxHeight: this.#listMaxHeight(5),
                }),
            { width: "92%", minWidth: 34, maxHeight: "88%" },
            true,
        );
    }

    openFindOverlay(initialQuery?: string): void {
        this.#open(
            () =>
                new FindOverlay({
                    getRows: () => this.#host.getTranscriptRows(),
                    ...(initialQuery === undefined ? {} : { initialQuery }),
                    onJump: (row) => {
                        this.#close();
                        this.#host.jumpToRow(row);
                    },
                    onClose: this.#close,
                    onRender: this.#render,
                    onSelectionVanished: () =>
                        this.#host.flash(
                            "Matches changed; press again to jump to the highlighted match.",
                        ),
                    maxHeight: this.#listMaxHeight(6),
                }),
            { width: "86%", minWidth: 34, maxHeight: "82%" },
        );
    }

    openHelp(): void {
        this.#open(
            () =>
                new HelpOverlay(
                    this.#close,
                    helpBindings(undefined, this.#host.keyOverrides),
                    () => Math.max(6, Math.floor(this.#host.getTerminalRows() * 0.82) - 4),
                    this.#host.getHelpContext?.(),
                ),
            { width: "84%", minWidth: 36, maxHeight: "82%" },
        );
    }

    openNewSession(): void {
        this.#open(
            (scope) => {
                const state = this.#host.live.state;
                const initialCwd =
                    state.view?.agent?.cwd ?? state.view?.cwd ?? state.server?.defaultCwd;
                const recent = [...new Set(state.sessions.map((s) => s.cwd))].slice(0, 8);

                return new NewSessionOverlay({
                    client: this.#host.live.client,
                    scope,
                    favorites: state.folderFavorites,
                    recent,
                    ...(initialCwd === undefined ? {} : { initialCwd }),
                    ...(state.server?.home === undefined ? {} : { home: state.server.home }),
                    onCreate: (cwd, worktree) => {
                        this.#close();
                        void this.createSession(cwd, worktree);
                    },
                    onCancel: this.#close,
                    onRender: this.#render,
                    maxHeight: this.#listMaxHeight(8),
                });
            },
            { width: "84%", minWidth: 36, maxHeight: "82%" },
            true,
        );
    }

    async createSession(cwd: string, worktree: boolean): Promise<void> {
        const scope = this.#host.live.scope;
        const res = await scope.run(
            this.#host.live.client.createSession(
                { cwd, ...(worktree ? { worktree: true } : {}) },
                scope.signal,
            ),
        );

        if (res === undefined) {
            return;
        }

        if (res.ok) {
            this.#host.openSession(res.value.id);
        } else {
            this.#host.flash(`Could not create session: ${(res.error as Error).message}`);
        }
    }

    openRenameSession(session: SessionSummary): void {
        this.#open(
            () =>
                new InputOverlay({
                    title: `Rename #${session.id}`,
                    initialValue: sanitizeLine(session.title ?? ""),
                    placeholder: "Session title",
                    onSubmit: (value) => {
                        this.#close();
                        const title = value.trim();

                        if (title !== "") {
                            void this.renameSession(session.id, title);
                        }
                    },
                    onCancel: this.#close,
                }),
            { width: "76%", minWidth: 34 },
        );
    }

    async #scopedFlash<T>(
        work: (signal: AbortSignal) => Promise<T>,
        okMessage: string | ((value: T) => string),
        errPrefix = "",
    ): Promise<void> {
        const scope = this.#host.live.scope;
        const res = await scope.run(work(scope.signal));

        if (res === undefined) {
            return;
        }

        this.#host.flash(
            res.ok
                ? typeof okMessage === "function"
                    ? okMessage(res.value)
                    : okMessage
                : `${errPrefix}${(res.error as Error).message}`,
        );
        this.#render();
    }

    async renameSession(id: number, title: string): Promise<void> {
        await this.#scopedFlash(
            (signal) => this.#host.live.client.updateSession(id, { title }, signal),
            `Renamed #${id}.`,
            "Could not rename: ",
        );
    }

    openArchiveConfirm(session: SessionSummary): void {
        const archive = session.archived !== true;
        const name = session.title ?? `Session #${session.id}`;

        this.#open(
            () =>
                new ConfirmOverlay(
                    archive ? "Archive session?" : "Restore session?",
                    `${archive ? "Archive" : "Unarchive"} #${session.id} "${name}"?`,
                    (confirmed) => {
                        this.#host.overlays.closeTop();

                        if (confirmed) {
                            void this.#setArchived(session.id, archive);
                        }
                    },
                ),
            { width: "72%", minWidth: 34 },
        );
    }

    async #setArchived(id: number, archived: boolean): Promise<void> {
        await this.#scopedFlash(
            (signal) => this.#host.live.client.updateSession(id, { archived }, signal),
            archived ? `Archived #${id}.` : `Restored #${id}.`,
            "Could not update session: ",
        );
    }

    openModelPicker(initialQuery?: string): void {
        const state = this.#host.live.state;
        const session = state.session;

        if (session === undefined) {
            return;
        }

        this.#open(
            () =>
                new ModelPickerOverlay({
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
                }),
            { width: "84%", minWidth: 36, maxHeight: "82%" },
        );
    }

    async applyModel(session: number, model: ModelSummary, thinkingLevel?: string): Promise<void> {
        await this.#scopedFlash(
            (signal) =>
                // Finding 31: omit thinkingLevel unless explicitly changed so the server preserves its remembered level.
                this.#host.live.client.configure(
                    session,
                    {
                        model: { provider: model.provider, modelId: model.id },
                        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
                    },
                    signal,
                ),
            thinkingLevel === undefined
                ? `Model: ${shortModelName(model.name)}`
                : `Model: ${shortModelName(model.name)} (thinking: ${thinkingLevel})`,
            "Could not switch model: ",
        );
    }

    openQueueOverlay(): void {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const getEntries = (): QueueEntry[] => {
            const view = this.#host.live.state.view;

            return view === undefined
                ? []
                : [
                      ...view.inbox.map((item): QueueEntry => ({ kind: "queued", item })),
                      ...view.held.map((item): QueueEntry => ({ kind: "held", item })),
                  ];
        };

        this.#open(
            () =>
                new QueueOverlay(getEntries, {
                    onEditQueued: (item) => {
                        this.#close();
                        void this.#editPending(session, "queued", (s) =>
                            this.#host.live.client.editQueued(session, item.id, s),
                        );
                    },
                    onWithdrawQueued: (item) =>
                        void this.#scopedFlash(
                            (s) => this.#host.live.client.withdrawQueued(session, item.id, s),
                            "Withdrawn from queue.",
                        ),
                    onMoveQueued: (item, nextMode) =>
                        void this.#scopedFlash(
                            (s) => this.#host.live.client.moveQueued(session, item.id, nextMode, s),
                            `Moved to ${nextMode === "steer" ? "steer" : "follow-up"}.`,
                        ),
                    onEditHeld: (item) => {
                        this.#close();
                        void this.#editPending(session, "held", (s) =>
                            this.#host.live.client.heldAction(session, "edit", item.key, s),
                        );
                    },
                    onDropHeld: (item) =>
                        void this.#scopedFlash(
                            (s) => this.#host.live.client.heldAction(session, "drop", item.key, s),
                            "Dropped held message.",
                        ),
                    onSendAllHeld: () => {
                        this.#close();
                        void this.#scopedFlash(
                            (s) => this.#host.live.client.heldAction(session, "send", undefined, s),
                            (res) => `Sent ${res.sent ?? 0} held message(s).`,
                        );
                    },
                    onClose: this.#close,
                    onRender: this.#render,
                    onSelectionVanished: () =>
                        this.#host.flash(
                            "Queue changed; press again to act on the highlighted message.",
                        ),
                    maxHeight: this.#listMaxHeight(6),
                }),
            { width: "84%", minWidth: 36, maxHeight: "75%" },
        );
    }

    async #editPending(
        session: number,
        label: "queued" | "held",
        fetch: (
            signal: AbortSignal,
        ) => Promise<{ text?: string; attachments?: readonly UploadedAttachment[] }>,
    ): Promise<void> {
        const authScope = this.#host.live.authScope;
        const uiScope = this.#host.live.scope;
        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));
        const revision = slot.revision;
        const res = await authScope.run(fetch(authScope.signal));

        if (res === undefined) {
            return;
        }

        if (!res.ok) {
            if (uiScope.alive) {
                this.#host.flash((res.error as Error).message);
                this.#host.requestRender();
            }

            return;
        }

        const outcome = this.#host.composer.applyQueuedEdit(
            slot,
            { text: res.value.text ?? "", attachments: res.value.attachments ?? [] },
            revision,
        );

        if (uiScope.alive) {
            this.#host.focusComposer();
            this.#host.flash(
                outcome === "stashed-previous"
                    ? `Loaded ${label} message; previous draft saved aside (/restore-draft).`
                    : outcome === "stashed-incoming"
                      ? `Kept your newer typing; ${label} message saved aside (/restore-draft).`
                      : `Moved ${label} message into composer.`,
            );
            this.#render();
        }
    }

    openAttachPrompt(initialValue?: string): void {
        if (this.#host.live.state.session === undefined) {
            return;
        }

        const view = this.#host.live.state.view;
        const serverCwd = view?.agent?.cwd ?? view?.cwd;
        const serverHome = this.#host.live.state.server?.home;

        this.#open(
            () =>
                new AttachOverlay({
                    localCwd: this.#host.localCwd,
                    ...(serverCwd === undefined ? {} : { serverCwd }),
                    ...(serverHome === undefined ? {} : { serverHome }),
                    ...(initialValue === undefined ? {} : { initialValue }),
                    onSubmit: (resolvedPath) => {
                        this.#close();
                        void this.attachLocalFile(resolvedPath);
                    },
                    onCancel: this.#close,
                    onRender: this.#render,
                }),
            { width: "84%", minWidth: 34 },
        );
    }

    async attachLocalFile(fullPath: string, maxBytes?: number): Promise<void> {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        const authScope = this.#host.live.authScope;
        const uiScope = this.#host.live.scope;
        const uploadScope = authScope.child();
        const slot = this.#host.composer.slotFor(this.#host.draftKey(session));
        const draftId = slot.draftId;
        const name = basename(fullPath) || "attachment";
        const uploadId = randomUUID();

        this.#host.composer.addPendingUploadToDraft(slot, draftId, {
            id: uploadId,
            name,
            resolvedPath: fullPath,
            abort: () => uploadScope.close(),
        });
        this.#host.flash(`Uploading ${fullPath}…`);
        this.#host.requestRender();

        const res = await uploadScope.run(
            readLocalFileBounded(fullPath, {
                ...(maxBytes === undefined ? {} : { maxBytes }),
                signal: uploadScope.signal,
            }).then((bytes) =>
                this.#host.live.client.uploadFile(
                    session,
                    name,
                    bytes,
                    "application/octet-stream",
                    uploadScope.signal,
                ),
            ),
        );

        if (!authScope.alive) {
            return;
        }

        this.#host.composer.removePendingUploadFromSlot(slot, uploadId);

        if (res !== undefined) {
            if (!res.ok) {
                if (uiScope.alive && slot.draftId === draftId) {
                    this.#host.flash(`Could not attach file: ${(res.error as Error).message}`);
                }
            } else if (
                this.#host.composer.addAttachmentToDraft(slot, draftId, res.value) === "active" &&
                uiScope.alive
            ) {
                this.#host.flash(`Attached ${res.value.name} (${fullPath}).`);
            }
        }

        this.#render();
    }

    openSubagentsOverlay(): void {
        if (this.#host.live.state.view === undefined) {
            return;
        }

        this.#open(
            () =>
                new SubagentsOverlay({
                    getSubagents: () => this.#host.live.state.view?.subagents ?? [],
                    onOpen: (agent) => this.#openSubagentTranscript(agent),
                    onOpenSession: (agent) => {
                        this.#host.overlays.closeAll();
                        this.#host.openSession(agent.conversationId);
                    },
                    onClose: () => this.#host.overlays.closeTop(),
                    onRender: () => this.#host.requestRender(),
                    onSelectionVanished: () =>
                        this.#host.flash(
                            "Subagents changed; press again to act on the highlighted agent.",
                        ),
                    maxHeight: this.#listMaxHeight(6),
                }),
            { width: "86%", minWidth: 36, maxHeight: "82%" },
        );
    }

    #openSubagentTranscript(agent: SubagentSummary): void {
        const scope = this.#host.live.scope.child();

        this.#host.overlays.show(
            new SubagentTranscriptOverlay({
                client: this.#host.live.client,
                agent,
                scope,
                onOpenSession: () => {
                    this.#host.overlays.closeAll();
                    this.#host.openSession(agent.conversationId);
                },
                onClose: () => this.#host.overlays.closeTop(),
                onRender: () => this.#host.requestRender(),
                maxHeight: this.#listMaxHeight(6),
            }),
            { width: "92%", minWidth: 36, maxHeight: "88%" },
            () => scope.close(),
            scope,
        );
    }

    openBackgroundOverlay(): void {
        const session = this.#host.live.state.session;

        if (session === undefined) {
            return;
        }

        this.#open(
            (scope) =>
                new BackgroundOverlay({
                    client: this.#host.live.client,
                    session,
                    scope,
                    onClose: () => this.#host.overlays.closeTop(),
                    onRender: () => this.#host.requestRender(),
                    onFlash: (msg) => this.#host.flash(msg),
                    maxHeight: this.#listMaxHeight(6),
                }),
            { width: "86%", minWidth: 36, maxHeight: "82%" },
            true,
        );
    }
}
