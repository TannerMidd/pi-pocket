/**
 * The message composer: per-session multi-line `Editor` (isolating text, undo stack, ↑ history, attachment chips,
 * pending retries, stashed drafts, and send lock across sessions and identity transitions), send-mode strip while Pi
 * runs, queued/held message strip, and `/` + `@` autocomplete.
 */
import { type AutocompleteProvider, Editor, type TUI } from "@earendil-works/pi-tui";
import type { UploadedAttachment } from "./client.ts";
import {
    addAttachmentToDraft,
    addPendingUploadToDraft,
    applyQueuedEditToSlot,
    cancelSlotPendingUploads,
    configureEditorKeybindings,
    disposeSlot,
    type DraftSlotHandle,
    EditorSlot,
    nextDraftId,
    recordFailedOpOnSlot,
    removeLastSlotAttachment,
    removePendingUploadFromDraft,
    restoreStashedDraftOnSlot,
    seedSlotHistory,
    type SessionDraftSlot,
    takeMatchingEditorRetryFromSlot,
} from "./composer-slots.ts";
import {
    buildComposerStripItems,
    buildQueueStripItems,
    type FailedOperation,
    IndentedStrip,
    type PendingUpload,
    type RunningShellBadge,
    SEND_MODES,
    type SendMode,
    type StashedDraft,
} from "./composer-strips.ts";
import { sanitizeMultiline } from "./sanitize.ts";
import type { HeldMessage, Queued } from "./state.ts";
import { theme } from "./theme.ts";

const DEFAULT_DRAFT_KEY = "__default__";

export class Composer {
    readonly editor: EditorSlot;
    readonly queue = new IndentedStrip();
    readonly chips = new IndentedStrip();
    readonly #tui: TUI;
    readonly #onSubmit: (text: string) => void;
    readonly #slots = new Map<string, SessionDraftSlot>();
    #autocompleteProvider: AutocompleteProvider | undefined;
    #activeKey = DEFAULT_DRAFT_KEY;
    #activeSlot: SessionDraftSlot;
    #busy = false;
    #waiting = false;
    #submitAllowed = false;
    #sendModeExplicit = false;
    #runningShells: RunningShellBadge[] = [];
    #suppressRevision = false;
    onStatusChange?: () => void;

    constructor(tui: TUI, onSubmit: (text: string) => void) {
        configureEditorKeybindings();
        this.#tui = tui;
        this.#onSubmit = onSubmit;
        const initial = this.#getOrCreateSlot(DEFAULT_DRAFT_KEY);

        this.#activeSlot = initial;
        this.editor = new EditorSlot(initial.editor);
    }

