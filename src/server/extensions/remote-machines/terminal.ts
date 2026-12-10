/**
 * Bounded, inert human-owner SSH terminal sessions over pinned `MachineConnections.openTerminal`.
 *
 * Security invariants:
 * - Never accepts caller-supplied program argv or environment overrides (production uses the
 *   remote login shell with fixed `TERM=dumb`; `fixedArgv` is a constructor-only test hook).
 * - Decodes PTY bytes with one per-session streaming pipeline shared across pre-open `onData`,
 *   steady-state output, and final EOF flush: streaming UTF-8 `TextDecoder`, bounded streaming
 *   hidden-value redaction before and after escape/control normalization (holding back only exact
 *   hidden-value prefixes up to `MAX_HIDDEN`), streaming ANSI/VT escape carry (up to 64 chars),
 *   split CR/LF normalization, unsafe control/bidi removal, and bounded fail-closed streaming
 *   Tailscale check URL scrubbing.
 * - Binds every session to `(machineId, ownerId, pinKey, sessionId, capability)` with constant-time
 *   capability verification; any pin mismatch immediately kills the PTY, wipes buffers, and throws
 *   `HttpError(409)`.
 * - Enforces per-machine and global concurrency limits, input/output byte caps, idle timeout
 *   (not reset by `read()`), hard lifetime timeout, and immediate teardown on invalidation/close.
 * - Stores zero raw bytes, zero disk files, zero audit rows, and zero history.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { HttpError } from "../../errors.ts";
import { MAX_HIDDEN } from "../../hidden.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    RemoteError,
    type RemoteTerminalHandle,
} from "./connections.ts";
import type { RemoteMachinesRuntime } from "./runtime.ts";
import { scrubTailscaleCheckUrls, TailscaleUrlStreamScrubber } from "./tailscale-check.ts";

/** Default terminal width in columns. */
export const DEFAULT_TERMINAL_COLS = 80;
/** Default terminal height in rows. */
export const DEFAULT_TERMINAL_ROWS = 24;
/** Minimum permitted terminal width in columns. */
export const MIN_TERMINAL_COLS = 20;
/** Maximum permitted terminal width in columns. */
export const MAX_TERMINAL_COLS = 200;
/** Minimum permitted terminal height in rows. */
export const MIN_TERMINAL_ROWS = 5;
/** Maximum permitted terminal height in rows. */
export const MAX_TERMINAL_ROWS = 60;
/** Default maximum UTF-8 bytes accepted in one input write (4 KiB). */
export const DEFAULT_TERMINAL_MAX_INPUT_BYTES = 4096;
/** Default rolling sanitized output buffer cap per session (64 KiB). */
export const DEFAULT_TERMINAL_MAX_OUTPUT_BYTES = 65_536;
/** Default maximum sanitized UTF-8 bytes returned in one read response (16 KiB). */
export const DEFAULT_TERMINAL_MAX_CHUNK_BYTES = 16_384;
/** Default idle timeout before closing an inactive PTY (5 minutes). */
export const DEFAULT_TERMINAL_IDLE_TIMEOUT_MS = 300_000;
/** Default hard wall-clock lifetime cap for one terminal session (30 minutes). */
export const DEFAULT_TERMINAL_MAX_LIFETIME_MS = 1_800_000;
/** Default timeout waiting for `openTerminal` to start the remote PTY (15 seconds). */
export const DEFAULT_TERMINAL_OPEN_TIMEOUT_MS = 15_000;
/** Default maximum long-poll wait duration for one `read()` call (5 seconds). */
export const DEFAULT_TERMINAL_MAX_READ_WAIT_MS = 5_000;
/** Default post-exit drain window for the same valid capability to read final output (15 seconds). */
export const DEFAULT_TERMINAL_EXIT_DRAIN_MS = 15_000;
/** Default maximum concurrent active PTYs per remote machine. */
export const DEFAULT_TERMINAL_MAX_PER_MACHINE = 1;
/** Default maximum concurrent active PTYs globally across all machines. */
export const DEFAULT_TERMINAL_MAX_TOTAL = 2;

/** Fixed remote environment passed to `openTerminal`; never accepts caller or host env. */
export const TERMINAL_FIXED_ENV: Readonly<Record<string, string>> = Object.freeze({
    TERM: "dumb",
});

/** POSIX platforms supported for remote human terminal PTY sessions. */
export const SUPPORTED_TERMINAL_PLATFORMS = new Set(["linux", "darwin", "android"]);

export interface RemoteTerminalLimits {
    readonly maxInputBytes?: number;
    readonly maxOutputBytes?: number;
    readonly maxChunkBytes?: number;
    readonly idleTimeoutMs?: number;
    readonly maxLifetimeMs?: number;
    readonly openTimeoutMs?: number;
    readonly maxReadWaitMs?: number;
    readonly exitDrainMs?: number;
    readonly maxPerMachine?: number;
    readonly maxTotal?: number;
    /** Test-only fixed argv override (never accepted from HTTP callers). */
    readonly fixedArgv?: readonly string[];
    /** Invoked synchronously whenever active PTY state changes for a machine (M5 conservative writer exclusion). */
    readonly onActiveChanged?: (machineId: string) => void;
}

export interface TerminalPublicLimits {
    readonly maxInputBytes: number;
    readonly maxOutputBytes: number;
    readonly idleTimeoutMs: number;
    readonly minCols: number;
    readonly maxCols: number;
    readonly minRows: number;
    readonly maxRows: number;
}

export interface TerminalOpenRequest {
    readonly machineId: string;
    readonly ownerId: string;
    readonly pinKey: string;
    readonly cwd: string;
    readonly platform?: string;
    readonly cols: number;
    readonly rows: number;
    readonly signal?: AbortSignal;
    readonly assertAuthorized: () => void;
}

export type TerminalOpenResult =
    | {
          readonly ok: true;
          readonly machineId: string;
          readonly sessionId: string;
          readonly capability: string;
          readonly cwd: string;
          readonly cols: number;
          readonly rows: number;
          readonly output: string;
          readonly nextSeq: number;
          readonly truncated: boolean;
          readonly closed: boolean;
          readonly exitCode?: number;
          readonly closeReason?: string;
          readonly limits: TerminalPublicLimits;
      }
    | {
          readonly ok: false;
          readonly kind: "unavailable";
          readonly machineId: string;
          readonly reason: string;
      };

export interface TerminalSessionAuth {
    readonly machineId: string;
    readonly ownerId: string;
    readonly pinKey: string;
    readonly sessionId: string;
    readonly capability: string;
    readonly assertAuthorized: () => void;
}

export interface TerminalReadRequest extends TerminalSessionAuth {
    readonly afterSeq: number;
    readonly waitMs: number;
    readonly signal?: AbortSignal;
}

