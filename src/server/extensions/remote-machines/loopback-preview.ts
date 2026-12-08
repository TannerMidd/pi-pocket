/**
 * Bounded fixed-request HTTP/1.1 loopback port preview over SSH `pi-env` (`openProcess`).
 *
 * Security invariants:
 * - Fixed `GET http://127.0.0.1:<port>/` via direct `curl` argv (no shell, no user `.curlrc`,
 *   no redirects, no proxy config, no netrc/cookies/credentials, no keepalive, IPv4 loopback only).
 * - Enforces hard streaming header, body, and stderr byte caps independent of untrusted
 *   `Content-Length`, wall-clock timeout, per-machine/global concurrency caps, and immediate
 *   remote process termination on cancellation, timeout, cap overflow, or teardown.
 * - Refuses 3xx redirects without exposing `Location`, refuses compressed/active/non-text/
 *   unsupported/malformed responses, inspects actual bytes for NUL/invalid UTF-8/binary controls,
 *   strips terminal escapes and unsafe controls, and redacts hidden values.
 */
import { HttpError } from "../../errors.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    isConnectionLost,
    RemoteError,
    type RemoteProcessHandle,
} from "./connections.ts";
import type { RemoteMachinesRuntime } from "./runtime.ts";

/** Default wall-clock timeout for one loopback preview request (10 s). */
export const DEFAULT_PREVIEW_TIMEOUT_MS = 10_000;
/** Default `curl --connect-timeout` in seconds. */
export const DEFAULT_PREVIEW_CONNECT_TIMEOUT_SEC = 5;
/** Default maximum raw HTTP response header bytes accepted (16 KiB). */
export const DEFAULT_PREVIEW_MAX_HEADER_BYTES = 16 * 1024;
/** Default maximum raw and returned HTTP response body bytes accepted (16 KiB). */
export const DEFAULT_PREVIEW_MAX_BODY_BYTES = 16 * 1024;
/** Default maximum `curl` stderr bytes tolerated before killing the process (8 KiB). */
export const DEFAULT_PREVIEW_MAX_STDERR_BYTES = 8 * 1024;
/** Default maximum concurrent loopback previews per SSH machine. */
export const DEFAULT_PREVIEW_MAX_CONCURRENT_PER_MACHINE = 2;
/** Default maximum concurrent loopback previews globally across all machines. */
export const DEFAULT_PREVIEW_MAX_CONCURRENT_TOTAL = 4;

/** Fixed environment overrides passed to remote `curl` to neutralize proxy, `.curlrc`, and `.netrc`. */
export const LOOPBACK_PREVIEW_SANITIZED_ENV: Readonly<Record<string, string>> = Object.freeze({
    HTTP_PROXY: "",
    http_proxy: "",
    HTTPS_PROXY: "",
    https_proxy: "",
    ALL_PROXY: "",
    all_proxy: "",
    NO_PROXY: "*",
    no_proxy: "*",
    CURL_HOME: "",
    NETRC: "",
});

export type LoopbackPreviewFailureKind =
    | "unavailable"
    | "redirect"
    | "oversized"
    | "compressed"
    | "active"
    | "non-text"
    | "unsupported"
    | "malformed"
    | "timeout"
    | "network";

export interface LoopbackPreviewSuccess {
    readonly ok: true;
    readonly machineId: string;
    readonly port: number;
    readonly request: string;
    readonly status: number;
    readonly statusText: string;
    readonly contentType: string | null;
    readonly bytes: number;
    readonly byteLimit: number;
    readonly body: string;
}

export interface LoopbackPreviewFailure {
    readonly ok: false;
    readonly kind: LoopbackPreviewFailureKind;
    readonly machineId: string;
    readonly port: number;
    readonly request: string;
    readonly reason: string;
    readonly status?: number;
    readonly statusText?: string;
    readonly contentType?: string;
    readonly byteLimit?: number;
}

export type LoopbackPreviewResult = LoopbackPreviewSuccess | LoopbackPreviewFailure;

export interface LoopbackPreviewLimits {
    readonly timeoutMs?: number;
    readonly connectTimeoutSec?: number;
    readonly maxHeaderBytes?: number;
    readonly maxBodyBytes?: number;
    readonly maxStderrBytes?: number;
    readonly maxConcurrentPerMachine?: number;
    readonly maxConcurrentTotal?: number;
}

export interface LoopbackPreviewRunOptions {
    readonly machineId: string;
    readonly port: number;
    readonly cwd: string;
    readonly platform?: string;
    readonly signal?: AbortSignal;
    readonly assertAuthorized: () => void;
}

export interface LoopbackPreviewRunner {
    preview(options: LoopbackPreviewRunOptions): Promise<LoopbackPreviewResult>;
    terminateMachine(machineId: string, reason?: string): void;
    terminateActive?(reason?: string): void;
    terminateAll(reason?: string): void;
    activeCount(): number;
}

interface ResolvedPreviewLimits {
    readonly timeoutMs: number;
    readonly connectTimeoutSec: number;
    readonly maxHeaderBytes: number;
    readonly maxBodyBytes: number;
    readonly maxStderrBytes: number;
    readonly maxConcurrentPerMachine: number;
    readonly maxConcurrentTotal: number;
}

interface ActivePreview {
    readonly machineId: string;
    abort(reason: string): void;
}

/** Maximum number of interim 1xx header blocks skipped before requiring a final HTTP/1.x response. */
const MAX_INTERIM_1XX_BLOCKS = 2;
/** Short grace window to wait for remote `proc.exited` after calling `proc.close()` on timeout/cap hit. */
const KILL_EXIT_GRACE_MS = 250;

/** ANSI/VT terminal escape sequences stripped from untrusted loopback preview output. */
const TERMINAL_ESCAPES =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/** Control characters other than `\n` and `\t`, plus bidi controls and Unicode line separators. */
const UNSAFE_MULTILINE_CONTROLS =
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu;

/** Single-line control characters, bidi overrides, and line separators stripped from status text. */
const SINGLE_LINE_CONTROLS = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

/** Strict HTTP/1.0 or HTTP/1.1 status line pattern. */
const HTTP_STATUS_LINE = /^HTTP\/1\.[01] ([1-5]\d{2})(?: (.*))?$/;

