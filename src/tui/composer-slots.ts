/**
 * Per-session composer slot primitives: `EditorSlot` focusable facade, keybinding setup, and slot-level draft,
 * retry, stash, and recovery mutations (findings 5, 7, 14, 37, 38, 39, 44).
 */
import {
    type Component,
    type Editor,
    type Focusable,
    getKeybindings,
    isKeyRelease,
    KeybindingsManager,
    setKeybindings,
    TUI_KEYBINDINGS,
    type TuiMouseEvent,
    type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { UploadedAttachment } from "./client.ts";
import type { FailedOperation, PendingUpload, SendMode, StashedDraft } from "./composer-strips.ts";
import { sanitizeMultiline } from "./sanitize.ts";

let keybindingsConfigured = false;
let draftSeq = 1;

/** Allocate a unique stable ID for a single draft (composer text, queue edit, or stashed draft; finding 65). */
export function nextDraftId(): string {
    return `draft-${draftSeq++}`;
}

/** Ensure Shift+Enter, Alt+Enter, and Ctrl+J all insert newlines in pi-tui's Editor (plus `\`+Enter fallback). */
export function configureEditorKeybindings(): void {
    if (keybindingsConfigured) {
        return;
    }

    keybindingsConfigured = true;
    setKeybindings(
        new KeybindingsManager(TUI_KEYBINDINGS, {
            "tui.input.newLine": ["shift+enter", "alt+enter", "ctrl+j"],
            // Unbind pi-tui's prompt jump and alt-screen search so they never scan every line of a long
            // virtualized transcript (pocket-tui uses Ctrl+Up/Down selection and its own /find overlay instead).
            "tui.altScreen.previousPrompt": [],
            "tui.altScreen.nextPrompt": [],
            "tui.altScreen.search": [],
            "tui.altScreen.searchNext": [],
            "tui.altScreen.searchPrevious": [],
            "tui.altScreen.searchClose": [],
        }),
    );
}

/** Stable per-session composer slot object that survives key rekeying (findings 38, 44 & 65). */
export interface DraftSlotHandle {
    readonly editor: Editor;
    readonly disposed: boolean;
    readonly draftId: string;
    readonly sending: boolean;
    readonly revision: number;
    readonly sendMode: SendMode;
    readonly attachments: readonly UploadedAttachment[];
    readonly pendingUploads: readonly PendingUpload[];
}

export interface SessionDraftSlot {
    key: string;
    disposed: boolean;
    draftId: string;
    editor: Editor;
    attachments: UploadedAttachment[];
    pendingUploads: PendingUpload[];
    sendMode: SendMode;
    sending: boolean;
    revision: number;
    seededHistory: boolean;
    pendingRetries: FailedOperation[];
    stashedDrafts: StashedDraft[];
    editorRetry: { op: FailedOperation; revision: number } | undefined;
}

/** Stable `Component & Focusable` facade forwarding to whichever session's `Editor` is currently active. */
export class EditorSlot implements Component, Focusable {
    #focused = false;
    #current: Editor;
    onChange?: (text: string) => void;
    /** Optional pre-submit gate (finding 48: prevents `Editor.submitValue()` from clearing draft/cursor/undo). */
    onBeforeSubmit?: (text: string) => boolean;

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
        if (
            !isKeyRelease(data) &&
            this.onBeforeSubmit !== undefined &&
            !this.#current.disableSubmit &&
            !this.#current.isShowingAutocomplete() &&
            getKeybindings().matches(data, "tui.input.submit")
        ) {
            const cursor = this.#current.getCursor();
            const line = this.#current.getLines()[cursor.line] ?? "";
            const isBackslashNewline = cursor.col > 0 && line[cursor.col - 1] === "\\";

            if (!isBackslashNewline && !this.onBeforeSubmit(this.#current.getText())) {
                return;
            }
        }

        this.#current.handleInput(data);
    }

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        return this.#current.handleMouse(event);
    }

    invalidate(): void {
        this.#current.invalidate();
    }
}

/**
 * Record a failed operation on `slot` (findings 14 & 39): restores into an empty editor (binding an immutable
 * `editorRetry` for uncertain failures), or queues as a separate unchanged retry item when the editor is non-empty.
 */
