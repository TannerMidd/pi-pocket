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
import type { Scope, ScopeResult } from "./scope.ts";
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
        const { live } = this.#host;
        const opts = { cwd, ...(worktree ? { worktree: true } : {}) };
        const res = await live.scope.call((s) => live.client.createSession(opts, s));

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

    async #flash<T>(
        pending: Promise<ScopeResult<T> | undefined>,
        okMessage: string | ((value: T) => string),
        errPrefix = "",
    ): Promise<void> {
        const res = await pending;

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

    renameSession(id: number, title: string): Promise<void> {
        const { live } = this.#host;

        return this.#flash(
            live.scope.call((s) => live.client.updateSession(id, { title }, s)),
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

    #setArchived(id: number, archived: boolean): Promise<void> {
        const { live } = this.#host;

        return this.#flash(
            live.scope.call((s) => live.client.updateSession(id, { archived }, s)),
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
                    onCancel: this.#close,
                    onRender: this.#render,
                    maxHeight: this.#listMaxHeight(8),
                }),
            { width: "84%", minWidth: 36, maxHeight: "82%" },
        );
    }

    applyModel(session: number, model: ModelSummary, thinkingLevel?: string): Promise<void> {
        const { live } = this.#host;
        const patch = {
            model: { provider: model.provider, modelId: model.id },
            ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        };

        return this.#flash(
            live.scope.call((s) => live.client.configure(session, patch, s)),
            thinkingLevel === undefined
                ? `Model: ${shortModelName(model.name)}`
                : `Model: ${shortModelName(model.name)} (thinking: ${thinkingLevel})`,
            "Could not switch model: ",
        );
    }

    openQueueOverlay(): void {
        const { live } = this.#host;
        const session = live.state.session;

        if (session === undefined) {
            return;
        }

        const getEntries = (): QueueEntry[] => {
            const view = live.state.view;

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
                            live.client.editQueued(session, item.id, s),
                        );
                    },
                    onWithdrawQueued: (item) =>
                        void this.#flash(
                            live.scope.call((s) => live.client.withdrawQueued(session, item.id, s)),
                            "Withdrawn from queue.",
                        ),
                    onMoveQueued: (item, nextMode) =>
                        void this.#flash(
                            live.scope.call((s) =>
                                live.client.moveQueued(session, item.id, nextMode, s),
                            ),
                            `Moved to ${nextMode === "steer" ? "steer" : "follow-up"}.`,
                        ),
                    onEditHeld: (item) => {
                        this.#close();
                        void this.#editPending(session, "held", (s) =>
                            live.client.heldAction(session, "edit", item.key, s),
                        );
                    },
                    onDropHeld: (item) =>
                        void this.#flash(
                            live.scope.call((s) =>
                                live.client.heldAction(session, "drop", item.key, s),
                            ),
                            "Dropped held message.",
                        ),
                    onSendAllHeld: () => {
                        this.#close();
                        void this.#flash(
                            live.scope.call((s) =>
                                live.client.heldAction(session, "send", undefined, s),
                            ),
                            (v) => `Sent ${v.sent ?? 0} held message(s).`,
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
        const { live, composer } = this.#host;
        const slot = composer.slotFor(this.#host.draftKey(session));
        const revision = slot.revision;

        await live.request(fetch, {
            apply: (res) =>
                res.ok
                    ? composer.applyQueuedEdit(
                          slot,
                          { text: res.value.text ?? "", attachments: res.value.attachments ?? [] },
                          revision,
                      )
                    : undefined,
            feedback: (res, outcome) => {
                if (!res.ok) {
                    this.#host.flash((res.error as Error).message);
                    this.#render();

                    return;
                }

                this.#host.focusComposer();
                this.#host.flash(
                    outcome === "stashed-previous"
                        ? `Loaded ${label} message; previous draft saved aside (/restore-draft).`
                        : outcome === "stashed-incoming"
                          ? `Kept your newer typing; ${label} message saved aside (/restore-draft).`
                          : `Moved ${label} message into composer.`,
                );
                this.#render();
            },
        });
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
        const { live, composer } = this.#host;
        const session = live.state.session;

        if (session === undefined) {
            return;
        }

        const uploadScope = live.authScope.child();
        const slot = composer.slotFor(this.#host.draftKey(session));
        const draftId = slot.draftId;
        const name = basename(fullPath) || "attachment";
        const uploadId = randomUUID();

        composer.addPendingUploadToDraft(slot, draftId, {
            id: uploadId,
            name,
            resolvedPath: fullPath,
            abort: () => uploadScope.close(),
        });
        this.#host.flash(`Uploading ${fullPath}…`);
        this.#render();

        await live.request(
            (signal) =>
                readLocalFileBounded(fullPath, {
                    ...(maxBytes === undefined ? {} : { maxBytes }),
                    signal,
                }).then((bytes) =>
                    live.client.uploadFile(
                        session,
                        name,
                        bytes,
                        "application/octet-stream",
                        signal,
                    ),
                ),
            {
                scope: uploadScope,
                apply: (res) => {
                    composer.removePendingUploadFromSlot(slot, uploadId);

                    return res.ok
                        ? composer.addAttachmentToDraft(slot, draftId, res.value)
                        : undefined;
                },
                feedback: (res, placed) => {
                    if (!res.ok) {
                        if (slot.draftId === draftId) {
                            this.#host.flash(
                                `Could not attach file: ${(res.error as Error).message}`,
                            );
                        }
                    } else if (placed === "active") {
                        this.#host.flash(`Attached ${res.value.name} (${fullPath}).`);
                    }
                },
                finally: this.#render,
            },
        );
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
                    onClose: this.#close,
                    onRender: this.#render,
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
                onClose: this.#close,
                onRender: this.#render,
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
                    onClose: this.#close,
                    onRender: this.#render,
                    onFlash: (msg) => this.#host.flash(msg),
                    maxHeight: this.#listMaxHeight(6),
                }),
            { width: "86%", minWidth: 36, maxHeight: "82%" },
            true,
        );
    }
}
