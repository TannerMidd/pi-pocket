/**
 * Shared fail-closed protocol contract, bounds, path/diff safety checks, wire codecs, and
 * canonical intent hashing for M5 P3 session transfer (`peer.transfer.v1`).
 *
 * Zero side effects: imported by source preview/export (`transfer-source.ts`), destination
 * admission/import (`transfer-dest.ts`), A-side client/relay (`relay-codec.ts`, `client.ts`),
 * and HTTP route handlers so every boundary enforces identical bounds and schemas independently.
 */
import { createHash } from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isThinkingLevel } from "../models.ts";
import { isEnvFile } from "../secrets.ts";
import { isPortableSecretPath } from "../workspace-access.ts";
import { parsePeerOperationKey, validatePositiveSessionId } from "./admission-codec.ts";
import { DOMAIN_OPERATION_INTENT, encodeCanonicalFrame } from "./canonical.ts";
import { isSafePeerWorktreeBranch } from "./fence.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    FORBIDDEN_PEER_TEXT,
    isLowerHex64,
    isPlainRecord,
    PeerProtocolError,
    validatePeerDisplayName,
    validatePeerModelId,
} from "./limits.ts";
import type { PeerCallerRole } from "./wire.ts";

/** Export payload format version. */
export const TRANSFER_EXPORT_VERSION = 1 as const;

/** Default and hard ceilings for portable transcript and Git diff transfer payloads. */
export const DEFAULT_TRANSFER_MAX_ENTRIES = 200;
export const DEFAULT_TRANSFER_MAX_ENTRY_BYTES = 16 * 1024;
export const DEFAULT_TRANSFER_MAX_TOTAL_BYTES = 512 * 1024;
export const DEFAULT_TRANSFER_MAX_GIT_FILES = 200;
export const DEFAULT_TRANSFER_MAX_GIT_DIFF_BYTES = 512 * 1024;

export const HARD_TRANSFER_MAX_ENTRIES = 200;
export const HARD_TRANSFER_MAX_ENTRY_BYTES = 16 * 1024;
export const HARD_TRANSFER_MAX_TOTAL_BYTES = 512 * 1024;
export const HARD_TRANSFER_MAX_GIT_FILES = 200;
export const HARD_TRANSFER_MAX_GIT_DIFF_BYTES = 512 * 1024;

/** Bounded raw history scan caps on source A so preview/export never walks unbounded history. */
export const DEFAULT_TRANSFER_MAX_RAW_SCAN_ENTRIES = 600;
export const HARD_TRANSFER_MAX_RAW_SCAN_ENTRIES = 1000;
export const DEFAULT_TRANSFER_MAX_RAW_SCAN_BYTES = 2 * 1024 * 1024;
export const HARD_TRANSFER_MAX_RAW_SCAN_BYTES = 4 * 1024 * 1024;

export const MAX_TRANSFER_TITLE_LENGTH = 120;
export const MAX_TRANSFER_BRANCH_LENGTH = 120;
export const MAX_TRANSFER_GIT_PATH_LENGTH = 512;
export const MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES = 1024;

export const TRANSFER_SHA1_HEX_RE = /^[0-9a-f]{40}$/;

/** Sensitive basenames forbidden in transferred Git diffs/trees on BOTH source and destination. */
export const TRANSFER_SENSITIVE_BASENAMES: ReadonlySet<string> = new Set([
    "auth.json",
    "config.json",
    "push.json",
    "identity.json",
    "links.json",
    "replay.sqlite",
    "replay.sqlite-wal",
    "replay.sqlite-shm",
    "pocket.sqlite",
    "pocket.sqlite-wal",
    "pocket.sqlite-shm",
    "credentials.json",
    ".worktreeinclude",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".dockercfg",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
]);

/** Sensitive file extensions forbidden in transferred Git diffs/trees on BOTH source and destination. */
export const TRANSFER_SENSITIVE_EXTENSIONS = [
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
] as const;

/** Exact allowed Git file modes for tracked text files (never symlinks 120000 or submodules 160000). */
export const ALLOWED_TRANSFER_GIT_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);

