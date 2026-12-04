/**
 * The message composer: per-session multi-line `Editor` (isolating text, undo stack, ↑ history, attachment chips,
 * pending retries, stashed drafts, and send lock across sessions and identity transitions), send-mode strip while Pi
 * runs, queued/held message strip, and `/` + `@` autocomplete.
 */
import { type AutocompleteProvider, Editor, type TUI } from "@earendil-works/pi-tui";
import type { UploadedAttachment } from "./client.ts";
import {
    applyQueuedEditToSlot,
    cancelSlotPendingUploads,
    configureEditorKeybindings,
    disposeSlot,
    type DraftSlotHandle,
    EditorSlot,
    recordFailedOpOnSlot,
    removeLastSlotAttachment,
    restoreStashedDraftOnSlot,
    seedSlotHistory,
    type SessionDraftSlot,
    takeMatchingEditorRetryFromSlot,
} from "./composer-slots.ts";
import {
    buildComposerStripItems,
    buildQueueStripItems,
    type ComposerStripItem,
    type FailedOperation,
    formatComposerChips,
    IndentedStrip,
    type PendingUpload,
    type RunningShellBadge,
    SEND_MODES,
    type SendMode,
    type StashedDraft,
    stripSenderPrefix,
} from "./composer-strips.ts";
import { sanitizeMultiline } from "./sanitize.ts";
import type { HeldMessage, Queued } from "./state.ts";
import { theme } from "./theme.ts";