export interface TerminalReadResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly output: string;
    readonly nextSeq: number;
    readonly truncated: boolean;
    readonly closed: boolean;
    readonly exitCode?: number;
    readonly closeReason?: string;
}

export interface TerminalInputRequest extends TerminalSessionAuth {
    readonly data: string;
}

export interface TerminalInputResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly acceptedBytes: number;
}

export interface TerminalResizeRequest extends TerminalSessionAuth {
    readonly cols: number;
    readonly rows: number;
}

export interface TerminalResizeResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly cols: number;
    readonly rows: number;
}

export interface TerminalCloseResult {
    readonly ok: true;
    readonly machineId: string;
    readonly sessionId: string;
    readonly closed: true;
}

interface ResolvedTerminalLimits {
    readonly maxInputBytes: number;
    readonly maxOutputBytes: number;
    readonly maxChunkBytes: number;
    readonly idleTimeoutMs: number;
    readonly maxLifetimeMs: number;
    readonly openTimeoutMs: number;
    readonly maxReadWaitMs: number;
    readonly exitDrainMs: number;
    readonly maxPerMachine: number;
    readonly maxTotal: number;
    readonly fixedArgv?: readonly string[];
    readonly onActiveChanged?: (machineId: string) => void;
}

/** Runtime subset required by `RemoteTerminalManager`, with optional streaming safe-cut and busy checks. */
export type RemoteTerminalRuntime = Pick<
    RemoteMachinesRuntime,
    "connections" | "redact" | "cleanText"
> & {
    readonly redactSafe?: (text: string) => number;
    readonly hasBusySession?: (machineId: string) => boolean;
};

/** Maximum trailing characters carried across chunk boundaries to complete a split escape sequence. */
const MAX_ESCAPE_CARRY_CHARS = 64;

/** Maximum trailing characters held by one streaming hidden-value redactor stage. */
const MAX_HIDDEN_CARRY_CHARS = MAX_HIDDEN;

/**
 * Matches ANSI/VT escape sequences (complete or unterminated at end of chunk):
 * - OSC (`ESC ] ... BEL|ST|$`)
 * - DCS / SOS / PM / APC (`ESC P|X|^|_ ... ST|$`)
 * - C1 string controls (`0x90|0x98|0x9d|0x9e|0x9f ... ST|BEL|$`)
 * - CSI (`ESC [ ... final` and C1 `0x9b ... final`, plus unterminated CSI at end)
 * - Intermediate + final ESC sequences (`ESC [ -/]+ [0-~]` or unterminated at end)
 * - 2-byte ESC sequences (`ESC <final>` excluding multi-byte introducers)
 */
const TERMINAL_ESCAPES =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|[\x90\x98\x9d\x9e\x9f][^\x07\x9c\x1b]*(?:\x9c|\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|(?:\x1b\[|\x9b)[0-?]*[ -/]*$|\x1b[ -/]+[0-~]|\x1b[ -/]+$|\x1b(?![\[\]PX^_])[0-~]/g;

/** Matches an incomplete ANSI/VT escape sequence anchored at the end of a chunk. */
const TRAILING_INCOMPLETE_ESCAPE =
    /(?:\x1b\[|\x9b)[0-?]*[ -/]*$|\x1b\][^\x07\x1b]*\x1b?$|\x1b[PX^_][^\x1b]*\x1b?$|[\x90\x98\x9d\x9e\x9f][^\x07\x9c\x1b]*\x1b?$|\x1b[ -/]+$|\x1b$/;

/** Remaining control characters (preserving `\n` and `\t`), bidi controls, and Unicode line separators. */
const UNSAFE_TERMINAL_CONTROLS =
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu;

const SESSION_NOT_FOUND_MESSAGE = "Terminal session not found or no longer active.";
const PIN_MISMATCH_MESSAGE =
    "Machine configuration, host-key trust, or owner authorization changed. The terminal session was closed.";
const UNSUPPORTED_PLATFORM_MESSAGE =
    "Human terminal is only available on supported POSIX remote machines (Linux, macOS, Android/Termux).";

function makeAbortError(message = "Aborted"): Error {
    const error = new Error(message);

    error.name = "AbortError";

    return error;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
        return Math.floor(value);
    }

    return fallback;
}

function resolveNonNegativeInt(value: number | undefined, fallback: number): number {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
    }

    return fallback;
}

function resolveLimits(overrides?: RemoteTerminalLimits): ResolvedTerminalLimits {
    return {
        maxInputBytes: resolvePositiveInt(
            overrides?.maxInputBytes,
            DEFAULT_TERMINAL_MAX_INPUT_BYTES,
        ),
        maxOutputBytes: resolvePositiveInt(
            overrides?.maxOutputBytes,
            DEFAULT_TERMINAL_MAX_OUTPUT_BYTES,
        ),
        maxChunkBytes: resolvePositiveInt(
            overrides?.maxChunkBytes,
            DEFAULT_TERMINAL_MAX_CHUNK_BYTES,
        ),
        idleTimeoutMs: resolvePositiveInt(
            overrides?.idleTimeoutMs,
            DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
        ),
        maxLifetimeMs: resolvePositiveInt(
            overrides?.maxLifetimeMs,
            DEFAULT_TERMINAL_MAX_LIFETIME_MS,
        ),
        openTimeoutMs: resolvePositiveInt(
            overrides?.openTimeoutMs,
            DEFAULT_TERMINAL_OPEN_TIMEOUT_MS,
        ),
        maxReadWaitMs: resolveNonNegativeInt(
            overrides?.maxReadWaitMs,
            DEFAULT_TERMINAL_MAX_READ_WAIT_MS,
        ),
        exitDrainMs: resolveNonNegativeInt(overrides?.exitDrainMs, DEFAULT_TERMINAL_EXIT_DRAIN_MS),
        maxPerMachine: resolvePositiveInt(
            overrides?.maxPerMachine,
            DEFAULT_TERMINAL_MAX_PER_MACHINE,
        ),
        maxTotal: resolvePositiveInt(overrides?.maxTotal, DEFAULT_TERMINAL_MAX_TOTAL),
        ...(overrides?.fixedArgv === undefined ? {} : { fixedArgv: [...overrides.fixedArgv] }),
        ...(overrides?.onActiveChanged === undefined
            ? {}
            : { onActiveChanged: overrides.onActiveChanged }),
    };
}