/** Exact destination choices bound into source preview, confirmationHash, and wire transfer. */
export interface PeerTransferDestinationChoice {
    readonly folder: string;
    readonly model: string;
    readonly includeGit: boolean;
    readonly thinking?: ModelThinkingLevel;
}

export interface PeerTransferTranscriptEntry {
    readonly id: number;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly truncated: boolean;
    readonly at: number | null;
}

export interface PeerTransferGitChangedFile {
    readonly path: string;
    readonly status: "added" | "modified" | "deleted";
    readonly added: number;
    readonly removed: number;
}

export interface PeerTransferGitSnapshot {
    readonly headSha: string;
    readonly branch: string;
    readonly changedFiles: readonly PeerTransferGitChangedFile[];
    readonly diffPatch: string;
    readonly diffBytes: number;
}

export interface PeerTransferExportPayload {
    readonly version: typeof TRANSFER_EXPORT_VERSION;
    readonly title: string;
    readonly entries: readonly PeerTransferTranscriptEntry[];
    readonly git: PeerTransferGitSnapshot | null;
}

/** Signed wire request body sent from A to `POST /peer/v1/sessions/transfer` on B. */
export interface PeerTransferWireRequest {
    readonly operationKey: string;
    readonly folder: string;
    readonly model: string;
    readonly thinking?: ModelThinkingLevel;
    readonly payload: PeerTransferExportPayload;
}

/** Signed compact wire response returned by `POST /peer/v1/sessions/transfer` on B. */
export interface PeerTransferWireReply {
    readonly op: "transfer";
    readonly sessionId: number;
    readonly importedEntries: number;
    readonly status: "executed" | "replayed";
    readonly worktreeBranch?: string;
}

/** Signed read-only receipt reconciliation lookup body sent to `POST /peer/v1/sessions/transfer`. */
export interface PeerTransferReceiptLookupWireRequest {
    readonly mode: "reconcile";
    readonly operationKey: string;
    readonly intentHash: string;
}

/** Signed compact reply returned by B for a read-only transfer receipt reconciliation lookup. */
export type PeerTransferReceiptLookupWireReply =
    | {
          readonly op: "transfer";
          readonly status: "replayed";
          readonly sessionId: number;
          readonly importedEntries: number;
          readonly worktreeBranch?: string;
      }
    | {
          readonly op: "transfer";
          readonly status: "not_found";
      };

/** Parsed per-file metadata from independent unified Git diff validation on B. */
export interface ParsedTransferPatchFile {
    readonly path: string;
    readonly status: "added" | "modified" | "deleted";
    readonly oldMode: string | null;
    readonly newMode: string | null;
}

const WIRE_REQUEST_KEYS = new Set(["operationKey", "folder", "model", "thinking", "payload"]);
const EXPORT_PAYLOAD_KEYS = new Set(["version", "title", "entries", "git"]);
const TRANSCRIPT_ENTRY_KEYS = new Set(["id", "role", "text", "truncated", "at"]);
const GIT_SNAPSHOT_KEYS = new Set(["headSha", "branch", "changedFiles", "diffPatch", "diffBytes"]);
const GIT_CHANGED_FILE_KEYS = new Set(["path", "status", "added", "removed"]);
const WIRE_REPLY_KEYS = new Set(["op", "sessionId", "importedEntries", "status", "worktreeBranch"]);
const RECEIPT_LOOKUP_WIRE_REQUEST_KEYS = new Set(["mode", "operationKey", "intentHash"]);
const RECEIPT_NOT_FOUND_WIRE_REPLY_KEYS = new Set(["op", "status"]);
const DIFF_GIT_HEADER_RE = /^diff --git a\/(.+) b\/(.+)$/;
const MODE_LINE_RE = /^(new file mode|deleted file mode|old mode|new mode) ([0-7]{6})$/;
const INDEX_LINE_RE = /^index [0-9a-f]+\.\.[0-9a-f]+(?: ([0-7]{6}))?$/;
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