/** Strict RFC 9110 header field-name and value separator pattern. */
const HTTP_HEADER_LINE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+):(.*)$/;

/** Strict RFC 9110 `type/subtype` media-type pattern. */
const MEDIA_TYPE_PATTERN = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/;

/** Active content MIME types always refused as `active`. */
const ACTIVE_MIME_TYPES = new Set([
    "text/html",
    "application/xhtml+xml",
    "image/svg+xml",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "text/ecmascript",
    "application/ecmascript",
    "text/xml",
    "application/xml",
    "application/wasm",
]);

/** Binary/non-text MIME prefixes always refused as `non-text`. */
const NON_TEXT_MIME_PREFIXES = ["image/", "audio/", "video/", "font/", "multipart/"];

/** Exact binary/non-text MIME types always refused as `non-text`. */
const NON_TEXT_MIME_TYPES = new Set([
    "application/octet-stream",
    "application/pdf",
    "application/zip",
    "application/gzip",
    "application/x-gzip",
    "application/x-tar",
]);

/** Strict safe text MIME allowlist. */
const ALLOWED_TEXT_MIME_TYPES = new Set([
    "text/plain",
    "application/json",
    "application/x-ndjson",
    "application/jsonl",
    "text/csv",
    "text/tab-separated-values",
    "text/markdown",
    "text/yaml",
    "application/yaml",
    "application/x-yaml",
    "text/x-log",
    "application/openmetrics-text",
]);

/** Structured `+json` MIME types permitted alongside `ALLOWED_TEXT_MIME_TYPES`. */
const STRUCTURED_JSON_MIME = /^application\/[a-z0-9.+-]+\+json$/;

/** Permitted charsets when a `charset` parameter is explicitly present. */
const ALLOWED_CHARSETS = new Set(["utf-8", "utf8", "us-ascii", "ascii"]);

/** Suspicious non-whitespace C0/DEL control bytes used by the binary-body heuristic. */
const SUSPICIOUS_CONTROL_BYTE = /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function resolveLimits(overrides?: LoopbackPreviewLimits): ResolvedPreviewLimits {
    return {
        timeoutMs: overrides?.timeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS,
        connectTimeoutSec: overrides?.connectTimeoutSec ?? DEFAULT_PREVIEW_CONNECT_TIMEOUT_SEC,
        maxHeaderBytes: overrides?.maxHeaderBytes ?? DEFAULT_PREVIEW_MAX_HEADER_BYTES,
        maxBodyBytes: overrides?.maxBodyBytes ?? DEFAULT_PREVIEW_MAX_BODY_BYTES,
        maxStderrBytes: overrides?.maxStderrBytes ?? DEFAULT_PREVIEW_MAX_STDERR_BYTES,
        maxConcurrentPerMachine:
            overrides?.maxConcurrentPerMachine ?? DEFAULT_PREVIEW_MAX_CONCURRENT_PER_MACHINE,
        maxConcurrentTotal: overrides?.maxConcurrentTotal ?? DEFAULT_PREVIEW_MAX_CONCURRENT_TOTAL,
    };
}

function makeAbortError(message = "Aborted"): Error {
    const error = new Error(message);

    error.name = "AbortError";

    return error;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

function isPositiveFinite(value: number | undefined): value is number {
    return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Validate that `port` is strictly an integer in `1..65535`, throwing `HttpError(400)` otherwise. */
export function validateLoopbackPort(port: unknown): number {
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HttpError(400, "Loopback port must be an integer between 1 and 65535.");
    }

    return port;
}

/** Format the fixed loopback preview request label (`GET http://127.0.0.1:<port>/`). */
export function formatLoopbackPreviewRequest(port: number): string {
    const validPort = validateLoopbackPort(port);

    return `GET http://127.0.0.1:${validPort}/`;
}

/**
 * Build the fixed `curl` argument vector for a bounded `GET http://127.0.0.1:<port>/` preview.
 *
 * `-q` is placed at `argv[1]` so `curl` ignores any remote `.curlrc`. Never uses a shell or
 * user-supplied URL/path/header/verb inputs.
 */
export function buildLoopbackPreviewArgv(
    port: number,
    limits?: { readonly connectTimeoutSec?: number; readonly maxTimeSec?: number },
): readonly string[] {
    const validPort = validateLoopbackPort(port);
    const connectTimeoutSec = isPositiveFinite(limits?.connectTimeoutSec)
        ? limits.connectTimeoutSec
        : DEFAULT_PREVIEW_CONNECT_TIMEOUT_SEC;
    const defaultMaxTimeSec = Math.max(1, Math.ceil(DEFAULT_PREVIEW_TIMEOUT_MS / 1000));
    const maxTimeSec = isPositiveFinite(limits?.maxTimeSec) ? limits.maxTimeSec : defaultMaxTimeSec;

    return [
        "curl",
        "-q",
        "-sS",
        "-N",
        "-i",
        "--http1.1",
        "-4",
        "--proto",
        "=http",
        "--no-location",
        "--max-redirs",
        "0",
        "--no-netrc",
        "--no-keepalive",
        "--noproxy",
        "*",
        "--proxy",
        "",
        "--connect-timeout",
        String(connectTimeoutSec),
        "--max-time",
        String(maxTimeSec),
        "-H",
        "Accept-Encoding: identity",
        "-H",
        "Connection: close",
        "-A",
        "pi-pocket-loopback-preview/1",
        "--",
        `http://127.0.0.1:${validPort}/`,
    ];
}

function findHeaderDelimiter(
    raw: Uint8Array,
    fromOffset: number,
): { readonly index: number; readonly length: number } | undefined {
    for (let i = fromOffset; i < raw.byteLength; i += 1) {
        if (
            raw[i] === 0x0d &&
            i + 3 < raw.byteLength &&
            raw[i + 1] === 0x0a &&
            raw[i + 2] === 0x0d &&
            raw[i + 3] === 0x0a
        ) {
            return { index: i, length: 4 };
        }

        if (raw[i] === 0x0a && i + 1 < raw.byteLength && raw[i + 1] === 0x0a) {
            return { index: i, length: 2 };
        }
    }

    return undefined;
}

function containsNulByte(bytes: Uint8Array): boolean {
    for (let i = 0; i < bytes.byteLength; i += 1) {
        if (bytes[i] === 0x00) {
            return true;
        }
    }

    return false;
}

function hasCompressedMagicBytes(bytes: Uint8Array): boolean {
    if (bytes.byteLength >= 2) {
        const b0 = bytes[0];
        const b1 = bytes[1];

        // gzip: 1f 8b
        if (b0 === 0x1f && b1 === 0x8b) {
            return true;
        }

        // zlib: 78 01 / 78 5e / 78 9c / 78 da
        if (b0 === 0x78 && (b1 === 0x01 || b1 === 0x5e || b1 === 0x9c || b1 === 0xda)) {
            return true;
        }
    }

    // zstd: 28 b5 2f fd
    if (
        bytes.byteLength >= 4 &&
        bytes[0] === 0x28 &&
        bytes[1] === 0xb5 &&
        bytes[2] === 0x2f &&
        bytes[3] === 0xfd
    ) {
        return true;
    }

    return false;
}

function cleanSingleLine(text: string, redact?: (value: string) => string): string {
    let out = redact ? redact(text) : text;

    out = out.replace(TERMINAL_ESCAPES, "");
    out = out.replace(SINGLE_LINE_CONTROLS, " ");

    if (redact) {
        out = redact(out);
    }

    return out.trim().slice(0, 128);
}

function cleanMultilineBody(text: string, redact?: (value: string) => string): string {
    let out = redact ? redact(text) : text;

    out = out.replace(TERMINAL_ESCAPES, "");
    out = out.replace(/\r\n?/g, "\n");
    out = out.replace(UNSAFE_MULTILINE_CONTROLS, "");

    if (redact) {
        out = redact(out);
    }

    return out;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
    const buf = Buffer.from(text, "utf8");

    if (buf.length <= maxBytes) {
        return text;
    }

    let end = maxBytes;

    while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
        end -= 1;
    }

    return buf.subarray(0, end).toString("utf8");
}