function validateDimensions(
    cols: unknown,
    rows: unknown,
): { readonly cols: number; readonly rows: number } {
    if (
        typeof cols !== "number" ||
        !Number.isInteger(cols) ||
        cols < MIN_TERMINAL_COLS ||
        cols > MAX_TERMINAL_COLS
    ) {
        throw new HttpError(
            400,
            `Terminal columns must be an integer between ${MIN_TERMINAL_COLS} and ${MAX_TERMINAL_COLS}.`,
        );
    }

    if (
        typeof rows !== "number" ||
        !Number.isInteger(rows) ||
        rows < MIN_TERMINAL_ROWS ||
        rows > MAX_TERMINAL_ROWS
    ) {
        throw new HttpError(
            400,
            `Terminal rows must be an integer between ${MIN_TERMINAL_ROWS} and ${MAX_TERMINAL_ROWS}.`,
        );
    }

    return { cols, rows };
}

function capabilityMatches(expected: Buffer, actual: string): boolean {
    if (typeof actual !== "string" || expected.length === 0) {
        return false;
    }

    const actualBuf = Buffer.from(actual, "utf8");

    if (actualBuf.length !== expected.length) {
        return false;
    }

    return timingSafeEqual(expected, actualBuf);
}

/**
 * Split a trailing incomplete ANSI/VT escape sequence (up to `MAX_ESCAPE_CARRY_CHARS`) from a
 * decoded chunk so escape sequences split across PTY chunks never leak partial control garbage.
 */
function splitTrailingIncompleteEscape(text: string): {
    readonly ready: string;
    readonly carry: string;
} {
    if (text.length === 0) {
        return { ready: "", carry: "" };
    }

    const sliceStart = Math.max(0, text.length - MAX_ESCAPE_CARRY_CHARS);
    const tail = text.slice(sliceStart);
    const match = TRAILING_INCOMPLETE_ESCAPE.exec(tail);

    if (match === null) {
        return { ready: text, carry: "" };
    }

    const splitAt = sliceStart + match.index;

    return {
        ready: text.slice(0, splitAt),
        carry: text.slice(splitAt),
    };
}

/**
 * Sanitize untrusted remote PTY text into inert plain text:
 * redacts hidden values and scrubs Tailscale check URLs before and after stripping all ANSI/VT
 * escapes, normalizes CR/CRLF to LF, and strips unsafe controls, bidi overrides, and line separators
 * while preserving `\n` and `\t`.
 */
export function sanitizeTerminalOutput(text: string, redact?: (value: string) => string): string {
    if (text.length === 0) {
        return "";
    }

    let out = redact ? redact(text) : text;

    out = scrubTailscaleCheckUrls(out);
    out = out.replace(TERMINAL_ESCAPES, "");
    out = out.replace(/\r\n?/g, "\n");
    out = out.replace(UNSAFE_TERMINAL_CONTROLS, "");
    out = scrubTailscaleCheckUrls(out);

    if (redact) {
        out = redact(out);
    }

    return out;
}

function clampSafeCut(cut: number, length: number): number {
    if (!Number.isFinite(cut) || cut <= 0) {
        return 0;
    }

    if (cut >= length) {
        return length;
    }

    return Math.floor(cut);
}

/**
 * Bounded streaming hidden-value redactor backed by `redact` and optional `redactSafe`
 * (`HiddenValues.safe`).
 *
 * When `redactSafe` is present, holds back only exact prefixes of registered hidden values (up to
 * `MAX_HIDDEN` characters) so normal prompts emit immediately while hidden values split across
 * arbitrary chunks never reconstruct. When `redactSafe` is absent (legacy mock runtimes), redacts
 * each chunk directly without blocking interactive prompts.
 */
class StreamingHiddenRedactor {
    readonly #redact: (text: string) => string;
    readonly #redactSafe?: (text: string) => number;
    #pending = "";

    constructor(redact: (text: string) => string, redactSafe?: (text: string) => number) {
        this.#redact = redact;

        if (redactSafe !== undefined) {
            this.#redactSafe = redactSafe;
        }
    }

    push(chunk: string): string {
        if (chunk.length === 0) {
            return "";
        }

        if (this.#redactSafe === undefined) {
            return this.#redact(chunk);
        }

        const combined = `${this.#pending}${chunk}`;

        this.#pending = "";

        const rawCut = clampSafeCut(this.#redactSafe(combined), combined.length);

        if (combined.length - rawCut <= MAX_HIDDEN_CARRY_CHARS) {
            const ready = combined.slice(0, rawCut);

            this.#pending = combined.slice(rawCut);

            return ready.length > 0 ? this.#redact(ready) : "";
        }

        // Bounded overflow path (e.g. long self-overlapping runs): redact complete matches first so
        // `spans` cannot chain past `MAX_HIDDEN_CARRY_CHARS`, then re-check the tail.
        const redacted = this.#redact(combined);
        let safeCut = clampSafeCut(this.#redactSafe(redacted), redacted.length);

        if (redacted.length - safeCut > MAX_HIDDEN_CARRY_CHARS) {
            safeCut = redacted.length - MAX_HIDDEN_CARRY_CHARS;

            if (safeCut > 0 && safeCut < redacted.length) {
                const prevCode = redacted.charCodeAt(safeCut - 1);

                if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
                    safeCut += 1;
                }
            }
        }

        const ready = redacted.slice(0, safeCut);

        this.#pending = redacted.slice(safeCut);

        return ready;
    }

    flush(): string {
        if (this.#pending.length === 0) {
            return "";
        }

        const tail = this.#pending;

        this.#pending = "";

        return this.#redact(tail);
    }

    wipe(): void {
        this.#pending = "";
    }
}

/**
 * Per-session streaming PTY sanitizer shared across pre-open `onData`, steady-state output, and
 * final EOF flush.
 *
 * Pipeline order:
 * 1. Streaming UTF-8 `TextDecoder`
 * 2. Pre-normalization streaming hidden-value redaction (catches raw secrets containing escapes/CR)
 * 3. Streaming ANSI/VT escape carry (<= 64 chars) + escape stripping + split CR/LF + control strip
 * 4. Bounded fail-closed streaming Tailscale check URL scrubbing
 * 5. Post-normalization streaming hidden-value redaction (catches secrets split by escapes/controls)
 */
class TerminalOutputSanitizer {
    readonly #decoder = new TextDecoder("utf-8", { fatal: false });
    readonly #rawHidden: StreamingHiddenRedactor;
    readonly #tailscale = new TailscaleUrlStreamScrubber();
    readonly #cleanHidden: StreamingHiddenRedactor;
    #escapeCarry = "";
    #trailingCr = false;
    #wiped = false;

    constructor(redact: (text: string) => string, redactSafe?: (text: string) => number) {
        this.#rawHidden = new StreamingHiddenRedactor(redact, redactSafe);
        this.#cleanHidden = new StreamingHiddenRedactor(redact, redactSafe);
    }

    push(bytes: Uint8Array): string {
        if (this.#wiped || bytes.byteLength === 0) {
            return "";
        }

        const decoded = this.#decoder.decode(bytes, { stream: true });

        if (decoded.length === 0) {
            return "";
        }

        return this.#pushDecoded(decoded);
    }