function sha256Hex(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Pure fail-closed classification for a repository-relative Git path on both source and destination.
 * Rejects absolute/traversal/NUL/control paths, `.git`, `.gitmodules`, `.gitattributes`, `.env*`,
 * portable secret paths, and sensitive credential/key basenames or extensions.
 */
export function classifyUnsafeTransferGitPath(relPath: string): {
    readonly reason: "invalid" | "git_internal" | "submodule" | "secret";
    readonly message: string;
} | null {
    if (typeof relPath !== "string") {
        return { reason: "invalid", message: "Repository path must be a string." };
    }

    const normalized = relPath.normalize("NFC");

    if (
        normalized === "" ||
        normalized.length > MAX_TRANSFER_GIT_PATH_LENGTH ||
        normalized.startsWith("/") ||
        normalized.includes("\\") ||
        normalized.includes("\0") ||
        /[\x00-\x1f\x7f]/.test(normalized) ||
        FORBIDDEN_PEER_TEXT.test(normalized)
    ) {
        return {
            reason: "invalid",
            message: "Repository contains an unsafe relative file path.",
        };
    }

    const segments = normalized.split("/");

    for (const segment of segments) {
        const lower = segment.toLowerCase();

        if (segment === "" || segment === "." || segment === "..") {
            return {
                reason: "invalid",
                message: "Repository contains an invalid relative file path.",
            };
        }

        if (lower === ".git") {
            return {
                reason: "git_internal",
                message: "Repository changes touching .git internals cannot be transferred.",
            };
        }

        if (lower === ".gitmodules") {
            return {
                reason: "submodule",
                message:
                    "Repository contains dirty .gitmodules, which is not supported for transfer.",
            };
        }

        if (lower === ".gitattributes") {
            return {
                reason: "git_internal",
                message: "Repository changes touching .gitattributes cannot be transferred.",
            };
        }

        if (isEnvFile(segment)) {
            return {
                reason: "secret",
                message:
                    "Repository contains changes to an environment secret file, which cannot be transferred.",
            };
        }
    }

    if (isPortableSecretPath(`/${normalized}`)) {
        return {
            reason: "secret",
            message:
                "Repository contains changes to a protected secret path, which cannot be transferred.",
        };
    }

    const baseLower = segments[segments.length - 1]!.toLowerCase();

    if (
        TRANSFER_SENSITIVE_BASENAMES.has(baseLower) ||
        TRANSFER_SENSITIVE_EXTENSIONS.some((ext) => baseLower.endsWith(ext))
    ) {
        return {
            reason: "secret",
            message:
                "Repository contains changes to a sensitive configuration or credential file, which cannot be transferred.",
        };
    }

    return null;
}

function validateOneLineTransferText(value: unknown, maxChars: number, label: string): string {
    if (typeof value !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be text.`);
    }

    if (FORBIDDEN_PEER_TEXT.test(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be on one line without control, invisible, or direction characters.`,
        );
    }

    const trimmed = value.trim();
    const len = [...trimmed].length;

    if (len === 0 || len > maxChars) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be 1 to ${maxChars} characters.`,
        );
    }

    return trimmed;
}

function validateTransferEntry(value: unknown): PeerTransferTranscriptEntry {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Transfer entry must be an object.");
    }

    assertAllowedKeys(value, TRANSCRIPT_ENTRY_KEYS, "Transfer entry");

    const id = validatePositiveSessionId(value.id);

    if (value.role !== "user" && value.role !== "assistant") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer entry role must be 'user' or 'assistant'.",
        );
    }

    if (typeof value.text !== "string" || !value.text.isWellFormed() || value.text.includes("\0")) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer entry text must be valid UTF-8 text without NUL bytes.",
        );
    }

    if (Buffer.byteLength(value.text, "utf8") > HARD_TRANSFER_MAX_ENTRY_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Transfer entry exceeds the ${HARD_TRANSFER_MAX_ENTRY_BYTES}-byte limit.`,
        );
    }

    if (typeof value.truncated !== "boolean") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer entry truncated flag must be a boolean.",
        );
    }

    let at: number | null;

    if (value.at === null) {
        at = null;
    } else {
        at = assertSafeNonNegativeInt(value.at, "Transfer entry timestamp");
    }

    return Object.freeze({
        id,
        role: value.role,
        text: value.text,
        truncated: value.truncated,
        at,
    });
}

