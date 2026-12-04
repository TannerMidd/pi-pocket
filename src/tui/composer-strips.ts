/**
 * Composer strip renderers and shared types: hanging-indented strip component, attachment/retry/stash/mode chip
 * formatting, and queued/held message strip formatting.
 */
import type { Component } from "@earendil-works/pi-tui";
import type { UploadedAttachment } from "./client.ts";
import { wrapIndented } from "./format.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { HeldMessage, Queued } from "./state.ts";
import { theme } from "./theme.ts";

export type SendMode = "steer" | "followUp" | "interrupt";

export const SEND_MODES: readonly SendMode[] = ["steer", "followUp", "interrupt"];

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

export interface StashedDraft {
    readonly id: string;
    readonly label: string;
    readonly text: string;
    attachments: UploadedAttachment[];
    pendingUploads: PendingUpload[];
    readonly editorRetry?: FailedOperation;
}

export interface ComposerStripItem {
    firstPrefix: string;
    contPrefix: string;
    text: string;
    narrowText?: string;
    narrowThreshold?: number;
}

/** Strip server-prepended `[from: Name] ` prefix from queued/held text for cleaner display. */
export function stripSenderPrefix(text: string): string {
    return text.replace(/^\[from: [^\]]+\]\s+/, "");
}

/** Width-aware hanging-indented line list for composer strips (queue & chips/mode). */
export class IndentedStrip implements Component {
    items: ComposerStripItem[] = [];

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

/** Build the structured composer strip items shared by `Composer` and unit tests (finding 36). */
export function buildComposerStripItems(options: {
    attachments: readonly UploadedAttachment[];
    busy: boolean;
    waiting?: boolean;
    sendMode: SendMode;
    sending?: boolean;
    pendingUploads?: readonly PendingUpload[];
    pendingRetries?: readonly FailedOperation[];
    stashedDrafts?: readonly StashedDraft[];
    runningShells?: readonly RunningShellBadge[];
}): ComposerStripItem[] {
    const items: ComposerStripItem[] = [];

    if (options.sending === true) {
        items.push({
            firstPrefix: "  ",
            contPrefix: "  ",
            text: `${theme.warning("Sending…")} ${theme.faint("(draft stays editable)")}`,
        });
    }

    for (const op of options.pendingRetries ?? []) {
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

    for (const stashed of options.stashedDrafts ?? []) {
        const rawPreview =
            stashed.text !== ""
                ? stashed.text
                : stashed.attachments.length > 0
                  ? `(${stashed.attachments.length} attachment${stashed.attachments.length === 1 ? "" : "s"})`
                  : `(${stashed.pendingUploads.length} uploading)`;
        const preview = sanitizeLine(rawPreview.replace(/\s+/g, " "));
        const attSuffix =
            stashed.attachments.length > 0
                ? ` [+${stashed.attachments.length} file${stashed.attachments.length === 1 ? "" : "s"}]`
                : stashed.pendingUploads.length > 0
                  ? ` [⏳ ${stashed.pendingUploads.length}]`
                  : "";

        items.push({
            firstPrefix: "  ",
            contPrefix: "    ",
            text: `${theme.accent(`✎ ${sanitizeLine(stashed.label)}:`)} ${theme.muted(preview)}${theme.faint(`${attSuffix} (/restore-draft)`)}`,
            narrowText: `${theme.accent("✎ saved:")} ${theme.muted(preview)} ${theme.faint("(/restore-draft)")}`,
            narrowThreshold: 52,
        });
    }

    if ((options.pendingUploads?.length ?? 0) > 0) {
        const names = options
            .pendingUploads!.map((item) => theme.chip(`⏳ ${sanitizeLine(item.name)}`, "warning"))
            .join(" ");

        items.push({
            firstPrefix: "  ",
            contPrefix: "  ",
            text: `${names} ${theme.faint("(uploading · Ctrl+K cancel)")}`,
        });
    }

    if (options.attachments.length > 0) {
        const chips = options.attachments
            .map((file) => theme.chip(`📎 ${sanitizeLine(file.name)}`, "cyan"))
            .join(" ");

        items.push({
            firstPrefix: "  ",
            contPrefix: "  ",
            text: `${chips} ${theme.faint("(Ctrl+K remove)")}`,
        });
    }

    for (const sh of options.runningShells ?? []) {
        const cmd = sanitizeLine(sh.command.replace(/\s+/g, " "));

        items.push({
            firstPrefix: "  ",
            contPrefix: "    ",
            text: `${theme.warning("⚙ shell:")} ${theme.bold(`$ ${cmd}`)} ${theme.faint("(/stop-shell or Alt+X)")}`,
            narrowText: `${theme.warning("⚙ $")} ${cmd} ${theme.faint("(/stop-shell)")}`,
            narrowThreshold: 50,
        });
    }

    // Hide the busy send-mode strip while a waiting approval/question banner is active (calmer design).
    if (options.busy && options.waiting !== true) {
        const label =
            options.sendMode === "steer"
                ? theme.warning("steer")
                : options.sendMode === "followUp"
                  ? theme.accent("queue")
                  : theme.danger("interrupt");
        const hint =
            options.sendMode === "steer"
                ? "after current tool"
                : options.sendMode === "followUp"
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

    return items;
}

/** Format attachment chips and active busy send-mode hint for the composer strip (pure, unit-testable). */
export function formatComposerChips(options: {
    attachments: readonly UploadedAttachment[];
    busy: boolean;
    sendMode: SendMode;
    sending?: boolean;
}): string[] {
    return buildComposerStripItems(options).map((item) => `${item.firstPrefix}${item.text}`);
}

/** Build the queued & held message strip items rendered above the composer. */
export function buildQueueStripItems(
    inbox: readonly Queued[],
    held: readonly HeldMessage[] = [],
): ComposerStripItem[] {
    const items: ComposerStripItem[] = [];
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

    return items;
}