    flush(): string {
        if (this.#wiped) {
            return "";
        }

        const pieces: string[] = [];

        const pushPiece = (chunk: string): void => {
            if (chunk.length > 0) {
                pieces.push(chunk);
            }
        };

        const decodedTail = this.#decoder.decode();

        if (decodedTail.length > 0) {
            pushPiece(this.#pushDecoded(decodedTail));
        }

        const rawTail = this.#rawHidden.flush();

        if (rawTail.length > 0) {
            pushPiece(this.#pushAfterRawHidden(rawTail));
        }

        const normalizedTail = this.#flushEscapeNormalizer();

        if (normalizedTail.length > 0) {
            pushPiece(this.#pushAfterNormalize(normalizedTail));
        }

        const tailscaleTail = this.#tailscale.flush();

        if (tailscaleTail.length > 0) {
            pushPiece(this.#cleanHidden.push(tailscaleTail));
        }

        pushPiece(this.#cleanHidden.flush());

        return pieces.join("");
    }

    wipe(): void {
        this.#wiped = true;
        this.#escapeCarry = "";
        this.#trailingCr = false;
        this.#rawHidden.wipe();
        this.#tailscale.wipe();
        this.#cleanHidden.wipe();

        try {
            this.#decoder.decode();
        } catch {
            // Ignore decoder reset errors during wipe.
        }
    }

    #pushDecoded(decoded: string): string {
        const afterRawHidden = this.#rawHidden.push(decoded);

        if (afterRawHidden.length === 0) {
            return "";
        }

        return this.#pushAfterRawHidden(afterRawHidden);
    }

    #pushAfterRawHidden(text: string): string {
        const normalized = this.#pushEscapeNormalizer(text);

        if (normalized.length === 0) {
            return "";
        }

        return this.#pushAfterNormalize(normalized);
    }

    #pushAfterNormalize(text: string): string {
        const scrubbed = this.#tailscale.push(text);

        if (scrubbed.length === 0) {
            return "";
        }

        return this.#cleanHidden.push(scrubbed);
    }

    #pushEscapeNormalizer(text: string): string {
        if (text.length === 0) {
            return "";
        }

        const combined = `${this.#escapeCarry}${text}`;
        const { ready, carry } = splitTrailingIncompleteEscape(combined);

        this.#escapeCarry = carry;

        if (ready.length === 0) {
            return "";
        }

        return this.#normalizeCompleted(ready, false);
    }

    #flushEscapeNormalizer(): string {
        const carry = this.#escapeCarry;

        this.#escapeCarry = "";

        return this.#normalizeCompleted(carry, true);
    }

    #normalizeCompleted(text: string, flush: boolean): string {
        let out = text.length === 0 ? "" : text.replace(TERMINAL_ESCAPES, "");

        if (this.#trailingCr) {
            out = `\r${out}`;
            this.#trailingCr = false;
        }

        if (!flush && out.endsWith("\r")) {
            this.#trailingCr = true;
            out = out.slice(0, -1);
        }

        if (out.length === 0) {
            return "";
        }

        out = out.replace(/\r\n?/g, "\n");
        out = out.replace(UNSAFE_TERMINAL_CONTROLS, "");

        return out;
    }
}

/**
 * Rolling UTF-8 byte-bounded sanitized output buffer with monotonic sequence offsets.
 *
 * Guarantees valid UTF-8 boundaries on both front eviction and chunked reads, and wipes all
 * references on teardown.
 */
class RollingOutputBuffer {
    readonly #maxBytes: number;
    readonly #chunks: Buffer[] = [];
    #bufferedBytes = 0;
    #baseSeq = 0;

    constructor(maxBytes: number) {
        this.#maxBytes = maxBytes;
    }

    get baseSeq(): number {
        return this.#baseSeq;
    }

    get endSeq(): number {
        return this.#baseSeq + this.#bufferedBytes;
    }

    hasUnread(afterSeq: number): boolean {
        return afterSeq < this.endSeq;
    }

    append(sanitizedText: string): boolean {
        if (sanitizedText.length === 0) {
            return false;
        }

        const buf = Buffer.from(sanitizedText, "utf8");

        if (buf.length === 0) {
            return false;
        }

        this.#chunks.push(buf);
        this.#bufferedBytes += buf.length;
        this.#trimToLimit();

        return true;
    }

    read(
        afterSeq: number,
        maxChunkBytes: number,
    ): { readonly output: string; readonly nextSeq: number; readonly truncated: boolean } {
        const endSeq = this.endSeq;
        const truncated = afterSeq < this.#baseSeq;
        const effectiveStart = Math.max(afterSeq, this.#baseSeq);

        if (effectiveStart >= endSeq) {
            return { output: "", nextSeq: endSeq, truncated };
        }

        const relStart = effectiveStart - this.#baseSeq;
        const available = endSeq - effectiveStart;
        const targetLen = Math.min(available, maxChunkBytes);
        const outBuf = Buffer.allocUnsafe(targetLen);
        let copied = 0;
        let offset = 0;
        let nextByteAfterSlice: number | undefined;

        for (const chunk of this.#chunks) {
            const chunkEnd = offset + chunk.length;

            if (chunkEnd <= relStart) {
                offset = chunkEnd;
                continue;
            }

            if (copied < targetLen) {
                const startInChunk = Math.max(0, relStart - offset);
                const take = Math.min(chunk.length - startInChunk, targetLen - copied);

                chunk.copy(outBuf, copied, startInChunk, startInChunk + take);
                copied += take;

                if (copied === targetLen) {
                    const afterIndex = startInChunk + take;

                    if (afterIndex < chunk.length) {
                        nextByteAfterSlice = chunk[afterIndex];
                        break;
                    }
                }
            } else {
                nextByteAfterSlice = chunk[0];
                break;
            }

            offset = chunkEnd;
        }

        let validEnd = copied;

        if (nextByteAfterSlice !== undefined && (nextByteAfterSlice & 0xc0) === 0x80) {
            while (validEnd > 0 && (outBuf[validEnd - 1]! & 0xc0) === 0x80) {
                validEnd -= 1;
            }

            if (validEnd > 0) {
                validEnd -= 1;
            }
        }

        if (validEnd === 0 && available > 0) {
            // Only reachable if maxChunkBytes < 4 and the next code point is multi-byte.
            const single = this.#readOneCodePoint(relStart);

            return {
                output: single.toString("utf8"),
                nextSeq: effectiveStart + single.length,
                truncated,
            };
        }

        return {
            output: outBuf.subarray(0, validEnd).toString("utf8"),
            nextSeq: effectiveStart + validEnd,
            truncated,
        };
    }

    wipe(): void {
        this.#chunks.length = 0;
        this.#bufferedBytes = 0;
    }

    #readOneCodePoint(relStart: number): Buffer {
        const tmp = Buffer.allocUnsafe(4);
        let copied = 0;
        let offset = 0;

        for (const chunk of this.#chunks) {
            const chunkEnd = offset + chunk.length;

            if (chunkEnd <= relStart) {
                offset = chunkEnd;
                continue;
            }

            const startInChunk = Math.max(0, relStart - offset);
            const take = Math.min(chunk.length - startInChunk, 4 - copied);

            chunk.copy(tmp, copied, startInChunk, startInChunk + take);
            copied += take;

            if (copied >= 4) {
                break;
            }

            offset = chunkEnd;
        }

        if (copied === 0) {
            return Buffer.alloc(0);
        }

        const lead = tmp[0]!;
        let expectedLen = 1;

        if ((lead & 0xe0) === 0xc0) {
            expectedLen = 2;
        } else if ((lead & 0xf0) === 0xe0) {
            expectedLen = 3;
        } else if ((lead & 0xf8) === 0xf0) {
            expectedLen = 4;
        }

        return tmp.subarray(0, Math.min(copied, expectedLen));
    }

