/**
 * The message composer: per-session multi-line `Editor` (isolating text, undo stack, ↑ history, attachment chips,
 * and pending-send lock across sessions for findings 5 and 7), send-mode strip while Pi runs (steer / followUp /
 * interrupt), queued/held message strip, attachment chips, and `/` + `@` autocomplete.
 */
import {
    type AutocompleteProvider,
    type Component,
    Editor,
    type Focusable,
    KeybindingsManager,
    setKeybindings,
    TUI_KEYBINDINGS,
    type TUI,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import type { UploadedAttachment } from "./client.ts";
import { wrapIndented } from "./format.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { HeldMessage, Queued } from "./state.ts";
import { theme } from "./theme.ts";

/** Strip server-prepended `[from: Name] ` prefix from queued/held text for cleaner display. */
export function stripSenderPrefix(text: string): string {
    return text.replace(/^\[from: [^\]]+\]\s+/, "");
}

/** Width-aware hanging-indented line list for composer strips (queue & chips/mode). */
class IndentedStrip implements Component {
    items: {
        firstPrefix: string;
        contPrefix: string;
        text: string;
        narrowText?: string;
        narrowThreshold?: number;
    }[] = [];

    render(width: number): readonly string[] {
        return this.items.flatMap((item) => {
            const chosen =
                item.narrowText !== undefined && width < (item.narrowThreshold ?? 50)
                    ? item.narrowText
                    : item.text;

            return wrapIndented(chosen, item.firstPrefix, item.contPrefix, width);
        });
    }

    invalidate(): void {}
}

export type SendMode = "steer" | "followUp" | "interrupt";

const SEND_MODES: readonly SendMode[] = ["steer", "followUp", "interrupt"];

let keybindingsConfigured = false;

/** Ensure Shift+Enter, Alt+Enter, and Ctrl+J all insert newlines in pi-tui's Editor (plus `\`+Enter fallback). */
function configureEditorKeybindings(): void {
    if (keybindingsConfigured) {
        return;
    }

    keybindingsConfigured = true;
    setKeybindings(
        new KeybindingsManager(TUI_KEYBINDINGS, {
            "tui.input.newLine": ["shift+enter", "alt+enter", "ctrl+j"],
            // Finding 16: keep Ctrl+Up/Down free for transcript entry selection (Ctrl+Shift+Up/Down still jumps prompts).
            "tui.altScreen.previousPrompt": ["ctrl+shift+up"],
            "tui.altScreen.nextPrompt": ["ctrl+shift+down"],
        }),
    );
}

/** Format attachment chips and active busy send-mode hint for the composer strip (pure, unit-testable). */
export function formatComposerChips(options: {
    attachments: readonly UploadedAttachment[];
    busy: boolean;
    sendMode: SendMode;
    sending?: boolean;
}): string[] {
    const lines: string[] = [];

    if (options.sending === true) {
        lines.push(`  ${theme.warning("Sending…")} ${theme.faint("(draft stays editable)")}`);
    }

    if (options.attachments.length > 0) {
        const chips = options.attachments
            .map((file) => theme.chip(`📎 ${sanitizeLine(file.name)}`, "cyan"))
            .join(" ");

        lines.push(`  ${chips} ${theme.faint("(Ctrl+K remove)")}`);
    }

    if (options.busy) {
        const label =
            options.sendMode === "steer"
                ? theme.warning("steer")
                : options.sendMode === "followUp"
                  ? theme.accent("queue")
                  : theme.danger("interrupt");
        const hint =
            options.sendMode === "steer"
                ? "guides after current tool"
                : options.sendMode === "followUp"
                  ? "waits until Pi finishes"
                  : "stops run now, then sends";

        lines.push(
            `  ${theme.faint("mode:")} ${label} ${theme.faint(`(${hint} · Ctrl+T switch)`)}`,
        );
    }

    return lines;
}

export interface PendingUpload {
    id: string;
    name: string;
    resolvedPath: string;
    abort: () => void;
}

export interface RunningShellBadge {
    taskId: number;
    command: string;
    context: boolean;
}

/**
 * Immutable failed operation preserved across retries (findings 14 & 39): never merged with unrelated typing,
 * always retaining its original operation kind, request ID, send mode, and attachments.
 */