function validateTransferChangedFile(value: unknown): PeerTransferGitChangedFile {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer changed file entry must be an object.",
        );
    }

    assertAllowedKeys(value, GIT_CHANGED_FILE_KEYS, "Transfer changed file");

    if (typeof value.path !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Changed file path must be a string.");
    }

    const unsafe = classifyUnsafeTransferGitPath(value.path);

    if (unsafe !== null) {
        throw new PeerProtocolError(
            unsafe.reason === "secret" ? "TRANSFER_SECRET_REJECTED" : "TRANSFER_PATCH_REJECTED",
            unsafe.reason === "secret" ? 403 : 400,
            unsafe.message,
        );
    }

    if (value.status !== "added" && value.status !== "modified" && value.status !== "deleted") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Changed file status must be 'added', 'modified', or 'deleted'.",
        );
    }

    const added = assertSafeNonNegativeInt(value.added, "Changed file added lines");
    const removed = assertSafeNonNegativeInt(value.removed, "Changed file removed lines");

    return Object.freeze({
        path: value.path,
        status: value.status,
        added,
        removed,
    });
}

/**
 * Independently parse and strictly verify a unified Git diff patch BEFORE calling Git.
 * Rejects binary patches, renames/copies, symlinks (`120000`), submodules (`160000`),
 * unknown/unvalidated modes, quoted/mismatched paths, unsafe paths, and unexpected header lines.
 * Returns the exact list of files touched by the patch.
 */