function hasBinaryControlHeuristic(decodedUtf8: string): boolean {
    if (decodedUtf8.length === 0) {
        return false;
    }

    const withoutAnsi = decodedUtf8.replace(TERMINAL_ESCAPES, "");

    if (withoutAnsi.length === 0) {
        return false;
    }

    const matches = withoutAnsi.match(SUSPICIOUS_CONTROL_BYTE);

    if (matches === null) {
        return false;
    }

    const suspicious = matches.length;
    const ratio = suspicious / withoutAnsi.length;

    return (suspicious >= 4 && ratio > 0.1) || (suspicious >= 16 && ratio > 0.05);
}

interface ParsedContentType {
    readonly mediaType: string;
    readonly charset?: string;
}

/**
 * Quote-aware RFC 9110 `Content-Type` parser. Rejects comma-separated multiple types, invalid
 * media types, or duplicate `charset` parameters as malformed (`undefined`).
 */
function parseContentTypeHeader(raw: string): ParsedContentType | undefined {
    const trimmed = raw.trim();

    if (trimmed === "") {
        return undefined;
    }

    const segments: string[] = [];
    let current = "";
    let inQuotes = false;
    let escaped = false;

    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i]!;

        if (inQuotes) {
            if (escaped) {
                current += ch;
                escaped = false;
                continue;
            }

            if (ch === "\\") {
                escaped = true;
                continue;
            }

            if (ch === '"') {
                inQuotes = false;
                current += ch;
                continue;
            }

            current += ch;
            continue;
        }

        if (ch === '"') {
            inQuotes = true;
            current += ch;
            continue;
        }

        if (ch === ",") {
            return undefined;
        }

        if (ch === ";") {
            segments.push(current);
            current = "";
            continue;
        }

        current += ch;
    }

    if (inQuotes || escaped) {
        return undefined;
    }

    segments.push(current);

    const mediaType = segments[0]!.trim().toLowerCase();

    if (!MEDIA_TYPE_PATTERN.test(mediaType)) {
        return undefined;
    }

    let charset: string | undefined;

    for (let i = 1; i < segments.length; i += 1) {
        const param = segments[i]!.trim();

        if (param === "") {
            continue;
        }

        const eq = param.indexOf("=");

        if (eq <= 0) {
            return undefined;
        }

        const key = param.slice(0, eq).trim().toLowerCase();
        let value = param.slice(eq + 1).trim();

        if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
            value = value.slice(1, -1);
        }

        if (key === "charset") {
            if (charset !== undefined) {
                return undefined;
            }

            charset = value;
        }
    }

    return charset === undefined ? { mediaType } : { mediaType, charset };
}

function isActiveMimeType(mediaType: string): boolean {
    return ACTIVE_MIME_TYPES.has(mediaType) || mediaType.endsWith("+xml");
}

function isNonTextMimeType(mediaType: string): boolean {
    if (NON_TEXT_MIME_TYPES.has(mediaType)) {
        return true;
    }

    return NON_TEXT_MIME_PREFIXES.some((prefix) => mediaType.startsWith(prefix));
}

function isAllowedTextMimeType(mediaType: string): boolean {
    return ALLOWED_TEXT_MIME_TYPES.has(mediaType) || STRUCTURED_JSON_MIME.test(mediaType);
}

interface ParsedHeaderBlock {
    readonly status: number;
    readonly statusText: string;
    readonly headers: Map<string, string[]>;
    readonly headerEnd: number;
}