export type FailedOperation =
    | {
          readonly kind: "submit";
          readonly sessionId: number;
          readonly text: string;
          readonly mode?: SendMode;
          readonly attachments: readonly UploadedAttachment[];
          readonly requestId: string;
          readonly uncertain: boolean;
          readonly error: string;
      }
    | {
          readonly kind: "shell";
          readonly sessionId: number;
          readonly rawInput: string;
          readonly command: string;
          readonly context: boolean;
          readonly requestId: string;
          readonly uncertain: boolean;
          readonly error: string;
      }
    | {
          readonly kind: "extension";
          readonly sessionId: number;
          readonly rawInput: string;
          readonly commandName: string;
          readonly commandId: string;
          readonly args: string;
          readonly requestId: string;
          readonly uncertain: boolean;
          readonly error: string;
      };

/** Stable per-session composer slot object that survives key rekeying (findings 38 & 44). */
export interface DraftSlotHandle {
    readonly editor: Editor;
    readonly disposed: boolean;
}

interface SessionDraftSlot {
    key: string;
    disposed: boolean;
    editor: Editor;
    attachments: UploadedAttachment[];
    pendingUploads: PendingUpload[];
    sendMode: SendMode;
    sending: boolean;
    revision: number;
    seededHistory: boolean;
    pendingRequest: { fingerprint: string; requestId: string } | undefined;
    pendingRetries: FailedOperation[];
    editorRetry: { op: FailedOperation; revision: number } | undefined;
}

/** Stable `Component & Focusable` facade forwarding to whichever session's `Editor` is currently active. */
export class EditorSlot implements Component, Focusable {
    #focused = false;
    #current: Editor;
    onChange?: (text: string) => void;

    constructor(initial: Editor) {
        this.#current = initial;
    }

    get current(): Editor {
        return this.#current;
    }

    get focused(): boolean {
        return this.#focused;
    }

    set focused(value: boolean) {
        this.#focused = value;
        this.#current.focused = value;
    }

    get capturesViewportInput(): boolean {
        return this.#current.capturesViewportInput;
    }

    switchTo(next: Editor): void {
        if (this.#current === next) {
            return;
        }

        this.#current.focused = false;
        this.#current = next;
        this.#current.focused = this.#focused;
    }

    render(width: number): readonly string[] {
        return this.#current.render(width);
    }