    #trimToLimit(): void {
        while (this.#bufferedBytes > this.#maxBytes && this.#chunks.length > 0) {
            const excess = this.#bufferedBytes - this.#maxBytes;
            const head = this.#chunks[0]!;

            if (head.length <= excess) {
                this.#chunks.shift();
                this.#baseSeq += head.length;
                this.#bufferedBytes -= head.length;
                continue;
            }

            let cut = excess;

            while (cut < head.length && (head[cut]! & 0xc0) === 0x80) {
                cut += 1;
            }

            if (cut >= head.length) {
                this.#chunks.shift();
                this.#baseSeq += head.length;
                this.#bufferedBytes -= head.length;
                continue;
            }

            this.#chunks[0] = head.subarray(cut);
            this.#baseSeq += cut;
            this.#bufferedBytes -= cut;
        }
    }
}

interface PendingOpen {
    readonly machineId: string;
    abort(reason: string): void;
}

interface ActiveTerminalSession {
    readonly sessionId: string;
    readonly machineId: string;
    readonly ownerId: string;
    readonly pinKey: string;
    readonly cwd: string;
    readonly capabilityBuf: Buffer;
    readonly term: RemoteTerminalHandle;
    readonly sanitizer: TerminalOutputSanitizer;
    readonly buffer: RollingOutputBuffer;
    readonly waiters: Set<() => void>;
    cols: number;
    rows: number;
    ptyActive: boolean;
    slotHeld: boolean;
    destroyed: boolean;
    destroyedByPinMismatch: boolean;
    finalSeq: number;
    exitCode?: number;
    closeReason?: string;
    idleTimer?: NodeJS.Timeout;
    lifetimeTimer?: NodeJS.Timeout;
    exitDrainTimer?: NodeJS.Timeout;
}

/**
 * Bounded manager for owner-only remote SSH PTY terminal sessions over `connections.openTerminal`.
 */
export class RemoteTerminalManager {
    readonly #runtime: RemoteTerminalRuntime;
    readonly #limits: ResolvedTerminalLimits;
    readonly #sessions = new Map<string, ActiveTerminalSession>();
    readonly #pendingOpens = new Set<PendingOpen>();
    readonly #activeByMachine = new Map<string, number>();
    #activeTotal = 0;
    #closed = false;

    constructor(runtime: RemoteTerminalRuntime, limits?: RemoteTerminalLimits) {
        this.#runtime = runtime;
        this.#limits = resolveLimits(limits);
    }

    /** Public safe terminal limits returned to the owner UI on `open()`. */
    publicLimits(): TerminalPublicLimits {
        return {
            maxInputBytes: this.#limits.maxInputBytes,
            maxOutputBytes: this.#limits.maxOutputBytes,
            idleTimeoutMs: this.#limits.idleTimeoutMs,
            minCols: MIN_TERMINAL_COLS,
            maxCols: MAX_TERMINAL_COLS,
            minRows: MIN_TERMINAL_ROWS,
            maxRows: MAX_TERMINAL_ROWS,
        };
    }

    /** Total number of active PTYs (including pending opens; excludes exited sessions draining output). */
    activeCount(): number {
        return this.#activeTotal;
    }