function parseSingleHeaderBlock(
    raw: Uint8Array,
    fromOffset: number,
    maxHeaderBytes: number,
    redact?: (value: string) => string,
):
    | { readonly ok: true; readonly block: ParsedHeaderBlock }
    | { readonly ok: false; readonly kind: "oversized" | "malformed"; readonly reason: string } {
    const delimiter = findHeaderDelimiter(raw, fromOffset);

    if (delimiter === undefined) {
        if (raw.byteLength > maxHeaderBytes) {
            return {
                ok: false,
                kind: "oversized",
                reason: `HTTP response headers exceeded the ${maxHeaderBytes}-byte limit.`,
            };
        }

        return {
            ok: false,
            kind: "malformed",
            reason: "Malformed HTTP response: missing header terminator.",
        };
    }

    const headerEnd = delimiter.index + delimiter.length;

    if (headerEnd > maxHeaderBytes) {
        return {
            ok: false,
            kind: "oversized",
            reason: `HTTP response headers exceeded the ${maxHeaderBytes}-byte limit.`,
        };
    }

    const headerBytes = raw.subarray(fromOffset, delimiter.index);

    if (containsNulByte(headerBytes)) {
        return {
            ok: false,
            kind: "malformed",
            reason: "Malformed HTTP response: NUL byte in response headers.",
        };
    }

    const headerText = Buffer.from(
        headerBytes.buffer,
        headerBytes.byteOffset,
        headerBytes.byteLength,
    ).toString("latin1");
    const lines = delimiter.length === 4 ? headerText.split("\r\n") : headerText.split(/\r?\n/);
    const statusLine = lines[0];

    if (statusLine === undefined) {
        return {
            ok: false,
            kind: "malformed",
            reason: "Malformed HTTP response: missing status line.",
        };
    }

    const statusMatch = HTTP_STATUS_LINE.exec(statusLine);

    if (statusMatch === null) {
        return {
            ok: false,
            kind: "malformed",
            reason: "Malformed HTTP response: invalid HTTP/1.x status line.",
        };
    }

    const status = Number(statusMatch[1]);
    const statusText = cleanSingleLine(statusMatch[2] ?? "", redact);
    const headers = new Map<string, string[]>();

    for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i]!;
        const match = HTTP_HEADER_LINE.exec(line);

        if (match === null) {
            return {
                ok: false,
                kind: "malformed",
                reason: "Malformed HTTP response: invalid header line.",
            };
        }

        const name = match[1]!.toLowerCase();
        const value = match[2]!.trim();
        const list = headers.get(name);

        if (list === undefined) {
            headers.set(name, [value]);
        } else {
            list.push(value);
        }
    }

    return {
        ok: true,
        block: { status, statusText, headers, headerEnd },
    };
}

/**
 * Locate the byte offset immediately after the final HTTP/1.x header block (skipping up to 2
 * interim 1xx header blocks) while streaming stdout. Returns:
 * - positive byte offset when the final header block is complete
 * - `-1` when accumulated headers already exceed `maxHeaderBytes`
 * - `undefined` when more header bytes are still needed
 */
function scanFinalHeaderEnd(raw: Uint8Array, maxHeaderBytes: number): number | undefined {
    let offset = 0;
    let interimCount = 0;

    while (offset < raw.byteLength) {
        const delimiter = findHeaderDelimiter(raw, offset);

        if (delimiter === undefined) {
            return raw.byteLength > maxHeaderBytes ? -1 : undefined;
        }

        const headerEnd = delimiter.index + delimiter.length;

        if (headerEnd > maxHeaderBytes) {
            return -1;
        }

        const firstLineEnd = raw.indexOf(0x0a, offset);
        const lineEnd =
            firstLineEnd !== -1 && firstLineEnd < delimiter.index ? firstLineEnd : delimiter.index;
        let trimmedEnd = lineEnd;

        if (trimmedEnd > offset && raw[trimmedEnd - 1] === 0x0d) {
            trimmedEnd -= 1;
        }

        const statusLine = Buffer.from(
            raw.buffer,
            raw.byteOffset + offset,
            trimmedEnd - offset,
        ).toString("latin1");
        const match = HTTP_STATUS_LINE.exec(statusLine);

        if (match !== null) {
            const status = Number(match[1]);

            if (status >= 100 && status <= 199 && interimCount < MAX_INTERIM_1XX_BLOCKS) {
                interimCount += 1;
                offset = headerEnd;
                continue;
            }
        }

        return headerEnd;
    }

    return undefined;
}

/**
 * Parse and strictly validate a raw HTTP/1.x response collected from `curl -i`.
 *
 * Enforces actual header and body byte caps (never trusting `Content-Length`), refuses redirects,
 * compressed bodies, active MIME types, binary/non-text payloads, unsupported MIME types/charsets,
 * and malformed HTTP, and sanitizes/redacts returned plain text.
 */