    handleInput(data: string): void {
        this.#current.handleInput(data);
    }

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        return this.#current.handleMouse(event);
    }

    invalidate(): void {
        this.#current.invalidate();
    }
}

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
            sending: false,
            revision: 0,
            seededHistory: false,
            pendingRequest: undefined,
            pendingRetries: [],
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

    get activeKey(): string {
        return this.#activeKey;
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
            slot.disposed = true;

            for (const upload of slot.pendingUploads) {
                upload.abort();
            }

            slot.pendingUploads = [];
            slot.attachments = [];
            slot.pendingRetries = [];
            slot.editorRetry = undefined;
            slot.pendingRequest = undefined;
            slot.sending = false;
            this.#suppressRevision = true;

            try {
                slot.editor.setText("");
            } finally {
                this.#suppressRevision = false;
            }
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
     * If a session opened before the first `hello` provided the person's id, re-key its temporary slot in place so
     * edits, typing indicators, and any in-flight operations keep the exact same slot object (findings 38 & 44).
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
        this.#refreshChips();

        return next;
    }

    setSendMode(mode: SendMode): SendMode {
        const slot = this.#active;

        slot.sendMode = mode;
        this.#refreshChips();

        return mode;
    }

    setRunningShells(shells: readonly RunningShellBadge[]): void {
        this.#runningShells = [...shells];
        this.#refreshChips();
    }

    addPendingUpload(key: string, upload: PendingUpload): void {
        const slot = this.#getOrCreateSlot(key);

        slot.pendingUploads = [...slot.pendingUploads, upload];

        if (key === this.#activeKey) {
            this.#refreshChips();
        }
    }

    removePendingUpload(key: string, id: string): void {
        const slot = this.#getOrCreateSlot(key);
        const next = slot.pendingUploads.filter((each) => each.id !== id);

        if (next.length !== slot.pendingUploads.length) {
            slot.pendingUploads = next;

            if (key === this.#activeKey) {
                this.#refreshChips();
            }
        }
    }

    hasPendingUploads(key: string = this.#activeKey): boolean {
        return this.#getOrCreateSlot(key).pendingUploads.length > 0;
    }

    cancelPendingUploads(key: string = this.#activeKey): number {
        const slot = this.#getOrCreateSlot(key);
        const list = slot.pendingUploads;

        if (list.length === 0) {
            return 0;
        }

        slot.pendingUploads = [];

        for (const item of list) {
            item.abort();
        }

        if (key === this.#activeKey) {
            this.#refreshChips();
        }

        return list.length;
    }

    hasSeededHistory(key: string = this.#activeKey): boolean {
        return this.#getOrCreateSlot(key).seededHistory;
    }

    setBusy(busy: boolean): void {
        const slot = this.#active;

        if (!busy && slot.sendMode === "interrupt") {
            // Interrupt is only for the active run; return to steer when idle (as in web/composer.js).
            slot.sendMode = "steer";
        }

        this.#busy = busy;
        this.#refreshChips();
    }

    draftRevision(key: string = this.#activeKey): number {
        return this.#getOrCreateSlot(key).revision;
    }

    isSending(key: string = this.#activeKey): boolean {
        return this.#getOrCreateSlot(key).sending;
    }

    /**
     * Reuse the same `requestId` when retrying an identical payload after an uncertain failure (finding 14),
     * allocating a new UUID when the payload changed or no pending request exists.
     */
    requestIdFor(key: string, fingerprint: string): string {
        const slot = this.#getOrCreateSlot(key);

        if (slot.pendingRequest !== undefined && slot.pendingRequest.fingerprint === fingerprint) {
            return slot.pendingRequest.requestId;
        }

        const requestId = randomUUID();

        slot.pendingRequest = { fingerprint, requestId };

        return requestId;
    }

    /** Clear a stored `requestId` once the server confirmed receipt or returned an explicit HTTP refusal. */
    clearRequestId(key: string, requestId: string): void {
        const slot = this.#getOrCreateSlot(key);

        if (slot.pendingRequest?.requestId === requestId) {
            slot.pendingRequest = undefined;
        }
    }

    /** Lock or unlock submission for a specific session (finding 7: rejects Enter before Editor clears text). */
    setSending(key: string, sending: boolean): void {
        this.setSlotSending(this.#getOrCreateSlot(key), sending);
    }

    /** Lock or unlock submission on a stable slot handle (finding 38: survives rekey without stranding the lock). */
    setSlotSending(handle: DraftSlotHandle, sending: boolean): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        slot.sending = sending;
        this.#syncSubmitLock(slot);

        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }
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

    setSlotSendMode(handle: DraftSlotHandle, mode: SendMode): SendMode {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return mode;
        }

        slot.sendMode = mode;

        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }

        return mode;
    }

    slotHasPendingUploads(handle: DraftSlotHandle): boolean {
        return (handle as SessionDraftSlot).pendingUploads.length > 0;
    }

    addToSlotHistory(handle: DraftSlotHandle, text: string): void {
        const slot = handle as SessionDraftSlot;

        if (!slot.disposed) {
            slot.editor.addToHistory(text);
        }
    }

    setSlotText(handle: DraftSlotHandle, text: string): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        this.#suppressRevision = true;

        try {
            slot.editor.setText(text);
        } finally {
            this.#suppressRevision = false;
        }
    }

    clearSlotAttachments(handle: DraftSlotHandle): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed || slot.attachments.length === 0) {
            return;
        }

        slot.attachments = [];

        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }
    }

    /**
     * Record a failed send/shell/extension operation on `handle` (findings 14 & 39).
     * - If the editor is currently empty (and, for `submit`, has no newly added attachments) and no queued retry
     *   exists, places the text back into the editor and binds an immutable `editorRetry` when `op.uncertain` is true
     *   so pressing Enter unchanged replays the exact operation, mode, attachments, and `requestId`.
     * - Otherwise keeps `op` strictly as a separate immutable retry item in `pendingRetries`, NEVER merging a failed
     *   shell/extension command or submission into the person's new typing.
     */
    recordFailedOperation(
        handle: DraftSlotHandle,
        op: FailedOperation,
        options: { restoreToEditorIfEmpty?: boolean } = {},
    ): "editor" | "queued" {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return "queued";
        }

        const editorEmpty = slot.editor.getText().trim() === "";
        const noNewAttachments = op.kind !== "submit" || slot.attachments.length === 0;
        const canRestoreToEditor =
            (options.restoreToEditorIfEmpty ?? true) &&
            editorEmpty &&
            noNewAttachments &&
            slot.pendingRetries.length === 0;

        if (canRestoreToEditor) {
            const text = op.kind === "submit" ? op.text : op.rawInput;

            this.#suppressRevision = true;

            try {
                slot.editor.setText(text);
            } finally {
                this.#suppressRevision = false;
            }

            if (op.kind === "submit") {
                slot.attachments = [...op.attachments];
            }

            slot.editorRetry = op.uncertain ? { op, revision: slot.revision } : undefined;

            if (slot === this.#activeSlot) {
                this.#refreshChips();
            }

            return "editor";
        }

        slot.pendingRetries = [...slot.pendingRetries, op];

        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }

        return "queued";
    }

    /**
     * Return and clear the immutable failed operation mirrored in `handle`'s editor when `submittedText` and
     * `attachments` still match it verbatim (finding 14: preserves exact mode, attachments, and `requestId` even
     * if Pi's busy/idle state changed before the retry).
     */
    takeMatchingEditorRetry(
        handle: DraftSlotHandle,
        submittedText: string,
        attachments: readonly UploadedAttachment[],
    ): FailedOperation | undefined {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed || slot.editorRetry === undefined) {
            return undefined;
        }

        const op = slot.editorRetry.op;

        slot.editorRetry = undefined;

        const expectedText = op.kind === "submit" ? op.text : op.rawInput;

        if (submittedText !== expectedText) {
            return undefined;
        }

        if (op.kind === "submit") {
            if (attachments.length !== op.attachments.length) {
                return undefined;
            }

            for (let i = 0; i < attachments.length; i++) {
                const a = attachments[i]!;
                const b = op.attachments[i]!;

                if ((a.id || a.path) !== (b.id || b.path)) {
                    return undefined;
                }
            }
        }

        return op;
    }

    clearEditorRetry(handle: DraftSlotHandle): void {
        (handle as SessionDraftSlot).editorRetry = undefined;
    }

    /** Pending separate failed operations queued for retry on `handle` (defaults to active slot). */
    pendingRetries(handle: DraftSlotHandle = this.#activeSlot): readonly FailedOperation[] {
        return (handle as SessionDraftSlot).pendingRetries;
    }

    /** Remove and return the oldest separate failed operation on `handle`. */
    takePendingRetry(handle: DraftSlotHandle = this.#activeSlot): FailedOperation | undefined {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed || slot.pendingRetries.length === 0) {
            return undefined;
        }

        const [first, ...rest] = slot.pendingRetries;

        slot.pendingRetries = rest;

        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }

        return first;
    }

    /** Put a failed retry back at the front of `handle`'s retry queue without touching the editor. */
    restorePendingRetry(handle: DraftSlotHandle, op: FailedOperation): void {
        const slot = handle as SessionDraftSlot;

        if (slot.disposed) {
            return;
        }

        slot.pendingRetries = [op, ...slot.pendingRetries];

        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }
    }

    /** Discard all queued separate failed operations on `handle`. */
    dropPendingRetries(handle: DraftSlotHandle = this.#activeSlot): number {
        const slot = handle as SessionDraftSlot;
        const count = slot.pendingRetries.length;

        if (count === 0 && slot.editorRetry === undefined) {
            return 0;
        }

        slot.pendingRetries = [];
        slot.editorRetry = undefined;

        if (slot === this.#activeSlot) {
            this.#refreshChips();
        }

        return count;
    }

    get attachments(): readonly UploadedAttachment[] {
        return this.#active.attachments;
    }

    addAttachment(attachment: UploadedAttachment): void {
        this.addAttachmentFor(this.#activeKey, attachment);
    }

    /** Attach a file specifically to session `key` (finding 5: late uploads never leak to another session). */
    addAttachmentFor(key: string, attachment: UploadedAttachment): void {
        const slot = this.#getOrCreateSlot(key);

        slot.attachments = [...slot.attachments, attachment];
        slot.revision++;
        slot.editorRetry = undefined;

        if (key === this.#activeKey) {
            this.#refreshChips();
        }
    }

    setAttachments(
        attachments: readonly UploadedAttachment[],
        key: string = this.#activeKey,
    ): void {
        const slot = this.#getOrCreateSlot(key);

        slot.attachments = [...attachments];
        slot.editorRetry = undefined;

        if (key === this.#activeKey) {
            this.#refreshChips();
        }
    }

    removeLastAttachment(): UploadedAttachment | undefined {
        const slot = this.#active;

        if (slot.attachments.length === 0) {
            return undefined;
        }

        const removed = slot.attachments.at(-1);

        slot.attachments = slot.attachments.slice(0, -1);
        slot.revision++;
        slot.editorRetry = undefined;
        this.#refreshChips();

        return removed;
    }

    clearAttachments(key: string = this.#activeKey): void {
        const slot = this.#getOrCreateSlot(key);

        if (slot.attachments.length === 0) {
            return;
        }

        slot.attachments = [];
        slot.editorRetry = undefined;

        if (key === this.#activeKey) {
            this.#refreshChips();
        }
    }

    /**
     * Recover text and/or attachments into the originating session `key` without overwriting newer typing (finding 5).
     * When `replaceAttachments` is true (e.g. queued/held edit), binds to the edit's complete attachment list when the
     * draft has not been modified since `expectedRevision`, or merges when newer attachments were added.
     */
    recoverDraft(
        key: string,
        recovered: {
            text?: string;
            attachments?: readonly UploadedAttachment[];
            replaceAttachments?: boolean;
        },
        expectedRevision?: number,
    ): void {
        const slot = this.#getOrCreateSlot(key);
        const unchanged = expectedRevision !== undefined && slot.revision === expectedRevision;
        const currentText = slot.editor.getText();

        if (recovered.text !== undefined) {
            let nextText: string;

            if (currentText.trim() === "" || unchanged) {
                nextText = recovered.text;
            } else if (recovered.text.trim() === "") {
                nextText = currentText;
            } else {
                nextText = `${recovered.text}\n\n${currentText}`;
            }

            this.#suppressRevision = true;

            try {
                slot.editor.setText(nextText);
            } finally {
                this.#suppressRevision = false;
            }
        }

        if (recovered.attachments !== undefined) {
            if (
                recovered.replaceAttachments === true &&
                (unchanged || slot.attachments.length === 0)
            ) {
                slot.attachments = [...recovered.attachments];
            } else {
                const seen = new Set(slot.attachments.map((file) => `${file.id}\0${file.path}`));
                const merged = [
                    ...recovered.attachments.filter((f) => !seen.has(`${f.id}\0${f.path}`)),
                    ...slot.attachments,
                ];

                slot.attachments = merged;
            }
        }

        if (key === this.#activeKey) {
            this.#refreshChips();
        }
    }

    #refreshChips(): void {
        const slot = this.#active;
        const items: IndentedStrip["items"] = [];

        if (slot.sending) {
            items.push({
                firstPrefix: "  ",
                contPrefix: "  ",
                text: `${theme.warning("Sending…")} ${theme.faint("(draft stays editable)")}`,
            });
        }

        if (slot.pendingRetries.length > 0) {
            for (const op of slot.pendingRetries) {
                const rawLabel =
                    op.kind === "shell" || op.kind === "extension"
                        ? op.rawInput
                        : op.text !== ""
                          ? op.text
                          : `(${op.attachments.length} attachment${op.attachments.length === 1 ? "" : "s"})`;
                const preview = sanitizeLine(rawLabel.replace(/\s+/g, " "));
                const kindTag =
                    op.kind === "shell"
                        ? "failed shell"
                        : op.kind === "extension"
                          ? "failed cmd"
                          : "failed send";
                const attSuffix =
                    op.kind === "submit" && op.attachments.length > 0
                        ? ` [+${op.attachments.length} file${op.attachments.length === 1 ? "" : "s"}]`
                        : "";

                items.push({
                    firstPrefix: "  ",
                    contPrefix: "    ",
                    text: `${theme.danger(`⚠ ${kindTag}:`)} ${theme.bold(preview)}${theme.faint(`${attSuffix} (Alt+R or /retry · /retry drop)`)}`,
                    narrowText: `${theme.danger("⚠ retry:")} ${preview} ${theme.faint("(/retry)")}`,
                    narrowThreshold: 52,
                });
            }
        }

        if (slot.pendingUploads.length > 0) {
            const names = slot.pendingUploads
                .map((item) => theme.chip(`⏳ ${sanitizeLine(item.name)}`, "warning"))
                .join(" ");

            items.push({
                firstPrefix: "  ",
                contPrefix: "  ",
                text: `${names} ${theme.faint("(uploading · Ctrl+K cancel)")}`,
            });
        }

        if (slot.attachments.length > 0) {
            const chips = slot.attachments
                .map((file) => theme.chip(`📎 ${sanitizeLine(file.name)}`, "cyan"))
                .join(" ");

            items.push({
                firstPrefix: "  ",
                contPrefix: "  ",
                text: `${chips} ${theme.faint("(Ctrl+K remove)")}`,
            });
        }

        if (this.#runningShells.length > 0) {
            for (const sh of this.#runningShells) {
                const cmd = sanitizeLine(sh.command.replace(/\s+/g, " "));

                items.push({
                    firstPrefix: "  ",
                    contPrefix: "    ",
                    text: `${theme.warning("⚙ shell:")} ${theme.bold(`$ ${cmd}`)} ${theme.faint("(/stop-shell or Alt+X)")}`,
                    narrowText: `${theme.warning("⚙ $")} ${cmd} ${theme.faint("(/stop-shell)")}`,
                    narrowThreshold: 50,
                });
            }
        }

        if (this.#busy) {
            const label =
                slot.sendMode === "steer"
                    ? theme.warning("steer")
                    : slot.sendMode === "followUp"
                      ? theme.accent("queue")
                      : theme.danger("interrupt");
            const hint =
                slot.sendMode === "steer"
                    ? "after current tool"
                    : slot.sendMode === "followUp"
                      ? "after Pi finishes"
                      : "stop now, then send";

            items.push({
                firstPrefix: "  ",
                contPrefix: "    ",
                text: `${theme.faint("mode:")} ${label} ${theme.faint(`(${hint} · Ctrl+T)`)}`,
                narrowText: `${theme.faint("mode:")} ${label} ${theme.faint("· Ctrl+T switch")}`,
                narrowThreshold: 48,
            });
        }

        this.chips.items = items;
    }

    setQueue(inbox: readonly Queued[], held: readonly HeldMessage[] = []): void {
        const items: { firstPrefix: string; contPrefix: string; text: string }[] = [];
        const queued = inbox.filter((item) => item.text !== undefined || item.label !== undefined);

        for (const item of queued) {
            const tag =
                item.mode === "steer"
                    ? theme.warning("steer")
                    : item.mode === "followUp"
                      ? theme.accent("queue")
                      : theme.muted(sanitizeLine(item.mode ?? "queued"));
            const raw =
                item.label !== undefined
                    ? `${item.label}${item.summary ? ` · ${item.summary}` : ""}`
                    : (item.text ?? "").split("\n")[0]!;
            const text = sanitizeLine(stripSenderPrefix(raw));

            items.push({
                firstPrefix: `  ${theme.faint("↳")} `,
                contPrefix: "    ",
                text: `${tag} ${theme.muted(text)}`,
            });
        }

        for (const item of held) {
            const text = sanitizeLine(stripSenderPrefix(item.text.split("\n")[0] ?? ""));

            items.push({
                firstPrefix: `  ${theme.faint("↳")} `,
                contPrefix: "    ",
                text: `${theme.magenta("held")} ${theme.muted(text)}`,
            });
        }

        if (items.length > 0) {
            items[items.length - 1]!.text += ` ${theme.faint("(Ctrl+Q)")}`;
        }

        this.queue.items = items;
    }

    /** Seed ↑ history once per session from the person's earlier messages in that session. */
    seedHistory(key: string, messages: readonly string[]): void {
        const slot = this.#getOrCreateSlot(key);

        if (slot.seededHistory) {
            return;
        }

        slot.seededHistory = true;

        for (const text of messages) {
            const trimmed = text.trim();

            if (trimmed !== "" && trimmed.length <= 20_000) {
                slot.editor.addToHistory(trimmed);
            }
        }
    }

    getText(key: string = this.#activeKey): string {
        return this.#getOrCreateSlot(key).editor.getText();
    }

    setText(text: string, key: string = this.#activeKey): void {
        const slot = this.#getOrCreateSlot(key);

        this.#suppressRevision = true;

        try {
            slot.editor.setText(text);
        } finally {
            this.#suppressRevision = false;
        }
    }

    addToHistory(text: string, key: string = this.#activeKey): void {
        this.#getOrCreateSlot(key).editor.addToHistory(text);
    }

    isShowingAutocomplete(): boolean {
        return this.#active.editor.isShowingAutocomplete();
    }
}