export {
    buildComposerStripItems,
    type ComposerStripItem,
    type DraftSlotHandle,
    EditorSlot,
    type FailedOperation,
    formatComposerChips,
    type PendingUpload,
    type RunningShellBadge,
    type SendMode,
    type StashedDraft,
    stripSenderPrefix,
};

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
    #runningShells: RunningShellBadge[] = [];
    #suppressRevision = false;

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
            editor,
            attachments: [],
            pendingUploads: [],
            sendMode: "steer",
            sendModeRevision: 0,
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

            // Finding 44: compare stable slot identity rather than the creation key, so typing indicators survive rekey.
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

    /** Stable handle for the currently active or named session slot (survives `rekeySession`; finding 38). */
    slotFor(key: string = this.#activeKey): DraftSlotHandle {
        return this.#getOrCreateSlot(key);
    }

    /** False once an identity change cleared and retired `slot` (finding 37). */
    isSlotAlive(slot: DraftSlotHandle): boolean {
        return !(slot as SessionDraftSlot).disposed;
    }

    /** Enable or disable editor submission based on authenticated view readiness (findings 37 & 38). */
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
        this.#syncSubmitLock(slot);
        this.editor.switchTo(slot.editor);
        this.#refreshChips();
    }

    /**
     * Immediately clear all draft slots, attachments, pending uploads, and retries on identity loss or change
     * (finding 37). Retired slots stay marked `disposed` so in-flight responses can never resurrect prior-user drafts.
     */
    clearAllSlots(): void {
        for (const slot of this.#slots.values()) {
            disposeSlot(slot, this.#setTextQuietly);
        }

        this.#slots.clear();
        this.#activeKey = DEFAULT_DRAFT_KEY;
        const fresh = this.#getOrCreateSlot(DEFAULT_DRAFT_KEY);

        this.#activeSlot = fresh;
        this.#runningShells = [];
        this.queue.items = [];
        this.editor.switchTo(fresh.editor);
        this.#refreshChips();
    }

    /**
     * Re-key an initial pre-hello slot in place so edits, typing indicators, and any in-flight operations keep
     * the exact same slot object (findings 38 & 44).
     */
    rekeySession(oldKey: string, newKey: string): void {
        if (oldKey === newKey) {
            return;
        }

        const existingOld = this.#slots.get(oldKey);

        if (existingOld === undefined || this.#slots.has(newKey)) {
            if (this.#activeKey === oldKey) {
                this.selectSession(newKey);
            }

            return;
        }

        this.#slots.delete(oldKey);
        existingOld.key = newKey;
        this.#slots.set(newKey, existingOld);

        if (this.#activeKey === oldKey || this.#activeSlot === existingOld) {
            this.#activeKey = newKey;
            this.#activeSlot = existingOld;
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

    cycleSendMode(): SendMode {
        const slot = this.#active;
        const next = SEND_MODES[(SEND_MODES.indexOf(slot.sendMode) + 1) % SEND_MODES.length]!;

        slot.sendMode = next;
        slot.sendModeRevision++;
        this.#refreshChips();

        return next;
    }

    setSendMode(mode: SendMode): SendMode {
        const slot = this.#active;

        slot.sendMode = mode;
        slot.sendModeRevision++;
        this.#refreshChips();

        return mode;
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
        const slot = this.#active;

        if (!busy && slot.sendMode === "interrupt") {
            slot.sendMode = "steer";
        }

        this.#busy = busy;
        this.#refreshChips();
    }

    /** Track whether a waiting approval/question card is currently displayed (suppresses duplicate mode strip). */
    setWaiting(waiting: boolean): void {
        if (this.#waiting === waiting) {
            return;
        }

        this.#waiting = waiting;
        this.#refreshChips();
    }

    isSending(key: string = this.#activeKey): boolean {
        return this.#getOrCreateSlot(key).sending;
    }

    /** Lock or unlock submission on a stable slot handle (finding 38: survives rekey without stranding the lock). */
    setSlotSending(handle: DraftSlotHandle, sending: boolean): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        slot.sending = sending;
        this.#syncSubmitLock(slot);
        this.#refreshIfActive(slot);
    }

    isSlotSending(handle: DraftSlotHandle): boolean {
        return (handle as SessionDraftSlot).sending;
    }

    slotAttachments(handle: DraftSlotHandle): readonly UploadedAttachment[] {
        return (handle as SessionDraftSlot).attachments;
    }

    slotSendMode(handle: DraftSlotHandle): SendMode {
        return (handle as SessionDraftSlot).sendMode;
    }

    slotSendModeRevision(handle: DraftSlotHandle): number {
        return (handle as SessionDraftSlot).sendModeRevision;
    }

    setSlotSendMode(handle: DraftSlotHandle, mode: SendMode): SendMode {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return mode;
        }

        slot.sendMode = mode;
        slot.sendModeRevision++;
        this.#refreshIfActive(slot);

        return mode;
    }

    slotHasPendingUploads(handle: DraftSlotHandle): boolean {
        return (handle as SessionDraftSlot).pendingUploads.length > 0;
    }

    slotRevision(handle: DraftSlotHandle): number {
        return (handle as SessionDraftSlot).revision;
    }

    addToSlotHistory(handle: DraftSlotHandle, text: string): void {
        const slot = handle as SessionDraftSlot;

        if (!slot.disposed) {
            slot.editor.addToHistory(sanitizeMultiline(text));
        }
    }

    addPendingUploadToSlot(handle: DraftSlotHandle, upload: PendingUpload): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            upload.abort();

            return;
        }

        slot.pendingUploads = [...slot.pendingUploads, upload];
        this.#refreshIfActive(slot);
    }

    removePendingUploadFromSlot(handle: DraftSlotHandle, id: string): void {
        const slot = handle as SessionDraftSlot;
        const next = slot.pendingUploads.filter((each) => each.id !== id);

        if (next.length !== slot.pendingUploads.length) {
            slot.pendingUploads = next;
            this.#refreshIfActive(slot);
        }
    }

    addAttachmentToSlot(handle: DraftSlotHandle, attachment: UploadedAttachment): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        slot.attachments = [...slot.attachments, attachment];
        slot.revision++;
        slot.editorRetry = undefined;
        this.#refreshIfActive(slot);
    }

    setSlotText(handle: DraftSlotHandle, text: string): void {
        const slot = handle as SessionDraftSlot;

        if (!slot.disposed) {
            this.#setTextQuietly(slot, text);
        }
    }

    clearSlotAttachments(handle: DraftSlotHandle): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed || slot.attachments.length === 0) {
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
    }

    isShowingAutocomplete(): boolean {
        return this.#active.editor.isShowingAutocomplete();
    }
}