export function parseLoopbackHttpResponse(
    raw: Uint8Array,
    options: {
        readonly machineId: string;
        readonly port: number;
        readonly maxHeaderBytes: number;
        readonly maxBodyBytes: number;
        readonly headerLimitExceeded?: boolean;
        readonly bodyLimitExceeded?: boolean;
        readonly redact?: (text: string) => string;
    },
): LoopbackPreviewResult {
    const port = validateLoopbackPort(options.port);
    const request = formatLoopbackPreviewRequest(port);

    if (options.headerLimitExceeded === true) {
        return {
            ok: false,
            kind: "oversized",
            machineId: options.machineId,
            port,
            request,
            byteLimit: options.maxHeaderBytes,
            reason: `HTTP response headers exceeded the ${options.maxHeaderBytes}-byte limit.`,
        };
    }

    let offset = 0;
    let interimCount = 0;
    let finalBlock: ParsedHeaderBlock | undefined;

    while (finalBlock === undefined) {
        const parsed = parseSingleHeaderBlock(raw, offset, options.maxHeaderBytes, options.redact);

        if (!parsed.ok) {
            return {
                ok: false,
                kind: parsed.kind,
                machineId: options.machineId,
                port,
                request,
                ...(parsed.kind === "oversized" ? { byteLimit: options.maxHeaderBytes } : {}),
                reason: parsed.reason,
            };
        }

        const { block } = parsed;

        if (block.status >= 100 && block.status <= 199) {
            offset = block.headerEnd;

            if (offset >= raw.byteLength) {
                return {
                    ok: false,
                    kind: "unsupported",
                    machineId: options.machineId,
                    port,
                    request,
                    status: block.status,
                    statusText: block.statusText,
                    reason: `Refused HTTP ${block.status} interim response with no final HTTP response.`,
                };
            }

            interimCount += 1;

            if (interimCount > MAX_INTERIM_1XX_BLOCKS) {
                return {
                    ok: false,
                    kind: "unsupported",
                    machineId: options.machineId,
                    port,
                    request,
                    status: block.status,
                    statusText: block.statusText,
                    reason: `Refused response with more than ${MAX_INTERIM_1XX_BLOCKS} interim 1xx header blocks.`,
                };
            }

            continue;
        }

        finalBlock = block;
    }

    const { status, statusText, headers, headerEnd } = finalBlock;
    const bodyBytes = raw.subarray(headerEnd);
    const contentTypeValues = headers.get("content-type") ?? [];

    if (contentTypeValues.length > 1) {
        return {
            ok: false,
            kind: "malformed",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            reason: "Malformed HTTP response: duplicate or conflicting Content-Type headers.",
        };
    }

    let parsedContentType: ParsedContentType | undefined;

    if (contentTypeValues.length === 1) {
        parsedContentType = parseContentTypeHeader(contentTypeValues[0]!);

        if (parsedContentType === undefined) {
            return {
                ok: false,
                kind: "malformed",
                machineId: options.machineId,
                port,
                request,
                status,
                statusText,
                reason: "Malformed HTTP response: invalid Content-Type header.",
            };
        }
    }

    const contentTypeField =
        parsedContentType === undefined ? {} : { contentType: parsedContentType.mediaType };

    if (status >= 300 && status <= 399) {
        return {
            ok: false,
            kind: "redirect",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            ...contentTypeField,
            reason: `Refused HTTP ${status} redirect; loopback preview does not follow redirects.`,
        };
    }

    const contentEncodingValues = headers.get("content-encoding") ?? [];

    if (contentEncodingValues.length > 0) {
        const tokens = contentEncodingValues
            .flatMap((value) => value.split(","))
            .map((token) => token.trim().toLowerCase())
            .filter((token) => token !== "");

        if (tokens.length === 0 || tokens.some((token) => token !== "identity")) {
            return {
                ok: false,
                kind: "compressed",
                machineId: options.machineId,
                port,
                request,
                status,
                statusText,
                ...contentTypeField,
                reason: "Refused compressed HTTP response; loopback preview accepts uncompressed text only.",
            };
        }
    }

    if (parsedContentType !== undefined) {
        if (isActiveMimeType(parsedContentType.mediaType)) {
            return {
                ok: false,
                kind: "active",
                machineId: options.machineId,
                port,
                request,
                status,
                statusText,
                contentType: parsedContentType.mediaType,
                reason: `Refused active content type "${parsedContentType.mediaType}" in loopback preview.`,
            };
        }

        if (isNonTextMimeType(parsedContentType.mediaType)) {
            return {
                ok: false,
                kind: "non-text",
                machineId: options.machineId,
                port,
                request,
                status,
                statusText,
                contentType: parsedContentType.mediaType,
                reason: `Refused binary or non-text content type "${parsedContentType.mediaType}" in loopback preview.`,
            };
        }
    }

    if (status === 204 && bodyBytes.byteLength === 0 && options.bodyLimitExceeded !== true) {
        if (
            parsedContentType?.charset !== undefined &&
            !ALLOWED_CHARSETS.has(parsedContentType.charset.toLowerCase())
        ) {
            return {
                ok: false,
                kind: "unsupported",
                machineId: options.machineId,
                port,
                request,
                status,
                statusText,
                contentType: parsedContentType.mediaType,
                reason: "Refused HTTP response with unsupported charset.",
            };
        }

        return {
            ok: true,
            machineId: options.machineId,
            port,
            request,
            status: 204,
            statusText,
            contentType: parsedContentType?.mediaType ?? null,
            bytes: 0,
            byteLimit: options.maxBodyBytes,
            body: "",
        };
    }

    if (parsedContentType === undefined || !isAllowedTextMimeType(parsedContentType.mediaType)) {
        return {
            ok: false,
            kind: "unsupported",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            ...contentTypeField,
            reason:
                parsedContentType === undefined
                    ? "Refused HTTP response with missing Content-Type header."
                    : `Refused unsupported content type "${parsedContentType.mediaType}" in loopback preview.`,
        };
    }

    if (
        parsedContentType.charset !== undefined &&
        !ALLOWED_CHARSETS.has(parsedContentType.charset.toLowerCase())
    ) {
        return {
            ok: false,
            kind: "unsupported",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            contentType: parsedContentType.mediaType,
            reason: "Refused HTTP response with unsupported charset.",
        };
    }

    if (hasCompressedMagicBytes(bodyBytes)) {
        return {
            ok: false,
            kind: "compressed",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            contentType: parsedContentType.mediaType,
            reason: "Refused compressed HTTP response payload.",
        };
    }

    if (options.bodyLimitExceeded === true || bodyBytes.byteLength > options.maxBodyBytes) {
        return {
            ok: false,
            kind: "oversized",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            contentType: parsedContentType.mediaType,
            byteLimit: options.maxBodyBytes,
            reason: `HTTP response body exceeded the ${options.maxBodyBytes}-byte limit.`,
        };
    }

    if (containsNulByte(bodyBytes)) {
        return {
            ok: false,
            kind: "non-text",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            contentType: parsedContentType.mediaType,
            reason: "Refused binary HTTP response containing NUL bytes.",
        };
    }

    let decoded: string;

    try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
    } catch {
        return {
            ok: false,
            kind: "non-text",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            contentType: parsedContentType.mediaType,
            reason: "Refused HTTP response containing invalid UTF-8 bytes.",
        };
    }

    if (hasBinaryControlHeuristic(decoded)) {
        return {
            ok: false,
            kind: "non-text",
            machineId: options.machineId,
            port,
            request,
            status,
            statusText,
            contentType: parsedContentType.mediaType,
            reason: "Refused binary or non-text HTTP response payload.",
        };
    }

    const sanitized = cleanMultilineBody(decoded, options.redact);
    const body = truncateUtf8Bytes(sanitized, options.maxBodyBytes);

    return {
        ok: true,
        machineId: options.machineId,
        port,
        request,
        status,
        statusText,
        contentType: parsedContentType.mediaType,
        bytes: Buffer.byteLength(body, "utf8"),
        byteLimit: options.maxBodyBytes,
        body,
    };
}

