/**
 * Bounded detection, strict URL allowlist validation, host-key precedence, and redaction for
 * Tailscale SSH check-mode prompts returned on `ssh` stderr.
 *
 * Host-key failures always take precedence over Tailscale check prompts. Extracted check URLs are
 * strictly validated against the exact `https://login.tailscale.com/a/<token>` route and never
 * echoed into error messages, logs, audit entries, or JSON-serialized errors.
 */

/** Maximum UTF-8 byte length scanned from `ssh` stderr when inspecting for markers or prompts. */
export const MAX_TAILSCALE_STDERR_SCAN_BYTES = 16 * 1024;

/** Maximum accepted character length of a Tailscale SSH check URL. */
export const MAX_TAILSCALE_URL_LENGTH = 512;

/** Maximum characters buffered while resolving a potential Tailscale SSH check URL across chunks. */
export const MAX_TAILSCALE_STREAM_CARRY = MAX_TAILSCALE_URL_LENGTH * 2;

/** Maximum character length of the sanitized Tailscale check context message. */
export const MAX_TAILSCALE_CONTEXT_CHARS = 200;

/** Safe error message carrying zero URL and zero raw stderr for general/tool/session failures. */
export const TAILSCALE_CHECK_SAFE_MESSAGE =
    "Tailscale SSH requires an additional check before connecting. Open Machines → Test as the owner to view the check URL, complete it in your own browser, and retry.";

/** Safe reason returned to the owner on `POST /machines/:id/test` alongside a validated check URL. */
export const TAILSCALE_CHECK_TEST_REASON =
    "Tailscale SSH requires an additional check before connecting. Copy or type the check URL below into your own browser, complete the check, then select Test again.";

/** Safe reason when Tailscale SSH check mode was indicated without a valid check URL. */
export const TAILSCALE_CHECK_UNAVAILABLE_REASON =
    "Tailscale SSH requires an additional check, but no valid check URL was returned. Run ssh manually or complete the check in Tailscale, then select Test again.";

/** Default bounded context string returned with a validated Tailscale check URL. */
export const TAILSCALE_CHECK_DEFAULT_CONTEXT =
    "Tailscale SSH requires an additional check before connecting.";

/** Validated Tailscale SSH check-mode prompt details for owner-only test responses. */
export interface TailscaleCheckInfo {
    readonly authUrl: string;
    readonly context: string;
}