    #syncSubmitLock(slot: SessionDraftSlot): void {
        slot.editor.disableSubmit = slot.sending || !this.#submitAllowed;
    }

    readonly #setTextQuietly = (slot: SessionDraftSlot, text: string): void => {
        this.#suppressRevision = true;

        try {
            slot.editor.setText(text);
        } finally {
            this.#suppressRevision = false;
        }
    };

    #getOrCreateSlot(key: string): SessionDraftSlot {
        let slot = this.#slots.get(key);

        if (slot !== undefined) {
            return slot;
        }

        const editor = new Editor(this.#tui, {
            borderColor: theme.faint,
            selectList: theme.select,
        });

        if (this.#autocompleteProvider !== undefined) {
            editor.setAutocompleteProvider(this.#autocompleteProvider);
        }

        slot = {
            key,
            disposed: false,
            draftId: nextDraftId(),
            editor,
            attachments: [],
            pendingUploads: [],
            sendMode: "steer",
            sending: false,
            revision: 0,
            seededHistory: false,
            pendingRetries: [],
            stashedDrafts: [],
            editorRetry: undefined,
        };

        this.#syncSubmitLock(slot);

        const capturedSlot = slot;

        editor.onSubmit = (text) => this.#onSubmit(text);

        editor.onChange = (text) => {
            if (capturedSlot.disposed) {
                return;
            }

            if (!this.#suppressRevision) {
                capturedSlot.revision++;

                // Editor.submitValue() emits onChange("") synchronously right before onSubmit(text);
                // keep editorRetry across that empty transition, and clear it on any non-empty user edit.
                if (text !== "") {
                    capturedSlot.editorRetry = undefined;
                }
            }

            // Compare stable slot identity rather than the creation key, so typing indicators survive rekey.
            if (capturedSlot === this.#activeSlot) {
                this.editor.onChange?.(text);
            }
        };

        this.#slots.set(key, slot);

        return slot;
    }

    get #active(): SessionDraftSlot {
        return this.#activeSlot;
    }

    /** Stable handle for the currently active or named session slot (survives `rekeySession`). */
    slotFor(key: string = this.#activeKey): DraftSlotHandle {
        return this.#getOrCreateSlot(key);
    }

    /** Enable or disable editor submission based on authenticated view readiness. */
    setSubmitAllowed(allowed: boolean): void {
        if (this.#submitAllowed === allowed) {
            return;
        }

        this.#submitAllowed = allowed;

        for (const slot of this.#slots.values()) {
            this.#syncSubmitLock(slot);
        }
    }

    /** Switch composer state (editor, undo stack, ↑ history, chips, and send lock) to `key`. */
    selectSession(key: string): void {
        if (this.#activeKey === key && !this.#activeSlot.disposed) {
            this.#syncSubmitLock(this.#activeSlot);

            return;
        }

        this.#activeKey = key;
        const slot = this.#getOrCreateSlot(key);

        this.#activeSlot = slot;
        this.#sendModeExplicit = false;
        this.#syncSubmitLock(slot);
        this.editor.switchTo(slot.editor);
        this.#refreshChips();
    }

    /**
     * Immediately clear all draft slots, attachments, pending uploads, and retries on identity loss or change
     *. Retired slots stay marked `disposed` so in-flight responses can never resurrect prior-user drafts.
     */
    clearAllSlots(): void {
        for (const slot of this.#slots.values()) {
            disposeSlot(slot, this.#setTextQuietly);
        }

        this.#slots.clear();
        this.#activeKey = DEFAULT_DRAFT_KEY;
        const fresh = this.#getOrCreateSlot(DEFAULT_DRAFT_KEY);

        this.#activeSlot = fresh;
        this.#sendModeExplicit = false;
        this.#runningShells = [];
        this.queue.items = [];
        this.editor.switchTo(fresh.editor);
        this.#refreshChips();
    }

    /**
     * Re-key all initial pre-hello anonymous slots in place so drafts typed across sessions before first hello
     * survive login without losing slot identity.
     */
    rekeyPrefix(oldPrefix: string, newPrefix: string): void {
        if (oldPrefix === newPrefix) {
            return;
        }

        for (const [key, slot] of [...this.#slots.entries()]) {
            if (!key.startsWith(oldPrefix) || slot.disposed) {
                continue;
            }

            const nextKey = `${newPrefix}${key.slice(oldPrefix.length)}`;

            if (this.#slots.has(nextKey)) {
                continue;
            }

            this.#slots.delete(key);
            slot.key = nextKey;
            this.#slots.set(nextKey, slot);

            if (this.#activeKey === key || this.#activeSlot === slot) {
                this.#activeKey = nextKey;
                this.#activeSlot = slot;
            }
        }
    }

    setAutocompleteProvider(provider: AutocompleteProvider): void {
        this.#autocompleteProvider = provider;

        for (const slot of this.#slots.values()) {
            slot.editor.setAutocompleteProvider(provider);
        }
    }

    get sendMode(): SendMode {
        return this.#active.sendMode;
    }

    /** Send mode state for the quiet status line (explicitly touched or draft has content). */
    statusModeInfo(): { sendMode: SendMode; hasDraft: boolean; explicit: boolean } {
        const s = this.#active;

        return {
            sendMode: s.sendMode,
            hasDraft: s.editor.getText().trim() !== "" || s.attachments.length > 0,
            explicit: this.#sendModeExplicit,
        };
    }

    cycleSendMode(): SendMode {
        return this.setSendMode(
            SEND_MODES[(SEND_MODES.indexOf(this.#active.sendMode) + 1) % SEND_MODES.length]!,
        );
    }

    setSendMode(mode: SendMode): SendMode {
        if (this.#busy) {
            this.#sendModeExplicit = true;
        }

        return this.setSlotSendMode(this.#active, mode);
    }

    setRunningShells(shells: readonly RunningShellBadge[]): void {
        this.#runningShells = [...shells];
        this.#refreshChips();
    }

    hasPendingUploads(key: string = this.#activeKey): boolean {
        return this.#getOrCreateSlot(key).pendingUploads.length > 0;
    }

    cancelPendingUploads(key: string = this.#activeKey): number {
        const slot = this.#getOrCreateSlot(key);
        const count = cancelSlotPendingUploads(slot);

        if (count > 0) {
            this.#refreshIfActive(slot);
        }

        return count;
    }

    hasSeededHistory(key: string = this.#activeKey): boolean {
        return this.#getOrCreateSlot(key).seededHistory;
    }

    setBusy(busy: boolean): void {
        if (!busy) {
            this.#sendModeExplicit = false;

            if (this.#active.sendMode === "interrupt") {
                this.#active.sendMode = "steer";
            }
        }

        this.#busy = busy;
        this.#refreshChips();
    }

    setWaiting(waiting: boolean): void {
        if (this.#waiting !== waiting) {
            this.#waiting = waiting;
            this.#refreshChips();
        }
    }

    isSending(key: string = this.#activeKey): boolean {
        return this.#getOrCreateSlot(key).sending;
    }

    /** Lock or unlock submission on a stable slot handle (survives rekey without stranding the lock). */
    setSlotSending(handle: DraftSlotHandle, sending: boolean): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        slot.sending = sending;
        this.#syncSubmitLock(slot);
        this.#refreshIfActive(slot);
    }

    setSlotSendMode(handle: DraftSlotHandle, mode: SendMode): SendMode {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return mode;
        }

        slot.sendMode = mode;
        this.#refreshIfActive(slot);

        return mode;
    }

    addToSlotHistory(handle: DraftSlotHandle, text: string): void {
        const slot = handle as SessionDraftSlot;

        if (!slot.disposed) {
            slot.editor.addToHistory(sanitizeMultiline(text));
        }
    }

    addPendingUploadToDraft(
        handle: DraftSlotHandle,
        draftId: string,
        upload: PendingUpload,
    ): boolean {
        const slot = handle as SessionDraftSlot;
        const added = addPendingUploadToDraft(slot, draftId, upload);

        if (added) {
            this.#refreshIfActive(slot);
        }

        return added;
    }

    removePendingUploadFromSlot(handle: DraftSlotHandle, id: string): void {
        const slot = handle as SessionDraftSlot;

        if (removePendingUploadFromDraft(slot, id)) {
            this.#refreshIfActive(slot);
        }
    }

    addAttachmentToDraft(
        handle: DraftSlotHandle,
        draftId: string,
        attachment: UploadedAttachment,
    ): "active" | "stashed" | "dropped" {
        const slot = handle as SessionDraftSlot;
        const placed = addAttachmentToDraft(slot, draftId, attachment);

        if (placed !== "dropped") {
            this.#refreshIfActive(slot);
        }

        return placed;
    }

    setSlotText(handle: DraftSlotHandle, text: string): void {
        const slot = handle as SessionDraftSlot;

        if (!slot.disposed) {
            this.#setTextQuietly(slot, text);
        }
    }

    clearSlotAttachments(handle: DraftSlotHandle): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        slot.draftId = nextDraftId();

        if (slot.attachments.length === 0) {
            return;
        }

        slot.attachments = [];
        this.#refreshIfActive(slot);
    }

    recordFailedOperation(
        handle: DraftSlotHandle,
        op: FailedOperation,
        options: { restoreToEditorIfEmpty?: boolean } = {},
    ): "editor" | "queued" {
        const slot = handle as SessionDraftSlot;
        const result = recordFailedOpOnSlot(
            slot,
            op,
            this.#setTextQuietly,
            options.restoreToEditorIfEmpty ?? true,
        );

        this.#refreshIfActive(slot);

        return result;
    }

    takeMatchingEditorRetry(
        handle: DraftSlotHandle,
        submittedText: string,
        attachments: readonly UploadedAttachment[],
    ): FailedOperation | undefined {
        return takeMatchingEditorRetryFromSlot(
            handle as SessionDraftSlot,
            submittedText,
            attachments,
        );
    }

    pendingRetries(handle: DraftSlotHandle = this.#activeSlot): readonly FailedOperation[] {
        return (handle as SessionDraftSlot).pendingRetries;
    }

    takePendingRetry(handle: DraftSlotHandle = this.#activeSlot): FailedOperation | undefined {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed || slot.pendingRetries.length === 0) {
            return undefined;
        }

        const [first, ...rest] = slot.pendingRetries;

        slot.pendingRetries = rest;
        this.#refreshIfActive(slot);

        return first;
    }

    restorePendingRetry(handle: DraftSlotHandle, op: FailedOperation): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        slot.pendingRetries = [op, ...slot.pendingRetries];
        this.#refreshIfActive(slot);
    }

    dropPendingRetries(handle: DraftSlotHandle = this.#activeSlot): number {
        const slot = handle as SessionDraftSlot;
        const count = slot.pendingRetries.length;

        if (count === 0 && slot.editorRetry === undefined) {
            return 0;
        }

        slot.pendingRetries = [];
        slot.editorRetry = undefined;
        this.#refreshIfActive(slot);

        return count;
    }

    applyQueuedEdit(
        handle: DraftSlotHandle,
        edited: { text: string; attachments: readonly UploadedAttachment[] },
        expectedRevision: number,
    ): "loaded" | "stashed-previous" | "stashed-incoming" {
        const slot = handle as SessionDraftSlot;
        const outcome = applyQueuedEditToSlot(slot, edited, expectedRevision, this.#setTextQuietly);

        this.#refreshIfActive(slot);

        return outcome;
    }

    restoreStashedDraft(handle: DraftSlotHandle = this.#activeSlot): StashedDraft | undefined {
        const slot = handle as SessionDraftSlot;
        const restored = restoreStashedDraftOnSlot(slot, this.#setTextQuietly);

        if (restored !== undefined) {
            this.#refreshIfActive(slot);
        }

        return restored;
    }

    get attachments(): readonly UploadedAttachment[] {
        return this.#active.attachments;
    }

    removeLastAttachment(): UploadedAttachment | undefined {
        const removed = removeLastSlotAttachment(this.#active);

        if (removed !== undefined) {
            this.#refreshChips();
        }

        return removed;
    }

    #refreshIfActive(slot: SessionDraftSlot): void {
        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }
    }

    #refreshChips(): void {
        const slot = this.#active;

        this.chips.items = buildComposerStripItems({
            attachments: slot.attachments,
            busy: this.#busy,
            waiting: this.#waiting,
            sendMode: slot.sendMode,
            sending: slot.sending,
            pendingUploads: slot.pendingUploads,
            pendingRetries: slot.pendingRetries,
            stashedDrafts: slot.stashedDrafts,
            runningShells: this.#runningShells,
        });
        this.onStatusChange?.();
    }

    setQueue(inbox: readonly Queued[], held: readonly HeldMessage[] = []): void {
        this.queue.items = buildQueueStripItems(inbox, held);
    }

    /** Seed ↑ history once per session from the person's earlier messages in that session. */
    seedHistory(key: string, messages: readonly string[]): void {
        seedSlotHistory(this.#getOrCreateSlot(key), messages);
    }

    getText(key: string = this.#activeKey): string {
        return this.#getOrCreateSlot(key).editor.getText();
    }

    setText(text: string, key: string = this.#activeKey): void {
        this.#setTextQuietly(this.#getOrCreateSlot(key), text);
        this.onStatusChange?.();
    }

    isShowingAutocomplete(): boolean {
        return this.#active.editor.isShowingAutocomplete();
    }
}