export function parseAndValidateTransferPatch(
    diffPatch: string,
    changedFiles: readonly PeerTransferGitChangedFile[],
): readonly ParsedTransferPatchFile[] {
    if (diffPatch.includes("\0")) {
        throw new PeerProtocolError(
            "TRANSFER_PATCH_REJECTED",
            400,
            "Transfer patch contains NUL bytes.",
        );
    }

    if (changedFiles.length === 0) {
        if (diffPatch !== "") {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Transfer patch must be empty when no changed files are declared.",
            );
        }

        return Object.freeze([]);
    }

    if (diffPatch === "") {
        throw new PeerProtocolError(
            "TRANSFER_PATCH_REJECTED",
            400,
            "Transfer patch is empty despite declared changed files.",
        );
    }

    const lines = diffPatch.split("\n");

    // Trailing newline produces one final empty string element; ignore only that final empty element.
    if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
    }

    const parsedFiles: ParsedTransferPatchFile[] = [];
    const seenPaths = new Set<string>();
    let current:
        | {
              path: string;
              status: "added" | "modified" | "deleted";
              oldMode: string | null;
              newMode: string | null;
              sawMinusHeader: boolean;
              sawPlusHeader: boolean;
              inHunk: boolean;
          }
        | undefined;

    const finishCurrent = (): void => {
        if (current === undefined) {
            return;
        }

        if (current.oldMode !== null && !ALLOWED_TRANSFER_GIT_MODES.has(current.oldMode)) {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Transfer patch contains an unsupported Git file mode.",
            );
        }

        if (current.newMode !== null && !ALLOWED_TRANSFER_GIT_MODES.has(current.newMode)) {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Transfer patch contains an unsupported Git file mode.",
            );
        }

        // Empty added/deleted/mode-only files may omit `---`/`+++` when no hunks exist,
        // but if one of `---`/`+++` appeared, both must have appeared.
        if (current.sawMinusHeader !== current.sawPlusHeader) {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Transfer patch file headers are incomplete.",
            );
        }

        parsedFiles.push(
            Object.freeze({
                path: current.path,
                status: current.status,
                oldMode: current.oldMode,
                newMode: current.newMode,
            }),
        );
        current = undefined;
    };

    for (const line of lines) {
        if (line.startsWith("diff --git ")) {
            finishCurrent();

            const match = DIFF_GIT_HEADER_RE.exec(line);

            if (match === null) {
                throw new PeerProtocolError(
                    "TRANSFER_PATCH_REJECTED",
                    400,
                    "Transfer patch contains an unsupported diff header.",
                );
            }

            const leftPath = match[1]!;
            const rightPath = match[2]!;

            if (leftPath !== rightPath || leftPath.startsWith('"') || rightPath.startsWith('"')) {
                throw new PeerProtocolError(
                    "TRANSFER_PATCH_REJECTED",
                    400,
                    "Transfer patch paths must be unquoted and identical on both sides.",
                );
            }

            const unsafe = classifyUnsafeTransferGitPath(leftPath);

            if (unsafe !== null) {
                throw new PeerProtocolError(
                    unsafe.reason === "secret"
                        ? "TRANSFER_SECRET_REJECTED"
                        : "TRANSFER_PATCH_REJECTED",
                    unsafe.reason === "secret" ? 403 : 400,
                    unsafe.message,
                );
            }

            if (seenPaths.has(leftPath)) {
                throw new PeerProtocolError(
                    "TRANSFER_PATCH_REJECTED",
                    400,
                    "Transfer patch contains duplicate file sections.",
                );
            }

            seenPaths.add(leftPath);
            current = {
                path: leftPath,
                status: "modified",
                oldMode: null,
                newMode: null,
                sawMinusHeader: false,
                sawPlusHeader: false,
                inHunk: false,
            };
            continue;
        }

        if (current === undefined) {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Transfer patch contains unexpected preamble content.",
            );
        }

        if (current.inHunk) {
            if (
                line.startsWith("+") ||
                line.startsWith("-") ||
                line.startsWith(" ") ||
                line === "\\ No newline at end of file"
            ) {
                continue;
            }

            if (HUNK_HEADER_RE.test(line)) {
                continue;
            }

            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Transfer patch contains malformed hunk content.",
            );
        }

        if (line === "GIT binary patch" || /^Binary files .* differ$/.test(line)) {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Binary file patches are forbidden in session transfer.",
            );
        }

        if (
            line.startsWith("rename from ") ||
            line.startsWith("rename to ") ||
            line.startsWith("copy from ") ||
            line.startsWith("copy to ") ||
            line.startsWith("similarity index ") ||
            line.startsWith("dissimilarity index ")
        ) {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Rename or copy patch headers are forbidden in session transfer.",
            );
        }

        const modeMatch = MODE_LINE_RE.exec(line);

        if (modeMatch !== null) {
            const kind = modeMatch[1]!;
            const mode = modeMatch[2]!;

            if (!ALLOWED_TRANSFER_GIT_MODES.has(mode)) {
                throw new PeerProtocolError(
                    "TRANSFER_PATCH_REJECTED",
                    400,
                    "Transfer patch contains a forbidden or unsupported Git file mode.",
                );
            }

            if (kind === "new file mode") {
                current.status = "added";
                current.newMode = mode;
            } else if (kind === "deleted file mode") {
                current.status = "deleted";
                current.oldMode = mode;
            } else if (kind === "old mode") {
                current.oldMode = mode;
            } else {
                current.newMode = mode;
            }

            continue;
        }

        const indexMatch = INDEX_LINE_RE.exec(line);

        if (indexMatch !== null) {
            const mode = indexMatch[1];

            if (mode !== undefined) {
                if (!ALLOWED_TRANSFER_GIT_MODES.has(mode)) {
                    throw new PeerProtocolError(
                        "TRANSFER_PATCH_REJECTED",
                        400,
                        "Transfer patch index line contains an unsupported Git file mode.",
                    );
                }

                current.oldMode ??= mode;
                current.newMode ??= mode;
            }

            continue;
        }

        if (line.startsWith("--- ")) {
            const expected = current.status === "added" ? "--- /dev/null" : `--- a/${current.path}`;

            if (line !== expected) {
                throw new PeerProtocolError(
                    "TRANSFER_PATCH_REJECTED",
                    400,
                    "Transfer patch source header does not match declared path.",
                );
            }

            current.sawMinusHeader = true;
            continue;
        }

        if (line.startsWith("+++ ")) {
            const expected =
                current.status === "deleted" ? "+++ /dev/null" : `+++ b/${current.path}`;

            if (line !== expected) {
                throw new PeerProtocolError(
                    "TRANSFER_PATCH_REJECTED",
                    400,
                    "Transfer patch target header does not match declared path.",
                );
            }

            current.sawPlusHeader = true;
            continue;
        }

        if (HUNK_HEADER_RE.test(line)) {
            if (!current.sawMinusHeader || !current.sawPlusHeader) {
                throw new PeerProtocolError(
                    "TRANSFER_PATCH_REJECTED",
                    400,
                    "Transfer patch hunk appeared before file headers.",
                );
            }

            current.inHunk = true;
            continue;
        }

        throw new PeerProtocolError(
            "TRANSFER_PATCH_REJECTED",
            400,
            "Transfer patch contains an unsupported extended header line.",
        );
    }

    finishCurrent();

    if (parsedFiles.length !== changedFiles.length) {
        throw new PeerProtocolError(
            "TRANSFER_PATCH_REJECTED",
            400,
            "Transfer patch file count does not match declared changed files.",
        );
    }

    const declaredByPath = new Map(changedFiles.map((file) => [file.path, file]));

    for (const file of parsedFiles) {
        const declared = declaredByPath.get(file.path);

        if (declared === undefined || declared.status !== file.status) {
            throw new PeerProtocolError(
                "TRANSFER_PATCH_REJECTED",
                400,
                "Transfer patch entries do not match declared changed files.",
            );
        }
    }

    return Object.freeze(parsedFiles);
}