function classifyCurlExit(
    exitCode: number,
    stderrText: string,
    machineId: string,
    port: number,
    request: string,
): LoopbackPreviewFailure {
    if (exitCode === 127) {
        return {
            ok: false,
            kind: "unavailable",
            machineId,
            port,
            request,
            reason: "Loopback preview is unavailable because `curl` is not installed on this remote machine.",
        };
    }

    if (exitCode === 28) {
        return {
            ok: false,
            kind: "timeout",
            machineId,
            port,
            request,
            reason: `Loopback preview timed out waiting for 127.0.0.1:${port}.`,
        };
    }

    if (exitCode === 47) {
        return {
            ok: false,
            kind: "redirect",
            machineId,
            port,
            request,
            reason: "Refused redirect; loopback preview does not follow redirects.",
        };
    }

    if (exitCode === 8 || (exitCode === 1 && /http\/0\.9|unsupported protocol/i.test(stderrText))) {
        return {
            ok: false,
            kind: "malformed",
            machineId,
            port,
            request,
            reason: `Malformed or non-HTTP/1.x response from 127.0.0.1:${port}.`,
        };
    }

    if (exitCode === 7) {
        return {
            ok: false,
            kind: "network",
            machineId,
            port,
            request,
            reason: `Could not connect to 127.0.0.1:${port} (connection refused or unreachable).`,
        };
    }

    if (exitCode === 52) {
        return {
            ok: false,
            kind: "network",
            machineId,
            port,
            request,
            reason: `No HTTP response received from 127.0.0.1:${port}.`,
        };
    }

    if (exitCode === 56 || exitCode === 18) {
        return {
            ok: false,
            kind: "network",
            machineId,
            port,
            request,
            reason: `Network error while reading HTTP response from 127.0.0.1:${port}.`,
        };
    }

    return {
        ok: false,
        kind: "network",
        machineId,
        port,
        request,
        reason: `Loopback preview failed (exit code ${exitCode}).`,
    };
}

function classifyRemoteSpawnError(
    error: unknown,
    machineId: string,
    port: number,
    request: string,
    cleanText: (text: string) => string,
): LoopbackPreviewFailure {
    if (error instanceof RemoteError) {
        if (error.code === "not_supported") {
            return {
                ok: false,
                kind: "unavailable",
                machineId,
                port,
                request,
                reason: "Loopback preview is unavailable because this machine's pi-env daemon does not support stdio process pipes.",
            };
        }

        if (isConnectionLost(error)) {
            return {
                ok: false,
                kind: "network",
                machineId,
                port,
                request,
                reason: "SSH connection to the remote machine was lost during loopback preview.",
            };
        }

        if (
            error.code === "spawn_error" ||
            error.code === "not_found" ||
            /enoent|not found|no such file/i.test(error.message)
        ) {
            return {
                ok: false,
                kind: "unavailable",
                machineId,
                port,
                request,
                reason: "Loopback preview is unavailable because `curl` could not be started on this remote machine.",
            };
        }

        const cleaned = cleanText(error.message).slice(0, 300);

        return {
            ok: false,
            kind: "network",
            machineId,
            port,
            request,
            reason: cleaned === "" ? "Loopback preview failed on the remote machine." : cleaned,
        };
    }

    if (error instanceof Error) {
        const errnoCode = (error as NodeJS.ErrnoException).code;

        if (errnoCode === "ENOENT" || /enoent|not found|no such file/i.test(error.message)) {
            return {
                ok: false,
                kind: "unavailable",
                machineId,
                port,
                request,
                reason: "Loopback preview is unavailable because `curl` could not be started on this remote machine.",
            };
        }
    }

    const cleaned = cleanText(error instanceof Error ? error.message : String(error)).slice(0, 300);

    return {
        ok: false,
        kind: "network",
        machineId,
        port,
        request,
        reason: cleaned === "" ? "Loopback preview failed." : cleaned,
    };
}

/**
 * Bounded manager for owner-approved SSH loopback HTTP/1.1 previews over `connections.openProcess`.
 *
 * Enforces concurrency limits, streaming header/body/stderr byte caps, wall-clock timeouts,
 * pre/post authorization checks, and immediate cancellation/teardown.
 */
export class LoopbackPreviewManager implements LoopbackPreviewRunner {
    readonly #runtime: Pick<RemoteMachinesRuntime, "connections" | "redact" | "cleanText">;
    readonly #limits: ResolvedPreviewLimits;
    readonly #active = new Set<ActivePreview>();
    readonly #countByMachine = new Map<string, number>();
    #totalActive = 0;
    #closed = false;

    constructor(
        runtime: Pick<RemoteMachinesRuntime, "connections" | "redact" | "cleanText">,
        limits?: LoopbackPreviewLimits,
    ) {
        this.#runtime = runtime;
        this.#limits = resolveLimits(limits);
    }

    activeCount(): number {
        return this.#totalActive;
    }