    /** Whether `machineId` currently has an active or opening human terminal PTY. */
    hasActiveMachine(machineId: string): boolean {
        return (this.#activeByMachine.get(machineId) ?? 0) > 0;
    }

    /** Immediately kill and wipe all pending opens and sessions for `machineId`. */
    terminateMachine(machineId: string, reason = "Remote machine state changed."): void {
        for (const pending of [...this.#pendingOpens]) {
            if (pending.machineId === machineId) {
                pending.abort(reason);
            }
        }

        for (const session of [...this.#sessions.values()]) {
            if (session.machineId === machineId) {
                this.#destroySession(session, reason, false);
            }
        }
    }

    /** Immediately kill and wipe all pending opens and active sessions without permanently closing the manager. */
    terminateActive(reason = "Remote machine trust or owner authority changed."): void {
        for (const pending of [...this.#pendingOpens]) {
            pending.abort(reason);
        }

        for (const session of [...this.#sessions.values()]) {
            this.#destroySession(session, reason, false);
        }
    }

    /** Permanently close the manager and immediately kill and wipe all sessions. */
    terminateAll(reason = "Remote terminal manager closed."): void {
        this.#closed = true;
        this.terminateActive(reason);
    }

    /** Open one bounded, inert remote PTY session for the owner. */
    async open(request: TerminalOpenRequest): Promise<TerminalOpenResult> {
        const { cols, rows } = validateDimensions(request.cols, request.rows);

        if (
            typeof request.machineId !== "string" ||
            request.machineId === "" ||
            typeof request.ownerId !== "string" ||
            request.ownerId === "" ||
            typeof request.pinKey !== "string" ||
            request.pinKey === "" ||
            typeof request.cwd !== "string" ||
            request.cwd === ""
        ) {
            throw new HttpError(400, "Invalid terminal open request.");
        }

        request.assertAuthorized();

        if (request.signal?.aborted) {
            throw makeAbortError("Terminal open was cancelled.");
        }

        if (this.#closed) {
            throw makeAbortError("Remote terminal manager is closed.");
        }

        if (request.platform !== undefined && !SUPPORTED_TERMINAL_PLATFORMS.has(request.platform)) {
            request.assertAuthorized();

            return {
                ok: false,
                kind: "unavailable",
                machineId: request.machineId,
                reason: UNSUPPORTED_PLATFORM_MESSAGE,
            };
        }

        const connections = this.#runtime.connections();

        if (connections === undefined) {
            request.assertAuthorized();

            return {
                ok: false,
                kind: "unavailable",
                machineId: request.machineId,
                reason: `Remote machine "${request.machineId}" is not configured or unavailable.`,
            };
        }

        const machineActive = this.#activeByMachine.get(request.machineId) ?? 0;

        if (machineActive >= this.#limits.maxPerMachine) {
            throw new HttpError(
                429,
                `A terminal session is already active on "${request.machineId}" (limit ${this.#limits.maxPerMachine}).`,
            );
        }

        if (this.#activeTotal >= this.#limits.maxTotal) {
            throw new HttpError(
                429,
                `Too many terminal sessions are already active (limit ${this.#limits.maxTotal}).`,
            );
        }

        if (this.#runtime.hasBusySession?.(request.machineId) === true) {
            throw new HttpError(
                409,
                "A Pi session or remote command is currently running on this machine. Wait for it or stop it before opening a terminal.",
            );
        }

        // Reserve slot synchronously before any await so concurrent opens and M5 writes observe it immediately.
        this.#reserveSlot(request.machineId);

        let slotReleased = false;

        const releaseReservedSlot = (): void => {
            if (slotReleased) {
                return;
            }

            slotReleased = true;
            this.#releaseSlot(request.machineId);
        };

        const openAbort = new AbortController();
        const sanitizer = new TerminalOutputSanitizer(
            this.#runtime.redact,
            this.#runtime.redactSafe,
        );
        const buffer = new RollingOutputBuffer(this.#limits.maxOutputBytes);
        let session: ActiveTerminalSession | undefined;
        let terminated = false;
        let terminateError: Error | undefined;
        let openTimedOut = false;

        const ingestChunk = (bytes: Uint8Array): void => {
            if (bytes.byteLength === 0) {
                return;
            }

            if (session !== undefined) {
                this.#ingestSessionBytes(session, bytes);

                return;
            }

            if (terminated || openTimedOut) {
                return;
            }

            const sanitized = sanitizer.push(bytes);

            if (sanitized.length > 0) {
                buffer.append(sanitized);
            }
        };

        const pendingEntry: PendingOpen = {
            machineId: request.machineId,
            abort: (reason: string) => {
                if (!terminated) {
                    terminated = true;
                    terminateError = makeAbortError(reason);
                }

                if (!openAbort.signal.aborted) {
                    openAbort.abort(reason);
                }
            },
        };

        this.#pendingOpens.add(pendingEntry);

        const onParentAbort = (): void => {
            if (!openAbort.signal.aborted) {
                openAbort.abort("cancelled");
            }
        };

        if (request.signal?.aborted) {
            onParentAbort();
        } else {
            request.signal?.addEventListener("abort", onParentAbort, { once: true });
        }

        let openTimer: NodeJS.Timeout | undefined = setTimeout(() => {
            if (terminated || openAbort.signal.aborted) {
                return;
            }

            openTimedOut = true;
            openAbort.abort("timeout");
        }, this.#limits.openTimeoutMs);

        openTimer.unref?.();

        const cleanupPending = (): void => {
            if (openTimer !== undefined) {
                clearTimeout(openTimer);
                openTimer = undefined;
            }

            request.signal?.removeEventListener("abort", onParentAbort);
            this.#pendingOpens.delete(pendingEntry);
        };

        let term: RemoteTerminalHandle;

        try {
            if (terminated) {
                throw terminateError ?? makeAbortError("Terminal open was cancelled.");
            }

            term = await connections.openTerminal(request.machineId, {
                cwd: request.cwd,
                cols,
                rows,
                env: TERMINAL_FIXED_ENV,
                ...(this.#limits.fixedArgv === undefined
                    ? {}
                    : { argv: [...this.#limits.fixedArgv] }),
                onData: ingestChunk,
                signal: openAbort.signal,
            });
        } catch (error) {
            cleanupPending();
            buffer.wipe();
            sanitizer.wipe();
            releaseReservedSlot();

            if (terminated) {
                throw terminateError ?? makeAbortError("Terminal open was cancelled.");
            }

            if (
                error instanceof HostKeyChangedError ||
                error instanceof HostKeyUnknownError ||
                error instanceof HttpError
            ) {
                throw error;
            }

            if (openTimedOut) {
                return {
                    ok: false,
                    kind: "unavailable",
                    machineId: request.machineId,
                    reason: `Opening the remote terminal timed out after ${this.#limits.openTimeoutMs} ms.`,
                };
            }

            if (request.signal?.aborted || isAbortError(error)) {
                throw isAbortError(error) ? error : makeAbortError("Terminal open was cancelled.");
            }

            if (
                error instanceof RemoteError &&
                (error.code === "not_supported" || error.code === "ENOTSUP")
            ) {
                const cleaned = this.#runtime.cleanText(error.message);

                return {
                    ok: false,
                    kind: "unavailable",
                    machineId: request.machineId,
                    reason: cleaned || "Terminal is not supported on this remote machine.",
                };
            }

            const cleaned = this.#runtime.cleanText(
                error instanceof Error ? error.message : String(error),
            );

            return {
                ok: false,
                kind: "unavailable",
                machineId: request.machineId,
                reason: cleaned || "Could not open remote terminal.",
            };
        }

        cleanupPending();

        const abortOpenedTerm = (): void => {
            term.exited.catch(() => {});

            try {
                term.close();
            } catch {
                // Ignore close races during teardown.
            }

            buffer.wipe();
            sanitizer.wipe();
            releaseReservedSlot();
        };

        if (terminated) {
            abortOpenedTerm();

            throw terminateError ?? makeAbortError("Terminal open was cancelled.");
        }

        if (openTimedOut) {
            abortOpenedTerm();

            return {
                ok: false,
                kind: "unavailable",
                machineId: request.machineId,
                reason: `Opening the remote terminal timed out after ${this.#limits.openTimeoutMs} ms.`,
            };
        }

        if (request.signal?.aborted) {
            abortOpenedTerm();

            throw makeAbortError("Terminal open was cancelled.");
        }

        if (this.#closed) {
            abortOpenedTerm();

            throw makeAbortError("Remote terminal manager is closed.");
        }

        try {
            request.assertAuthorized();
        } catch (error) {
            abortOpenedTerm();

            throw error;
        }

        const sessionId = randomBytes(16).toString("hex");
        const capability = randomBytes(32).toString("hex");
        const created: ActiveTerminalSession = {
            sessionId,
            machineId: request.machineId,
            ownerId: request.ownerId,
            pinKey: request.pinKey,
            cwd: request.cwd,
            capabilityBuf: Buffer.from(capability, "utf8"),
            term,
            sanitizer,
            buffer,
            waiters: new Set(),
            cols,
            rows,
            ptyActive: true,
            slotHeld: true,
            destroyed: false,
            destroyedByPinMismatch: false,
            finalSeq: buffer.endSeq,
        };

        session = created;
        slotReleased = true; // Slot ownership transferred to `created.slotHeld`.
        this.#sessions.set(sessionId, created);

        this.#resetIdleTimer(created);
        this.#startLifetimeTimer(created);

        void term.exited.then(
            (exitCode) => {
                this.#handleNaturalExit(created, exitCode);
            },
            (error: unknown) => {
                this.#handleNaturalExitError(created, error);
            },
        );

        const initial = created.buffer.read(0, this.#limits.maxChunkBytes);

        return {
            ok: true,
            machineId: created.machineId,
            sessionId: created.sessionId,
            capability,
            cwd: created.cwd,
            cols: created.cols,
            rows: created.rows,
            output: initial.output,
            nextSeq: initial.nextSeq,
            truncated: initial.truncated,
            closed: !created.ptyActive,
            ...(created.exitCode === undefined ? {} : { exitCode: created.exitCode }),
            ...(created.closeReason === undefined ? {} : { closeReason: created.closeReason }),
            limits: this.publicLimits(),
        };
    }

    /**
     * Read sanitized output produced after `afterSeq`, optionally waiting up to `waitMs`
     * (clamped to `maxReadWaitMs`). Never resets the idle timeout.
     */
    async read(request: TerminalReadRequest): Promise<TerminalReadResult> {
        if (
            typeof request.afterSeq !== "number" ||
            !Number.isInteger(request.afterSeq) ||
            request.afterSeq < 0
        ) {
            throw new HttpError(400, "afterSeq must be a non-negative integer.");
        }

        if (typeof request.waitMs !== "number" || !Number.isFinite(request.waitMs)) {
            throw new HttpError(400, "waitMs must be a finite number.");
        }

        const waitMs = Math.max(
            0,
            Math.min(Math.floor(request.waitMs), this.#limits.maxReadWaitMs),
        );
        const session = this.#resolveAuthorizedSession(request);

        if (request.signal?.aborted) {
            throw makeAbortError("Terminal read was cancelled.");
        }

        const hasImmediateOutput =
            session.buffer.hasUnread(request.afterSeq) || request.afterSeq < session.buffer.baseSeq;

        if (!hasImmediateOutput && session.ptyActive && !session.destroyed && waitMs > 0) {
            await this.#waitForOutput(session, waitMs, request.signal);
        }

        if (request.signal?.aborted) {
            throw makeAbortError("Terminal read was cancelled.");
        }

        request.assertAuthorized();

        if (session.destroyedByPinMismatch) {
            throw new HttpError(409, PIN_MISMATCH_MESSAGE);
        }

        if (session.destroyed) {
            return {
                ok: true,
                machineId: session.machineId,
                sessionId: session.sessionId,
                output: "",
                nextSeq: Math.max(request.afterSeq, session.finalSeq),
                truncated: false,
                closed: true,
                ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
                ...(session.closeReason === undefined ? {} : { closeReason: session.closeReason }),
            };
        }

        if (session.pinKey !== request.pinKey) {
            this.#destroySession(session, PIN_MISMATCH_MESSAGE, true);

            throw new HttpError(409, PIN_MISMATCH_MESSAGE);
        }

        const chunk = session.buffer.read(request.afterSeq, this.#limits.maxChunkBytes);

        return {
            ok: true,
            machineId: session.machineId,
            sessionId: session.sessionId,
            output: chunk.output,
            nextSeq: chunk.nextSeq,
            truncated: chunk.truncated,
            closed: !session.ptyActive,
            ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
            ...(session.closeReason === undefined ? {} : { closeReason: session.closeReason }),
        };
    }

    /** Write bounded UTF-8 input to an active PTY and reset its idle timer. */
    writeInput(request: TerminalInputRequest): TerminalInputResult {
        const session = this.#resolveAuthorizedSession(request);

        if (typeof request.data !== "string" || request.data.length === 0) {
            throw new HttpError(400, "Terminal input must be a non-empty UTF-8 string.");
        }

        const acceptedBytes = Buffer.byteLength(request.data, "utf8");

        if (acceptedBytes === 0) {
            throw new HttpError(400, "Terminal input must be a non-empty UTF-8 string.");
        }

        if (acceptedBytes > this.#limits.maxInputBytes) {
            throw new HttpError(
                413,
                `Terminal input exceeded the ${this.#limits.maxInputBytes}-byte limit.`,
            );
        }

        if (!session.ptyActive || session.destroyed) {
            throw new HttpError(409, "Terminal session is closed.");
        }

        try {
            session.term.write(request.data);
        } catch {
            throw new HttpError(409, "Terminal session is no longer accepting input.");
        }

        this.#resetIdleTimer(session);

        return {
            ok: true,
            machineId: session.machineId,
            sessionId: session.sessionId,
            acceptedBytes,
        };
    }

    /** Resize an active PTY within bounded dimensions and reset its idle timer. */
    resize(request: TerminalResizeRequest): TerminalResizeResult {
        const session = this.#resolveAuthorizedSession(request);
        const { cols, rows } = validateDimensions(request.cols, request.rows);

        if (!session.ptyActive || session.destroyed) {
            throw new HttpError(409, "Terminal session is closed.");
        }

        try {
            session.term.resize(cols, rows);
        } catch {
            throw new HttpError(409, "Terminal session can no longer be resized.");
        }

        session.cols = cols;
        session.rows = rows;
        this.#resetIdleTimer(session);

        return {
            ok: true,
            machineId: session.machineId,
            sessionId: session.sessionId,
            cols,
            rows,
        };
    }

    /** Immediately close and wipe a terminal session. */
    close(request: TerminalSessionAuth): TerminalCloseResult {
        const session = this.#resolveAuthorizedSession(request);

        this.#destroySession(session, "Terminal closed by owner.", false);

        return {
            ok: true,
            machineId: request.machineId,
            sessionId: request.sessionId,
            closed: true,
        };
    }

    #resolveAuthorizedSession(request: TerminalSessionAuth): ActiveTerminalSession {
        request.assertAuthorized();

        if (typeof request.sessionId !== "string" || request.sessionId === "") {
            throw new HttpError(404, SESSION_NOT_FOUND_MESSAGE);
        }

        const session = this.#sessions.get(request.sessionId);

        if (
            session === undefined ||
            session.destroyed ||
            session.machineId !== request.machineId ||
            session.ownerId !== request.ownerId ||
            !capabilityMatches(session.capabilityBuf, request.capability)
        ) {
            throw new HttpError(404, SESSION_NOT_FOUND_MESSAGE);
        }

        if (session.pinKey !== request.pinKey) {
            this.#destroySession(session, PIN_MISMATCH_MESSAGE, true);

            throw new HttpError(409, PIN_MISMATCH_MESSAGE);
        }

        return session;
    }

    #ingestSessionBytes(session: ActiveTerminalSession, bytes: Uint8Array): void {
        if (session.destroyed || !session.ptyActive || bytes.byteLength === 0) {
            return;
        }

        const sanitized = session.sanitizer.push(bytes);

        if (sanitized.length > 0 && session.buffer.append(sanitized)) {
            this.#wakeWaiters(session);
        }
    }

    #flushSessionDecoders(session: ActiveTerminalSession): void {
        const sanitized = session.sanitizer.flush();

        if (sanitized.length === 0) {
            return;
        }

        session.buffer.append(sanitized);
    }

    #handleNaturalExit(session: ActiveTerminalSession, exitCode: number): void {
        if (session.destroyed || !session.ptyActive) {
            return;
        }

        this.#flushSessionDecoders(session);
        session.ptyActive = false;
        session.exitCode = exitCode;
        session.closeReason =
            exitCode === 0 ? "Terminal exited." : `Terminal exited with code ${exitCode}.`;
        this.#clearRunTimers(session);

        if (session.slotHeld) {
            session.slotHeld = false;
            this.#releaseSlot(session.machineId);
        }

        this.#wakeWaiters(session);
        this.#startExitDrainTimer(session);
    }

    #handleNaturalExitError(session: ActiveTerminalSession, error: unknown): void {
        if (session.destroyed || !session.ptyActive) {
            return;
        }

        this.#flushSessionDecoders(session);
        session.ptyActive = false;
        const cleaned = this.#runtime.cleanText(
            error instanceof Error ? error.message : String(error),
        );

        session.closeReason = cleaned || "Terminal connection closed.";
        this.#clearRunTimers(session);

        if (session.slotHeld) {
            session.slotHeld = false;
            this.#releaseSlot(session.machineId);
        }

        this.#wakeWaiters(session);
        this.#startExitDrainTimer(session);
    }

    #resetIdleTimer(session: ActiveTerminalSession): void {
        if (session.idleTimer !== undefined) {
            clearTimeout(session.idleTimer);
            session.idleTimer = undefined;
        }

        if (session.destroyed || !session.ptyActive) {
            return;
        }

        session.idleTimer = setTimeout(() => {
            if (!session.destroyed && session.ptyActive) {
                this.#destroySession(
                    session,
                    `Terminal closed after ${this.#limits.idleTimeoutMs} ms of inactivity.`,
                    false,
                );
            }
        }, this.#limits.idleTimeoutMs);
        session.idleTimer.unref?.();
    }

    #startLifetimeTimer(session: ActiveTerminalSession): void {
        if (session.lifetimeTimer !== undefined) {
            clearTimeout(session.lifetimeTimer);
            session.lifetimeTimer = undefined;
        }

        session.lifetimeTimer = setTimeout(() => {
            if (!session.destroyed && session.ptyActive) {
                this.#destroySession(
                    session,
                    `Terminal reached the ${this.#limits.maxLifetimeMs} ms maximum lifetime.`,
                    false,
                );
            }
        }, this.#limits.maxLifetimeMs);
        session.lifetimeTimer.unref?.();
    }

    #startExitDrainTimer(session: ActiveTerminalSession): void {
        if (session.exitDrainTimer !== undefined) {
            clearTimeout(session.exitDrainTimer);
            session.exitDrainTimer = undefined;
        }

        if (session.destroyed) {
            return;
        }

        session.exitDrainTimer = setTimeout(() => {
            if (!session.destroyed) {
                this.#destroySession(session, session.closeReason ?? "Terminal exited.", false);
            }
        }, this.#limits.exitDrainMs);
        session.exitDrainTimer.unref?.();
    }

    #clearRunTimers(session: ActiveTerminalSession): void {
        if (session.idleTimer !== undefined) {
            clearTimeout(session.idleTimer);
            session.idleTimer = undefined;
        }

        if (session.lifetimeTimer !== undefined) {
            clearTimeout(session.lifetimeTimer);
            session.lifetimeTimer = undefined;
        }
    }

    #clearAllTimers(session: ActiveTerminalSession): void {
        this.#clearRunTimers(session);

        if (session.exitDrainTimer !== undefined) {
            clearTimeout(session.exitDrainTimer);
            session.exitDrainTimer = undefined;
        }
    }

    #destroySession(session: ActiveTerminalSession, reason: string, byPinMismatch: boolean): void {
        if (session.destroyed) {
            return;
        }

        session.destroyed = true;
        session.destroyedByPinMismatch = byPinMismatch;
        session.finalSeq = session.buffer.endSeq;
        session.closeReason = reason;
        const wasPtyActive = session.ptyActive;

        session.ptyActive = false;
        this.#clearAllTimers(session);
        session.buffer.wipe();
        session.sanitizer.wipe();
        session.capabilityBuf.fill(0);
        this.#sessions.delete(session.sessionId);

        if (wasPtyActive) {
            try {
                session.term.close();
            } catch {
                // Ignore close races during teardown.
            }
        }

        if (session.slotHeld) {
            session.slotHeld = false;
            this.#releaseSlot(session.machineId);
        }

        this.#wakeWaiters(session);
    }

    #waitForOutput(
        session: ActiveTerminalSession,
        waitMs: number,
        signal?: AbortSignal,
    ): Promise<void> {
        return new Promise<void>((resolve) => {
            let done = false;
            let timer: NodeJS.Timeout | undefined;

            const finish = (): void => {
                if (done) {
                    return;
                }

                done = true;
                session.waiters.delete(finish);

                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }

                signal?.removeEventListener("abort", finish);
                resolve();
            };

            session.waiters.add(finish);

            if (signal?.aborted) {
                finish();

                return;
            }

            signal?.addEventListener("abort", finish, { once: true });
            timer = setTimeout(finish, waitMs);
            timer.unref?.();
        });
    }

    #wakeWaiters(session: ActiveTerminalSession): void {
        for (const wake of [...session.waiters]) {
            wake();
        }
    }

    #reserveSlot(machineId: string): void {
        this.#activeTotal += 1;
        this.#activeByMachine.set(machineId, (this.#activeByMachine.get(machineId) ?? 0) + 1);
        this.#notifyActiveChanged(machineId);
    }

    #releaseSlot(machineId: string): void {
        const next = (this.#activeByMachine.get(machineId) ?? 1) - 1;

        if (next <= 0) {
            this.#activeByMachine.delete(machineId);
        } else {
            this.#activeByMachine.set(machineId, next);
        }

        this.#activeTotal = Math.max(0, this.#activeTotal - 1);
        this.#notifyActiveChanged(machineId);
    }

    #notifyActiveChanged(machineId: string): void {
        try {
            this.#limits.onActiveChanged?.(machineId);
        } catch {
            // Listeners must never block terminal lifecycle transitions.
        }
    }
}