function validateTransferGitSnapshot(value: unknown): PeerTransferGitSnapshot {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Transfer git state must be an object.");
    }

    assertAllowedKeys(value, GIT_SNAPSHOT_KEYS, "Transfer git state");

    if (typeof value.headSha !== "string" || !TRANSFER_SHA1_HEX_RE.test(value.headSha)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer git headSha must be a 40-character lowercase hex SHA.",
        );
    }

    const branch = validateOneLineTransferText(
        value.branch,
        MAX_TRANSFER_BRANCH_LENGTH,
        "Transfer git branch",
    );

    if (!Array.isArray(value.changedFiles)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer git changedFiles must be a list.",
        );
    }

    if (value.changedFiles.length > HARD_TRANSFER_MAX_GIT_FILES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Transfer git state exceeds the ${HARD_TRANSFER_MAX_GIT_FILES}-file limit.`,
        );
    }

    const changedFiles: PeerTransferGitChangedFile[] = [];
    const seen = new Set<string>();

    for (const item of value.changedFiles) {
        const valid = validateTransferChangedFile(item);

        if (seen.has(valid.path)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Transfer git changedFiles contains duplicate paths.",
            );
        }

        seen.add(valid.path);
        changedFiles.push(valid);
    }

    if (typeof value.diffPatch !== "string" || !value.diffPatch.isWellFormed()) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer git diffPatch must be valid UTF-8 text.",
        );
    }

    const actualDiffBytes = Buffer.byteLength(value.diffPatch, "utf8");

    if (actualDiffBytes > HARD_TRANSFER_MAX_GIT_DIFF_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Transfer git diff exceeds the ${HARD_TRANSFER_MAX_GIT_DIFF_BYTES}-byte limit.`,
        );
    }

    const diffBytes = assertSafeNonNegativeInt(
        value.diffBytes,
        "Transfer git diffBytes",
        HARD_TRANSFER_MAX_GIT_DIFF_BYTES,
    );

    if (diffBytes !== actualDiffBytes) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer git diffBytes does not match actual diffPatch byte length.",
        );
    }

    parseAndValidateTransferPatch(value.diffPatch, changedFiles);

    return Object.freeze({
        headSha: value.headSha,
        branch,
        changedFiles: Object.freeze(changedFiles),
        diffPatch: value.diffPatch,
        diffBytes,
    });
}