    /** Immediately cancel and close all in-flight loopback previews for `machineId`. */
    terminateMachine(machineId: string, reason = "Remote machine state changed."): void {
        for (const entry of [...this.#active]) {
            if (entry.machineId === machineId) {
                entry.abort(reason);
            }
        }
    }

    /** Immediately cancel and close all in-flight loopback previews without closing the manager. */
    terminateActive(reason = "Remote machine trust or owner authority changed."): void {
        for (const entry of [...this.#active]) {
            entry.abort(reason);
        }
    }

    /** Immediately cancel and close all in-flight loopback previews and block new starts. */
    terminateAll(reason = "Loopback preview manager closed."): void {
        this.#closed = true;
        this.terminateActive(reason);
    }

    async preview(options: LoopbackPreviewRunOptions): Promise<LoopbackPreviewResult> {
        const port = validateLoopbackPort(options.port);
        const request = formatLoopbackPreviewRequest(port);

        options.assertAuthorized();

        if (options.signal?.aborted) {
            throw makeAbortError("Loopback preview was cancelled.");
        }

        if (this.#closed) {
            throw makeAbortError("Loopback preview manager is closed.");
        }

        if (options.platform === "win32" || options.platform === "windows") {
            const result: LoopbackPreviewFailure = {
                ok: false,
                kind: "unavailable",
                machineId: options.machineId,
                port,
                request,
                reason: "Loopback port preview is not supported on Windows remote machines.",
            };

            options.assertAuthorized();

            return result;
        }

        const machineActive = this.#countByMachine.get(options.machineId) ?? 0;

        if (machineActive >= this.#limits.maxConcurrentPerMachine) {
            throw new HttpError(
                429,
                `Too many loopback previews are already running on "${options.machineId}" (limit ${this.#limits.maxConcurrentPerMachine}).`,
            );
        }

        if (this.#totalActive >= this.#limits.maxConcurrentTotal) {
            throw new HttpError(
                429,
                `Too many loopback previews are already running (limit ${this.#limits.maxConcurrentTotal}).`,
            );
        }

        const connections = this.#runtime.connections();

        if (connections === undefined) {
            const result: LoopbackPreviewFailure = {
                ok: false,
                kind: "unavailable",
                machineId: options.machineId,
                port,
                request,
                reason: `Remote machine "${options.machineId}" is not configured or unavailable.`,
            };

            options.assertAuthorized();

            return result;
        }

        this.#totalActive += 1;
        this.#countByMachine.set(options.machineId, machineActive + 1);

        const maxHeaderBytes = this.#limits.maxHeaderBytes;
        const maxBodyBytes = this.#limits.maxBodyBytes;
        const maxStderrBytes = this.#limits.maxStderrBytes;
        const maxTotalStdout = maxHeaderBytes + maxBodyBytes + 1;
        const previewAbort = new AbortController();
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        let stdoutBytes = 0;
        let stderrBytes = 0;
        let finalHeaderEnd: number | undefined;
        let currentProc: RemoteProcessHandle | undefined;
        let processExited = false;
        let hasAuthError = false;
        let authError: unknown;
        let terminated = false;
        let terminateError: Error | undefined;
        let timedOut = false;
        let headerLimitExceeded = false;
        let bodyLimitExceeded = false;
        let stderrLimitExceeded = false;
        let wakeOnStop: (() => void) | undefined;

        const closeProcSafely = (): void => {
            if (currentProc !== undefined) {
                try {
                    currentProc.close();
                } catch {
                    // Ignore close races.
                }
            }
        };

        const signalStop = (): void => {
            const wake = wakeOnStop;

            wakeOnStop = undefined;
            wake?.();
        };

        let timeoutTimer: NodeJS.Timeout | undefined;

        const clearTimer = (): void => {
            if (timeoutTimer !== undefined) {
                clearTimeout(timeoutTimer);
                timeoutTimer = undefined;
            }
        };

        const abortPreview = (reason: string): void => {
            if (!terminated) {
                terminated = true;
                terminateError = makeAbortError(reason);
            }

            clearTimer();

            if (!previewAbort.signal.aborted) {
                previewAbort.abort(reason);
            }

            closeProcSafely();
            signalStop();
        };

        timeoutTimer = setTimeout(() => {
            if (terminated) {
                return;
            }

            timedOut = true;

            if (!previewAbort.signal.aborted) {
                previewAbort.abort("timeout");
            }

            closeProcSafely();
            signalStop();
        }, this.#limits.timeoutMs);
        timeoutTimer.unref();

        const activeEntry: ActivePreview = {
            machineId: options.machineId,
            abort: abortPreview,
        };

        this.#active.add(activeEntry);

        const onParentAbort = (): void => {
            abortPreview("Loopback preview was cancelled.");
        };

        if (options.signal?.aborted) {
            onParentAbort();
        } else {
            options.signal?.addEventListener("abort", onParentAbort, { once: true });
        }

        const onStdout = (bytes: Uint8Array): void => {
            if (
                terminated ||
                timedOut ||
                headerLimitExceeded ||
                bodyLimitExceeded ||
                stderrLimitExceeded ||
                bytes.byteLength === 0
            ) {
                return;
            }

            const remaining = maxTotalStdout - stdoutBytes;
            const take = Math.min(bytes.byteLength, Math.max(0, remaining));

            if (take > 0) {
                stdoutChunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, take));
            }

            stdoutBytes += bytes.byteLength;

            if (finalHeaderEnd === undefined) {
                const combined =
                    stdoutChunks.length === 1 ? stdoutChunks[0]! : Buffer.concat(stdoutChunks);
                const scanned = scanFinalHeaderEnd(combined, maxHeaderBytes);

                if (scanned === -1 || (scanned === undefined && stdoutBytes > maxHeaderBytes)) {
                    headerLimitExceeded = true;
                    closeProcSafely();
                    signalStop();

                    return;
                }

                if (scanned !== undefined) {
                    finalHeaderEnd = scanned;
                }
            }

            if (finalHeaderEnd !== undefined && stdoutBytes - finalHeaderEnd > maxBodyBytes) {
                bodyLimitExceeded = true;
                closeProcSafely();
                signalStop();

                return;
            }

            if (stdoutBytes >= maxTotalStdout) {
                if (finalHeaderEnd === undefined) {
                    headerLimitExceeded = true;
                } else {
                    bodyLimitExceeded = true;
                }

                closeProcSafely();
                signalStop();
            }
        };

        const onStderr = (bytes: Uint8Array): void => {
            if (
                terminated ||
                timedOut ||
                headerLimitExceeded ||
                bodyLimitExceeded ||
                stderrLimitExceeded ||
                bytes.byteLength === 0
            ) {
                return;
            }

            const remaining = maxStderrBytes - stderrBytes;
            const take = Math.min(bytes.byteLength, Math.max(0, remaining));

            if (take > 0) {
                stderrChunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, take));
            }

            stderrBytes += bytes.byteLength;

            if (stderrBytes > maxStderrBytes) {
                stderrLimitExceeded = true;
                closeProcSafely();
                signalStop();
            }
        };

        let result: LoopbackPreviewResult;

