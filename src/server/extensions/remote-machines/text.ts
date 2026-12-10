/**
 * Sanitizing and redacting text received from `ssh` or a remote machine (security rules 20 and 24).
 *
 * Every route and provider error that carries text from `ssh` or a remote daemon runs through
 * `cleanRemoteText` so hidden owner secrets are redacted, terminal escape sequences and control
 * characters are stripped, and length is capped at 2,000 characters.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketHost } from "../../host.ts";
import { scrubTailscaleCheckUrls } from "./tailscale-check.ts";

/** Maximum character length of cleaned remote or `ssh` diagnostic text. */
export const MAX_REMOTE_ERROR_CHARS = 2000;

/**
 * Matches ANSI/VT terminal escape sequences:
 * - OSC (`ESC ] ... BEL` or `ESC ] ... ST`)
 * - DCS / SOS / PM / APC (`ESC P|^|_ ... ST`)
 * - CSI (`ESC [ ... final` and C1 `0x9b ... final`)
 * - 2-byte ESC sequences (`ESC @.._`)
 */
const TERMINAL_ESCAPES =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/** Line breaks and tabs normalized to spaces before stripping remaining control characters. */
const WHITESPACE_CONTROLS = /[\r\n\t]+/g;

/** Remaining control characters, bidi overrides, and Unicode line/paragraph separators. */
const REMAINING_CONTROLS = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

/** Build a redaction function backed by `host.redactHidden` (conversation 0 = global hidden values). */
export function createRedactor(host?: Pick<PocketHost, "redactHidden">): (text: string) => string {
    if (typeof host?.redactHidden !== "function") {
        return (text) => text;
    }

    const redact = host.redactHidden;

    return (text: string): string => redact(text, 0 as unknown as ConversationId);
}

/**
 * Build a streaming safe-cut function backed by `host.redactHiddenSafe` (conversation 0 = global
 * hidden values). Returns `undefined` when the host does not expose `redactHiddenSafe`.
 */
export function createRedactorSafe(
    host?: Pick<PocketHost, "redactHiddenSafe">,
): ((text: string) => number) | undefined {
    if (typeof host?.redactHiddenSafe !== "function") {
        return undefined;
    }

    const redactSafe = host.redactHiddenSafe;

    return (text: string): number => redactSafe(text, 0 as unknown as ConversationId);
}

/**
 * Redact hidden values, strip terminal escape sequences and control characters, and cap length at
 * `MAX_REMOTE_ERROR_CHARS` (2,000 characters).
 */
export function cleanRemoteText(
    text: string,
    redact?: (value: string) => string,
    maxChars = MAX_REMOTE_ERROR_CHARS,
): string {
    let out = redact ? redact(text) : text;

    out = out.replace(TERMINAL_ESCAPES, "");
    out = out.replace(WHITESPACE_CONTROLS, " ");
    out = out.replace(REMAINING_CONTROLS, "");
    out = scrubTailscaleCheckUrls(out);

    if (redact) {
        // Re-run redaction in case an escape sequence sat inside a hidden value.
        out = redact(out);
    }

    out = out.trim();

    if (out.length > maxChars) {
        out = out.slice(0, maxChars);
    }

    return out;
}