const TAILSCALE_CHECK_URL_PREFIX = "https://login.tailscale.com/a/";
const TAILSCALE_AUTH_PATH_PATTERN = /^\/a\/[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
const DISALLOWED_URL_CHARS = /[\s\p{Cc}\p{Cf}\p{Bidi_Control}\u2028\u2029]/u;
const FORBIDDEN_URL_SYNTAX = /[@?#\\%]/;

/**
 * Matches ANSI/VT terminal escape sequences:
 * - OSC (`ESC ] ... BEL` or `ESC ] ... ST`)
 * - DCS / SOS / PM / APC (`ESC P|^|_ ... ST`)
 * - CSI (`ESC [ ... final` and C1 `0x9b ... final`)
 * - 2-byte ESC sequences (`ESC @.._`)
 */
const TERMINAL_ESCAPES =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/** Control and invisible formatting characters removed (except `\n`) when scanning host-key markers. */
const HOST_KEY_STRIP_CONTROLS =
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu;

const HOST_KEY_ERROR_MARKERS: readonly RegExp[] = [
    /REMOTE HOST IDENTIFICATION HAS CHANGED/i,
    /Host key verification failed/i,
    /No .* host key is known/i,
    /Offending .* key in/i,
    /WARNING:\s*POSSIBLE DNS SPOOFING DETECTED/i,
];

/** Recognizable Tailscale SSH check-mode banner phrasing (bounded quantifier to avoid backtracking). */
const TAILSCALE_CHECK_BANNER_PATTERN =
    /tailscale\s+ssh[\s\S]{0,200}?(?:requires\s+an?\s+additional\s+check|check\s+mode|additional\s+check|to\s+authenticate|authenticate\s+at)/i;

const HTTP_URL_TOKEN_PATTERN = /https?:\/\/[^ \t\r\n]+/gi;
const PROMPT_TARGET_TOKEN_PATTERN =
    /(?:visit[ \t]*:|authenticate[ \t]+at[ \t]*:?)[ \t]*([^ \t\r\n]+)/gi;
const DISALLOWED_SCHEME_PATTERN =
    /(?:^|[\s:(])(?:javascript|data|file|vbscript|blob|tailscale):(?=[^ \t\r\n])/i;
const VISIT_PREFIX_URL_PATTERN = /^visit:(https?:\/\/[^ \t\r\n]+)$/i;

const SCRUB_HTTP_TAILSCALE_AUTH_URL =
    /https?:\/\/[^\s"'<>]*tailscale\.com(?::\d+)?\/a\/[^\s"'<>]*/gi;
const SCRUB_BARE_TAILSCALE_AUTH_URL =
    /(^|[\s("'`<])login\.tailscale\.com(?::\d+)?\/a\/[^\s"'<>]*/gi;
const REDACTED_TAILSCALE_URL = "[tailscale-check-url-redacted]";

const URL_TOKEN_DELIM = /[\s"'<>]/;
const BARE_URL_BOUNDARY = /[\s("'`<]/;
const TAILSCALE_HOST_AUTH_PREFIX = /tailscale\.com(?::\d+)?\/a\//i;
const BARE_URL_AFTER_HOST_PREFIX = /^(?::\d*|(?::\d+)?\/a?)$/;
const BARE_TAILSCALE_HOST = "login.tailscale.com";
const TAILSCALE_DOMAIN = "tailscale.com";
const HTTP_SCHEME_PREFIXES = ["http://", "https://"] as const;

/**
 * Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting a multi-byte UTF-8 sequence
 * or allocating a buffer for an arbitrarily large string.
 */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
    if (text.length === 0 || maxBytes <= 0) {
        return "";
    }

    if (text.length * 3 <= maxBytes) {
        return text;
    }

    let rough = text.length > maxBytes ? text.slice(0, maxBytes) : text;

    if (text.length > maxBytes && rough.length > 0) {
        const lastCode = rough.charCodeAt(rough.length - 1);

        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
            rough = rough.slice(0, -1);
        }
    }

    if (Buffer.byteLength(rough, "utf8") <= maxBytes) {
        return rough;
    }

    const buf = Buffer.from(rough, "utf8").subarray(0, maxBytes);

    let leadIndex = buf.length - 1;

    while (leadIndex >= 0 && (buf[leadIndex]! & 0b1100_0000) === 0b1000_0000) {
        leadIndex -= 1;
    }

    if (leadIndex < 0) {
        return "";
    }

    const lead = buf[leadIndex]!;
    let expectedLen = 1;

    if ((lead & 0b1110_0000) === 0b1100_0000) {
        expectedLen = 2;
    } else if ((lead & 0b1111_0000) === 0b1110_0000) {
        expectedLen = 3;
    } else if ((lead & 0b1111_1000) === 0b1111_0000) {
        expectedLen = 4;
    }

    if (buf.length - leadIndex < expectedLen) {
        return buf.subarray(0, leadIndex).toString("utf8");
    }

    return buf.toString("utf8");
}

/**
 * Whether `stderr` contains an OpenSSH host-key failure marker within the bounded 16 KiB scan
 * window after stripping ANSI escape sequences and control characters.
 */
export function hasHostKeyErrorMarker(stderr: string): boolean {
    if (stderr.length === 0) {
        return false;
    }

    const bounded = truncateUtf8Bytes(stderr, MAX_TAILSCALE_STDERR_SCAN_BYTES);
    const cleaned = bounded
        .replace(TERMINAL_ESCAPES, "")
        .replace(/\r\n?/g, "\n")
        .replace(/\t+/g, " ")
        .replace(HOST_KEY_STRIP_CONTROLS, "");

    for (const marker of HOST_KEY_ERROR_MARKERS) {
        if (marker.test(cleaned)) {
            return true;
        }
    }

    return false;
}

/**
 * Strictly validate a Tailscale SSH check-mode URL against the exact HTTPS allowlist
 * (`https://login.tailscale.com/a/<token>`). Returns the exact input string when valid, else `null`.
 */
export function validateTailscaleCheckUrl(raw: unknown): string | null {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_TAILSCALE_URL_LENGTH) {
        return null;
    }

    if (DISALLOWED_URL_CHARS.test(raw)) {
        return null;
    }

    if (!raw.startsWith(TAILSCALE_CHECK_URL_PREFIX)) {
        return null;
    }

    if (FORBIDDEN_URL_SYNTAX.test(raw)) {
        return null;
    }

    let parsed: URL;

    try {
        parsed = new URL(raw);
    } catch {
        return null;
    }

    if (
        parsed.protocol !== "https:" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.hostname !== "login.tailscale.com" ||
        parsed.port !== "" ||
        parsed.search !== "" ||
        parsed.hash !== "" ||
        parsed.href !== raw ||
        !TAILSCALE_AUTH_PATH_PATTERN.test(parsed.pathname)
    ) {
        return null;
    }

    return raw;
}

/**
 * Parse `ssh` stderr for a Tailscale SSH check-mode prompt within the bounded 16 KiB scan window.
 *
 * Host-key errors always take precedence (`null`). Requires recognizable Tailscale SSH check-mode
 * banner phrasing and exactly one distinct, strictly allowlisted check URL. Fails closed (`null`)
 * on missing, conflicting, or disallowed URLs, and never echoes raw stderr in `context`.
 */
export function parseTailscaleCheckStderr(stderr: string): TailscaleCheckInfo | null {
    if (stderr.length === 0) {
        return null;
    }

    const bounded = truncateUtf8Bytes(stderr, MAX_TAILSCALE_STDERR_SCAN_BYTES);

    if (hasHostKeyErrorMarker(bounded)) {
        return null;
    }

    const deAnsi = bounded.replace(TERMINAL_ESCAPES, "");

    if (!TAILSCALE_CHECK_BANNER_PATTERN.test(deAnsi)) {
        return null;
    }

    if (DISALLOWED_SCHEME_PATTERN.test(deAnsi)) {
        return null;
    }

    const validUrls = new Set<string>();

    for (const match of deAnsi.matchAll(PROMPT_TARGET_TOKEN_PATTERN)) {
        const token = match[1];
        const validated = validateTailscaleCheckUrl(token);

        if (validated === null) {
            return null;
        }

        validUrls.add(validated);
    }

    const httpTokens = deAnsi.match(HTTP_URL_TOKEN_PATTERN) ?? [];

    for (const token of httpTokens) {
        const validated = validateTailscaleCheckUrl(token);

        if (validated === null) {
            return null;
        }

        validUrls.add(validated);
    }

    for (const rawToken of deAnsi.split(/[ \t\r\n]+/)) {
        if (!rawToken.includes("://")) {
            continue;
        }

        const visitMatch = VISIT_PREFIX_URL_PATTERN.exec(rawToken);
        const candidate = visitMatch !== null ? visitMatch[1] : rawToken;
        const validated = validateTailscaleCheckUrl(candidate);

        if (validated === null) {
            return null;
        }

        validUrls.add(validated);
    }

    if (validUrls.size !== 1) {
        return null;
    }

    const [authUrl] = validUrls;

    return {
        authUrl: authUrl!,
        context: TAILSCALE_CHECK_DEFAULT_CONTEXT.slice(0, MAX_TAILSCALE_CONTEXT_CHARS),
    };
}

/**
 * Redact credential-like Tailscale SSH check URLs (both valid and malformed/parameterized) from
 * logs, error messages, and audit text while leaving unrelated Tailscale URLs intact.
 */
export function scrubTailscaleCheckUrls(text: string): string {
    if (text.length === 0) {
        return text;
    }

    return text
        .replace(SCRUB_HTTP_TAILSCALE_AUTH_URL, REDACTED_TAILSCALE_URL)
        .replace(SCRUB_BARE_TAILSCALE_AUTH_URL, `$1${REDACTED_TAILSCALE_URL}`);
}

function scrubWithBoundary(
    text: string,
    atBareBoundary: boolean,
): { readonly out: string; readonly openTail: boolean } {
    let openTail = false;
    let out = text.replace(SCRUB_HTTP_TAILSCALE_AUTH_URL, (match, offset: number) => {
        if (offset + match.length === text.length) {
            openTail = true;
        }

        return REDACTED_TAILSCALE_URL;
    });

    const prefixed = atBareBoundary ? out : `x${out}`;
    let bareOpenTail = false;
    const bareReplaced = prefixed.replace(
        SCRUB_BARE_TAILSCALE_AUTH_URL,
        (match, lead: string, offset: number) => {
            if (offset + match.length === prefixed.length) {
                bareOpenTail = true;
            }

            return `${lead}${REDACTED_TAILSCALE_URL}`;
        },
    );

    out = atBareBoundary ? bareReplaced : bareReplaced.slice(1);

    return { out, openTail: openTail || bareOpenTail };
}

function findTailscaleHostSuffixStart(text: string): number {
    if (text.length === 0) {
        return 0;
    }

    const lower = text.toLowerCase();
    const lastDomain = lower.lastIndexOf(TAILSCALE_DOMAIN);

    if (lastDomain !== -1) {
        const afterDomain = lower.slice(lastDomain + TAILSCALE_DOMAIN.length);

        if (BARE_URL_AFTER_HOST_PREFIX.test(afterDomain)) {
            return lastDomain;
        }
    }

    const maxPrefixLen = Math.min(TAILSCALE_DOMAIN.length - 1, lower.length);

    for (let len = maxPrefixLen; len >= 1; len -= 1) {
        const suffix = lower.slice(lower.length - len);

        if (TAILSCALE_DOMAIN.startsWith(suffix)) {
            return lower.length - len;
        }
    }

    return text.length;
}

/**
 * Bounded streaming scrubber for Tailscale SSH check URLs split across arbitrary chunks.
 *
 * Holds back only trailing URL scheme/host candidates up to `maxCarryChars` so normal prompts emit
 * immediately; once a Tailscale check URL (`.../tailscale.com.../a/...`) is detected (or an
 * unbounded `tailscale.com` URL candidate overflows the carry cap), switches to O(1) tail-scrubbing
 * mode until the next URL delimiter (`[\s"'<>]`) or EOF so arbitrarily long URL tails never leak
 * fragments and never grow memory.
 */
export class TailscaleUrlStreamScrubber {
    readonly #maxCarryChars: number;
    #carry = "";
    #atBareBoundary = true;
    #scrubbingTail = false;
    #inOverflowHttpUrl = false;

    constructor(maxCarryChars = MAX_TAILSCALE_STREAM_CARRY) {
        this.#maxCarryChars = Math.max(64, Math.floor(maxCarryChars));
    }

    push(chunk: string): string {
        if (chunk.length === 0) {
            return "";
        }

        if (this.#scrubbingTail) {
            let delimIdx = -1;

            for (let i = 0; i < chunk.length; i += 1) {
                if (URL_TOKEN_DELIM.test(chunk[i]!)) {
                    delimIdx = i;
                    break;
                }
            }

            if (delimIdx === -1) {
                return "";
            }

            this.#scrubbingTail = false;
            this.#atBareBoundary = false;

            return this.#pushNormal(chunk.slice(delimIdx));
        }

        if (this.#inOverflowHttpUrl) {
            return this.#pushOverflowHttpUrl(chunk);
        }

        return this.#pushNormal(chunk);
    }

    flush(): string {
        if (this.#scrubbingTail) {
            this.#scrubbingTail = false;
            this.#carry = "";
            this.#atBareBoundary = true;

            return "";
        }

        if (this.#inOverflowHttpUrl) {
            const tail = this.#carry;

            this.#inOverflowHttpUrl = false;
            this.#carry = "";
            this.#atBareBoundary = true;

            return tail;
        }

        const tail = this.#carry;
        const atBare = this.#atBareBoundary;

        this.#carry = "";
        this.#atBareBoundary = true;

        if (tail.length === 0) {
            return "";
        }

        return scrubWithBoundary(tail, atBare).out;
    }

    wipe(): void {
        this.#carry = "";
        this.#atBareBoundary = true;
        this.#scrubbingTail = false;
        this.#inOverflowHttpUrl = false;
    }

    #pushOverflowHttpUrl(chunk: string): string {
        const combined = `${this.#carry}${chunk}`;

        this.#carry = "";

        let delimIdx = -1;

        for (let i = 0; i < combined.length; i += 1) {
            if (URL_TOKEN_DELIM.test(combined[i]!)) {
                delimIdx = i;
                break;
            }
        }

        const tokenPart = delimIdx === -1 ? combined : combined.slice(0, delimIdx);
        const match = TAILSCALE_HOST_AUTH_PREFIX.exec(tokenPart);

        if (match !== null) {
            this.#inOverflowHttpUrl = false;
            const before = tokenPart.slice(0, match.index);

            if (delimIdx === -1) {
                this.#scrubbingTail = true;
                this.#atBareBoundary = false;

                return `${before}${REDACTED_TAILSCALE_URL}`;
            }

            this.#atBareBoundary = false;

            return `${before}${REDACTED_TAILSCALE_URL}${this.#pushNormal(combined.slice(delimIdx))}`;
        }

        if (delimIdx !== -1) {
            this.#inOverflowHttpUrl = false;
            this.#atBareBoundary = false;

            return `${tokenPart}${this.#pushNormal(combined.slice(delimIdx))}`;
        }

        const suffixStart = findTailscaleHostSuffixStart(tokenPart);
        const suffixLen = tokenPart.length - suffixStart;

        if (suffixLen > this.#maxCarryChars) {
            this.#inOverflowHttpUrl = false;
            this.#scrubbingTail = true;
            this.#atBareBoundary = false;

            return `${tokenPart.slice(0, suffixStart)}${REDACTED_TAILSCALE_URL}`;
        }

        this.#carry = tokenPart.slice(suffixStart);

        return tokenPart.slice(0, suffixStart);
    }

    #pushNormal(chunk: string): string {
        const input = `${this.#carry}${chunk}`;

        this.#carry = "";

        if (input.length === 0) {
            return "";
        }

        const { out, openTail } = scrubWithBoundary(input, this.#atBareBoundary);

        if (openTail) {
            this.#scrubbingTail = true;
            this.#atBareBoundary = false;

            return out;
        }

        let lastDelim = -1;

        for (let i = out.length - 1; i >= 0; i -= 1) {
            if (URL_TOKEN_DELIM.test(out[i]!)) {
                lastDelim = i;
                break;
            }
        }

        const tokenStart = lastDelim + 1;

        if (tokenStart === out.length) {
            this.#atBareBoundary = BARE_URL_BOUNDARY.test(out[out.length - 1]!);

            return out;
        }

        const token = out.slice(tokenStart);
        const lowerToken = token.toLowerCase();
        const httpIdx = lowerToken.indexOf(HTTP_SCHEME_PREFIXES[0]);
        const httpsIdx = lowerToken.indexOf(HTTP_SCHEME_PREFIXES[1]);
        let schemeIdx = -1;

        if (httpIdx !== -1 && httpsIdx !== -1) {
            schemeIdx = Math.min(httpIdx, httpsIdx);
        } else if (httpIdx !== -1) {
            schemeIdx = httpIdx;
        } else if (httpsIdx !== -1) {
            schemeIdx = httpsIdx;
        }

        let httpCandidateStart: number | undefined;

        if (schemeIdx !== -1) {
            const candidateStart = tokenStart + schemeIdx;
            const candidateLen = out.length - candidateStart;

            if (candidateLen > this.#maxCarryChars) {
                if (lowerToken.slice(schemeIdx).includes(TAILSCALE_DOMAIN)) {
                    this.#scrubbingTail = true;
                    this.#atBareBoundary = false;

                    return `${out.slice(0, candidateStart)}${REDACTED_TAILSCALE_URL}`;
                }

                this.#inOverflowHttpUrl = true;
                this.#atBareBoundary = false;
                const suffixStart = findTailscaleHostSuffixStart(out.slice(candidateStart));
                const emitEnd = candidateStart + suffixStart;

                this.#carry = out.slice(emitEnd);

                return out.slice(0, emitEnd);
            }

            httpCandidateStart = candidateStart;
        } else {
            const maxPrefixLen = Math.min(7, lowerToken.length);

            for (let len = maxPrefixLen; len >= 1; len -= 1) {
                const suffix = lowerToken.slice(lowerToken.length - len);

                if (
                    HTTP_SCHEME_PREFIXES[0].startsWith(suffix) ||
                    HTTP_SCHEME_PREFIXES[1].startsWith(suffix)
                ) {
                    httpCandidateStart = out.length - len;
                    break;
                }
            }
        }

        let lastBareBoundary = -1;

        for (let i = out.length - 1; i >= 0; i -= 1) {
            if (BARE_URL_BOUNDARY.test(out[i]!)) {
                lastBareBoundary = i;
                break;
            }
        }

        let bareCandidateStart: number | undefined;

        if (lastBareBoundary !== -1 || this.#atBareBoundary) {
            const bareStart = lastBareBoundary + 1;
            const bareTail = out.slice(bareStart);
            const lowerBare = bareTail.toLowerCase();

            if (lowerBare.length > 0) {
                if (lowerBare.length <= BARE_TAILSCALE_HOST.length) {
                    if (BARE_TAILSCALE_HOST.startsWith(lowerBare)) {
                        bareCandidateStart = bareStart;
                    }
                } else if (lowerBare.startsWith(BARE_TAILSCALE_HOST)) {
                    const afterHost = lowerBare.slice(BARE_TAILSCALE_HOST.length);

                    if (BARE_URL_AFTER_HOST_PREFIX.test(afterHost)) {
                        if (bareTail.length > this.#maxCarryChars) {
                            this.#scrubbingTail = true;
                            this.#atBareBoundary = false;

                            return `${out.slice(0, bareStart)}${REDACTED_TAILSCALE_URL}`;
                        }

                        bareCandidateStart = bareStart;
                    }
                }
            }
        }

        let cut = out.length;

        if (httpCandidateStart !== undefined && httpCandidateStart < cut) {
            cut = httpCandidateStart;
        }

        if (bareCandidateStart !== undefined && bareCandidateStart < cut) {
            cut = bareCandidateStart;
        }

        const ready = out.slice(0, cut);

        this.#carry = out.slice(cut);

        if (cut > 0) {
            this.#atBareBoundary = BARE_URL_BOUNDARY.test(out[cut - 1]!);
        }

        return ready;
    }
}

/**
 * Error thrown when an SSH connection requires a Tailscale SSH additional check.
 *
 * `message` and `toJSON()` carry only the safe non-URL guidance so logs, transcripts, tool errors,
 * and accidental JSON serialization never leak `authUrl`.
 */
export class TailscaleCheckRequiredError extends Error {
    readonly authUrl: string;
    readonly context: string;

    constructor(info: TailscaleCheckInfo) {
        super(TAILSCALE_CHECK_SAFE_MESSAGE);
        this.name = "TailscaleCheckRequiredError";
        this.authUrl = info.authUrl;
        this.context = info.context;
    }

    toJSON(): { readonly name: string; readonly message: string } {
        return {
            name: this.name,
            message: this.message,
        };
    }
}