        try {
            if (terminated) {
                throw terminateError ?? makeAbortError("Loopback preview was cancelled.");
            }

            const maxTimeSec = Math.max(1, Math.ceil(this.#limits.timeoutMs / 1000));
            const connectTimeoutSec = Math.min(this.#limits.connectTimeoutSec, maxTimeSec);
            const argv = buildLoopbackPreviewArgv(port, { connectTimeoutSec, maxTimeSec });
            const proc = await connections.openProcess(options.machineId, {
                cwd: options.cwd,
                argv,
                env: LOOPBACK_PREVIEW_SANITIZED_ENV,
                onStdout,
                onStderr,
                signal: previewAbort.signal,
            });

            currentProc = proc;
            void proc.exited.then(
                () => {
                    processExited = true;
                },
                () => {
                    processExited = true;
                },
            );

            try {
                options.assertAuthorized();
            } catch (error) {
                hasAuthError = true;
                authError = error;

                throw error;
            }

            if (terminated) {
                closeProcSafely();

                throw terminateError ?? makeAbortError("Loopback preview was cancelled.");
            }

            if (timedOut || headerLimitExceeded || bodyLimitExceeded || stderrLimitExceeded) {
                closeProcSafely();
            } else {
                try {
                    proc.closeStdin();
                } catch {
                    // Process may already have exited.
                }
            }

            let exitCode: number | undefined;
            let exitError: unknown;

            if (!terminated) {
                const settled = await this.#awaitProcessExit(
                    proc.exited,
                    () =>
                        terminated ||
                        timedOut ||
                        headerLimitExceeded ||
                        bodyLimitExceeded ||
                        stderrLimitExceeded,
                    () => terminated,
                    (wake) => {
                        wakeOnStop = wake;
                    },
                );

                exitCode = settled.exitCode;
                exitError = settled.error;
            }

            if (terminated) {
                throw terminateError ?? makeAbortError("Loopback preview was cancelled.");
            }

            if (timedOut) {
                result = {
                    ok: false,
                    kind: "timeout",
                    machineId: options.machineId,
                    port,
                    request,
                    reason: `Loopback preview timed out after ${this.#limits.timeoutMs} ms.`,
                };
            } else if (headerLimitExceeded || bodyLimitExceeded) {
                const rawStdout =
                    stdoutChunks.length === 0
                        ? Buffer.alloc(0)
                        : stdoutChunks.length === 1
                          ? stdoutChunks[0]!
                          : Buffer.concat(stdoutChunks);

                result = parseLoopbackHttpResponse(rawStdout, {
                    machineId: options.machineId,
                    port,
                    maxHeaderBytes,
                    maxBodyBytes,
                    headerLimitExceeded,
                    bodyLimitExceeded,
                    redact: this.#runtime.redact,
                });
            } else if (stderrLimitExceeded) {
                result = {
                    ok: false,
                    kind: "network",
                    machineId: options.machineId,
                    port,
                    request,
                    reason: `Loopback preview stderr exceeded the ${maxStderrBytes}-byte limit.`,
                };
            } else if (exitError !== undefined) {
                if (
                    exitError instanceof HostKeyChangedError ||
                    exitError instanceof HostKeyUnknownError ||
                    exitError instanceof HttpError ||
                    isAbortError(exitError)
                ) {
                    throw exitError;
                }

                result = classifyRemoteSpawnError(
                    exitError,
                    options.machineId,
                    port,
                    request,
                    this.#runtime.cleanText,
                );
            } else if (exitCode !== 0) {
                const stderrText =
                    stderrChunks.length === 0 ? "" : Buffer.concat(stderrChunks).toString("utf8");

                result = classifyCurlExit(
                    exitCode ?? -1,
                    stderrText,
                    options.machineId,
                    port,
                    request,
                );
            } else {
                const rawStdout =
                    stdoutChunks.length === 0
                        ? Buffer.alloc(0)
                        : stdoutChunks.length === 1
                          ? stdoutChunks[0]!
                          : Buffer.concat(stdoutChunks);

                result = parseLoopbackHttpResponse(rawStdout, {
                    machineId: options.machineId,
                    port,
                    maxHeaderBytes,
                    maxBodyBytes,
                    redact: this.#runtime.redact,
                });
            }
        } catch (error) {
            if (hasAuthError && error === authError) {
                throw error;
            }

            if (terminated) {
                throw terminateError ?? makeAbortError("Loopback preview was cancelled.");
            }

            if (
                error instanceof HostKeyChangedError ||
                error instanceof HostKeyUnknownError ||
                error instanceof HttpError
            ) {
                throw error;
            }

            if (timedOut) {
                result = {
                    ok: false,
                    kind: "timeout",
                    machineId: options.machineId,
                    port,
                    request,
                    reason: `Loopback preview timed out after ${this.#limits.timeoutMs} ms.`,
                };
            } else if (isAbortError(error)) {
                throw error;
            } else {
                result = classifyRemoteSpawnError(
                    error,
                    options.machineId,
                    port,
                    request,
                    this.#runtime.cleanText,
                );
            }
        } finally {
            clearTimer();
            wakeOnStop = undefined;
            options.signal?.removeEventListener("abort", onParentAbort);

            if (currentProc !== undefined && !processExited) {
                closeProcSafely();
            }

            this.#active.delete(activeEntry);

            const nextMachineCount = (this.#countByMachine.get(options.machineId) ?? 1) - 1;

            if (nextMachineCount <= 0) {
                this.#countByMachine.delete(options.machineId);
            } else {
                this.#countByMachine.set(options.machineId, nextMachineCount);
            }

            this.#totalActive = Math.max(0, this.#totalActive - 1);
        }

        options.assertAuthorized();

        return result;
    }

    #awaitProcessExit(
        exited: Promise<number>,
        shouldStop: () => boolean,
        isTerminated: () => boolean,
        registerWake: (wake: () => void) => void,
    ): Promise<{ readonly exitCode?: number; readonly error?: unknown }> {
        exited.catch(() => {});

        return new Promise((resolve) => {
            let done = false;
            let graceTimer: NodeJS.Timeout | undefined;

            const finish = (outcome: { readonly exitCode?: number; readonly error?: unknown }) => {
                if (done) {
                    return;
                }

                done = true;

                if (graceTimer !== undefined) {
                    clearTimeout(graceTimer);
                    graceTimer = undefined;
                }

                resolve(outcome);
            };

            const onStop = (): void => {
                if (done) {
                    return;
                }

                if (isTerminated()) {
                    finish({});

                    return;
                }

                if (graceTimer === undefined) {
                    graceTimer = setTimeout(() => {
                        finish({});
                    }, KILL_EXIT_GRACE_MS);
                    graceTimer.unref();
                }
            };

            registerWake(onStop);

            if (shouldStop()) {
                onStop();
            }

            exited.then(
                (exitCode) => {
                    finish({ exitCode });
                },
                (error: unknown) => {
                    finish({ error });
                },
            );
        });
    }
}