/** Independently validate a portable transfer export payload on either A or B. */
export function validatePeerTransferExportPayload(value: unknown): PeerTransferExportPayload {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Transfer payload must be an object.");
    }

    assertAllowedKeys(value, EXPORT_PAYLOAD_KEYS, "Transfer payload");

    if (value.version !== TRANSFER_EXPORT_VERSION) {
        throw new PeerProtocolError(
            "TRANSFER_UNSUPPORTED",
            400,
            "Unsupported session transfer payload version.",
        );
    }

    const title = validateOneLineTransferText(
        value.title,
        MAX_TRANSFER_TITLE_LENGTH,
        "Transfer title",
    );

    if (!Array.isArray(value.entries)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Transfer entries must be a list.");
    }

    if (value.entries.length > HARD_TRANSFER_MAX_ENTRIES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Transfer transcript exceeds the ${HARD_TRANSFER_MAX_ENTRIES}-entry limit.`,
        );
    }

    const entries: PeerTransferTranscriptEntry[] = [];
    let totalBytes = 0;
    let prevId = 0;

    for (const rawEntry of value.entries) {
        const entry = validateTransferEntry(rawEntry);

        if (entry.id <= prevId) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Transfer entries must have strictly increasing ids.",
            );
        }

        prevId = entry.id;
        totalBytes += Buffer.byteLength(entry.text, "utf8");

        if (totalBytes > HARD_TRANSFER_MAX_TOTAL_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                `Transfer transcript exceeds the ${HARD_TRANSFER_MAX_TOTAL_BYTES}-byte limit.`,
            );
        }

        entries.push(entry);
    }

    const git = value.git === null ? null : validateTransferGitSnapshot(value.git);

    return Object.freeze({
        version: TRANSFER_EXPORT_VERSION,
        title,
        entries: Object.freeze(entries),
        git,
    });
}

/** Independently validate the signed wire request body for `POST /peer/v1/sessions/transfer`. */
export function validatePeerTransferWireRequest(value: unknown): PeerTransferWireRequest {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Transfer request must be an object.");
    }

    assertAllowedKeys(value, WIRE_REQUEST_KEYS, "Transfer request");

    const operationKey = parsePeerOperationKey(value.operationKey).token;
    const folder = validatePeerDisplayName(value.folder, "Folder label");
    const model = validatePeerModelId(value.model);
    let thinking: ModelThinkingLevel | undefined;

    if (value.thinking !== undefined) {
        if (!isThinkingLevel(value.thinking)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Transfer thinking level is invalid.",
            );
        }

        thinking = value.thinking;
    }

    const payload = validatePeerTransferExportPayload(value.payload);

    return Object.freeze({
        operationKey,
        folder,
        model,
        ...(thinking === undefined ? {} : { thinking }),
        payload,
    });
}

/** Validate the signed compact reply from `POST /peer/v1/sessions/transfer`. */
export function validatePeerTransferWireReply(value: unknown): PeerTransferWireReply {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Transfer response must be an object.",
        );
    }

    assertAllowedKeys(value, WIRE_REPLY_KEYS, "Transfer response");

    if (value.op !== "transfer") {
        throw new PeerProtocolError("UNVERIFIED_RESPONSE", 502, "Transfer response op mismatch.");
    }

    const sessionId = validatePositiveSessionId(value.sessionId);
    const importedEntries = assertSafeNonNegativeInt(
        value.importedEntries,
        "Transfer importedEntries",
        HARD_TRANSFER_MAX_ENTRIES,
    );

    if (value.status !== "executed" && value.status !== "replayed") {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Transfer response status is invalid.",
        );
    }

    let worktreeBranch: string | undefined;

    if (value.worktreeBranch !== undefined) {
        if (!isSafePeerWorktreeBranch(value.worktreeBranch)) {
            throw new PeerProtocolError(
                "UNVERIFIED_RESPONSE",
                502,
                "Transfer response worktreeBranch is invalid.",
            );
        }

        worktreeBranch = value.worktreeBranch;
    }

    return Object.freeze({
        op: "transfer",
        sessionId,
        importedEntries,
        status: value.status,
        ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
    });
}

/** Validate the signed read-only receipt lookup request for `POST /peer/v1/sessions/transfer`. */
export function validatePeerTransferReceiptLookupWireRequest(
    value: unknown,
): PeerTransferReceiptLookupWireRequest {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer receipt lookup request must be an object.",
        );
    }

    assertAllowedKeys(value, RECEIPT_LOOKUP_WIRE_REQUEST_KEYS, "Transfer receipt lookup request");

    if (value.mode !== "reconcile") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer receipt lookup mode must be 'reconcile'.",
        );
    }

    const operationKey = parsePeerOperationKey(value.operationKey).token;

    if (!isLowerHex64(value.intentHash)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer receipt lookup intentHash must be a 64-character lowercase hex SHA-256.",
        );
    }

    return Object.freeze({
        mode: "reconcile",
        operationKey,
        intentHash: value.intentHash,
    });
}

/** Validate the signed compact reply from a read-only transfer receipt lookup on B. */
export function validatePeerTransferReceiptLookupWireReply(
    value: unknown,
): PeerTransferReceiptLookupWireReply {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Transfer receipt response must be an object.",
        );
    }

    if (value.status === "not_found") {
        assertAllowedKeys(value, RECEIPT_NOT_FOUND_WIRE_REPLY_KEYS, "Transfer receipt response");

        if (value.op !== "transfer") {
            throw new PeerProtocolError(
                "UNVERIFIED_RESPONSE",
                502,
                "Transfer receipt response op mismatch.",
            );
        }

        return Object.freeze({
            op: "transfer",
            status: "not_found",
        });
    }

    const reply = validatePeerTransferWireReply(value);

    if (reply.status !== "replayed") {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Transfer receipt lookup cannot return a newly executed transfer.",
        );
    }

    return Object.freeze({
        op: "transfer",
        status: "replayed",
        sessionId: reply.sessionId,
        importedEntries: reply.importedEntries,
        ...(reply.worktreeBranch === undefined ? {} : { worktreeBranch: reply.worktreeBranch }),
    });
}

/**
 * Canonical SHA-256 digest of a validated portable transfer export payload (non-secret; never
 * stores raw transcript or Git diff text).
 */
export function hashPeerTransferPayload(payload: PeerTransferExportPayload): string {
    const valid = validatePeerTransferExportPayload(payload);

    return sha256Hex(
        Buffer.from(
            JSON.stringify({
                version: valid.version,
                title: valid.title,
                entries: valid.entries.map((entry) => ({
                    id: entry.id,
                    role: entry.role,
                    text: entry.text,
                    truncated: entry.truncated,
                    at: entry.at,
                })),
                git:
                    valid.git === null
                        ? null
                        : {
                              headSha: valid.git.headSha,
                              branch: valid.git.branch,
                              changedFiles: valid.git.changedFiles.map((file) => ({
                                  path: file.path,
                                  status: file.status,
                                  added: file.added,
                                  removed: file.removed,
                              })),
                              diffPatch: valid.git.diffPatch,
                              diffBytes: valid.git.diffBytes,
                          },
            }),
            "utf8",
        ),
    );
}

/**
 * Canonical SHA-256 intent hash derived from destination choices + precomputed `payloadDigest`,
 * enabling read-only receipt reconciliation without persisting or re-exporting raw payloads.
 */
export function hashPeerTransferIntentFromDigest(input: {
    readonly operationKey: string;
    readonly folder: string;
    readonly model: string;
    readonly thinking?: ModelThinkingLevel;
    readonly payloadDigest: string;
    readonly role?: PeerCallerRole;
}): string {
    const operationKey = parsePeerOperationKey(input.operationKey).token;
    const folder = validatePeerDisplayName(input.folder, "Folder label");
    const model = validatePeerModelId(input.model);
    let thinking: ModelThinkingLevel | undefined;

    if (input.thinking !== undefined) {
        if (!isThinkingLevel(input.thinking)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Transfer thinking level is invalid.",
            );
        }

        thinking = input.thinking;
    }

    if (!isLowerHex64(input.payloadDigest)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Transfer payloadDigest must be a 64-character lowercase hex SHA-256.",
        );
    }

    const role = input.role ?? "person";

    if (role !== "person" && role !== "agent") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Transfer caller role is invalid.");
    }

    return sha256Hex(
        encodeCanonicalFrame(DOMAIN_OPERATION_INTENT, [
            "transfer",
            operationKey,
            folder,
            model,
            thinking ?? "",
            input.payloadDigest,
            role,
        ]),
    );
}

/**
 * Canonical SHA-256 intent hash for a `transfer` operation key, binding caller role,
 * operationKey, destination folder/model/thinking, and every field of the validated payload
 * (never stored in plaintext in receipts or audit logs).
 */
export function hashPeerTransferIntent(
    request: PeerTransferWireRequest,
    role: PeerCallerRole = "person",
): string {
    const valid = validatePeerTransferWireRequest(request);
    const payloadDigest = hashPeerTransferPayload(valid.payload);

    return hashPeerTransferIntentFromDigest({
        operationKey: valid.operationKey,
        folder: valid.folder,
        model: valid.model,
        ...(valid.thinking === undefined ? {} : { thinking: valid.thinking }),
        payloadDigest,
        role,
    });
}