export function recordFailedOpOnSlot(
    slot: SessionDraftSlot,
    op: FailedOperation,
    setTextQuietly: (slot: SessionDraftSlot, text: string) => void,
    restoreToEditorIfEmpty = true,
): "editor" | "queued" {
    if (slot.disposed) {
        return "queued";
    }

    const editorEmpty = slot.editor.getText().trim() === "";
    const noNewAttachments = op.kind !== "submit" || slot.attachments.length === 0;
    const canRestoreToEditor =
        restoreToEditorIfEmpty &&
        editorEmpty &&
        noNewAttachments &&
        slot.pendingRetries.length === 0;

    if (canRestoreToEditor) {
        setTextQuietly(slot, op.kind === "submit" ? op.text : op.rawInput);

        if (op.kind === "submit") {
            slot.attachments = [...op.attachments];
        }

        slot.editorRetry = op.uncertain ? { op, revision: slot.revision } : undefined;

        return "editor";
    }

    slot.pendingRetries = [...slot.pendingRetries, op];

    return "queued";
}

/** Match and consume `slot.editorRetry` when `submittedText` and `attachments` are unchanged (finding 14). */
export function takeMatchingEditorRetryFromSlot(
    slot: SessionDraftSlot,
    submittedText: string,
    attachments: readonly UploadedAttachment[],
): FailedOperation | undefined {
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

function buildStashed(
    label: string,
    text: string,
    attachments: readonly UploadedAttachment[],
    pendingUploads: readonly PendingUpload[],
    id: string,
    editorRetry?: FailedOperation,
): StashedDraft {
    return {
        id,
        label,
        text,
        attachments: [...attachments],
        pendingUploads: [...pendingUploads],
        ...(editorRetry === undefined ? {} : { editorRetry }),
    };
}

function findDraft(
    slot: SessionDraftSlot,
    draftId: string,
):
    | {
          active: boolean;
          target: { attachments: UploadedAttachment[]; pendingUploads: PendingUpload[] };
      }
    | undefined {
    if (slot.draftId === draftId) {
        return { active: true, target: slot };
    }

    const stashed = slot.stashedDrafts.find((each) => each.id === draftId);

    return stashed === undefined ? undefined : { active: false, target: stashed };
}

/**
 * Apply a queued/held message edit into `slot` without ever destroying an existing non-empty draft or its
 * attachments (findings 1, 5, 65 & 68).
 */
export function applyQueuedEditToSlot(
    slot: SessionDraftSlot,
    edited: { text: string; attachments: readonly UploadedAttachment[] },
    expectedRevision: number,
    setTextQuietly: (slot: SessionDraftSlot, text: string) => void,
): "loaded" | "stashed-previous" | "stashed-incoming" {
    if (slot.disposed) {
        return "stashed-incoming";
    }

    const cleanText = sanitizeMultiline(edited.text);
    const currentText = slot.editor.getText();
    const hasExisting =
        currentText.trim() !== "" || slot.attachments.length > 0 || slot.pendingUploads.length > 0;

    const apply = (text: string, attachments: readonly UploadedAttachment[]) => {
        slot.draftId = nextDraftId();
        setTextQuietly(slot, text);
        slot.attachments = [...attachments];
        slot.pendingUploads = [];
        slot.editorRetry = undefined;
    };

    if (!hasExisting) {
        apply(cleanText, edited.attachments);

        return "loaded";
    }

    if (slot.revision === expectedRevision) {
        slot.stashedDrafts = [
            ...slot.stashedDrafts,
            buildStashed(
                "previous draft",
                currentText,
                slot.attachments,
                slot.pendingUploads,
                slot.draftId,
                slot.editorRetry?.op,
            ),
        ];
        apply(cleanText, edited.attachments);

        return "stashed-previous";
    }

    slot.stashedDrafts = [
        ...slot.stashedDrafts,
        buildStashed("queued edit", cleanText, edited.attachments, [], nextDraftId()),
    ];

    return "stashed-incoming";
}

/** Restore the most recent stashed draft on `slot`, saving any non-empty current draft aside first. */
export function restoreStashedDraftOnSlot(
    slot: SessionDraftSlot,
    setTextQuietly: (slot: SessionDraftSlot, text: string) => void,
): StashedDraft | undefined {
    if (slot.disposed || slot.stashedDrafts.length === 0) {
        return undefined;
    }

    const next = slot.stashedDrafts[slot.stashedDrafts.length - 1]!;
    const rest = slot.stashedDrafts.slice(0, -1);
    const currentText = slot.editor.getText();

    if (
        currentText.trim() !== "" ||
        slot.attachments.length > 0 ||
        slot.pendingUploads.length > 0
    ) {
        rest.push(
            buildStashed(
                "previous draft",
                currentText,
                slot.attachments,
                slot.pendingUploads,
                slot.draftId,
                slot.editorRetry?.op,
            ),
        );
    }

    slot.stashedDrafts = rest;
    slot.draftId = next.id;
    setTextQuietly(slot, next.text);
    slot.attachments = [...next.attachments];
    slot.pendingUploads = [...next.pendingUploads];
    slot.editorRetry =
        next.editorRetry === undefined
            ? undefined
            : { op: next.editorRetry, revision: slot.revision };

    return next;
}

/** Attach a pending upload strictly to the originating `draftId` (active or stashed; finding 65). */
export function addPendingUploadToDraft(
    slot: SessionDraftSlot,
    draftId: string,
    upload: PendingUpload,
): boolean {
    const found = slot.disposed ? undefined : findDraft(slot, draftId);

    if (found === undefined) {
        upload.abort();

        return false;
    }

    found.target.pendingUploads = [...found.target.pendingUploads, upload];

    return true;
}

/** Remove a finished or cancelled pending upload from whichever draft (active or stashed) owns it. */
export function removePendingUploadFromDraft(slot: SessionDraftSlot, uploadId: string): boolean {
    for (const target of [slot, ...slot.stashedDrafts]) {
        const next = target.pendingUploads.filter((each) => each.id !== uploadId);

        if (next.length !== target.pendingUploads.length) {
            target.pendingUploads = next;

            return true;
        }
    }

    return false;
}

/** Attach a finished upload strictly to its originating `draftId` (active or stashed), never another draft. */
export function addAttachmentToDraft(
    slot: SessionDraftSlot,
    draftId: string,
    attachment: UploadedAttachment,
): "active" | "stashed" | "dropped" {
    const found = slot.disposed ? undefined : findDraft(slot, draftId);

    if (found === undefined) {
        return "dropped";
    }

    found.target.attachments = [...found.target.attachments, attachment];

    if (found.active) {
        slot.revision++;
        slot.editorRetry = undefined;

        return "active";
    }

    return "stashed";
}

/** Dispose a retired slot, aborting uploads and wiping drafts/retries/stashes (finding 37). */
export function disposeSlot(
    slot: SessionDraftSlot,
    setTextQuietly: (slot: SessionDraftSlot, text: string) => void,
): void {
    slot.disposed = true;

    for (const target of [slot, ...slot.stashedDrafts]) {
        for (const upload of target.pendingUploads) {
            upload.abort();
        }
    }

    slot.pendingUploads = [];
    slot.attachments = [];
    slot.pendingRetries = [];
    slot.stashedDrafts = [];
    slot.editorRetry = undefined;
    slot.sending = false;
    setTextQuietly(slot, "");
}

/** Cancel and clear all pending uploads on `slot`, returning how many were cancelled. */
export function cancelSlotPendingUploads(slot: SessionDraftSlot): number {
    const list = slot.pendingUploads;

    if (list.length === 0) {
        return 0;
    }

    slot.pendingUploads = [];

    for (const item of list) {
        item.abort();
    }

    return list.length;
}

/** Remove and return the most recent attachment on `slot`. */
export function removeLastSlotAttachment(slot: SessionDraftSlot): UploadedAttachment | undefined {
    if (slot.attachments.length === 0) {
        return undefined;
    }

    const removed = slot.attachments.at(-1);

    slot.attachments = slot.attachments.slice(0, -1);
    slot.revision++;
    slot.editorRetry = undefined;

    return removed;
}

/** Seed ↑ history once per session from the person's earlier messages, sanitized (finding 1). */
export function seedSlotHistory(slot: SessionDraftSlot, messages: readonly string[]): void {
    if (slot.seededHistory) {
        return;
    }

    slot.seededHistory = true;

    for (const text of messages) {
        const trimmed = sanitizeMultiline(text).trim();

        if (trimmed !== "" && trimmed.length <= 20_000) {
            slot.editor.addToHistory(trimmed);
        }
    }
}
