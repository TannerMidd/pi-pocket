// Inert plain-text Tailscale SSH check-mode card and fail-closed URL validator.
// Never renders clickable links, never navigates, never auto-copies, never auto-retries,
// and never persists check URLs in browser storage or history.
import { copyToClipboard } from "./api.js";

const TAILSCALE_CHECK_URL_PREFIX = "https://login.tailscale.com/a/";
const MAX_TAILSCALE_CHECK_URL_LENGTH = 512;
const TAILSCALE_CHECK_PATHNAME = /^\/a\/[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
const DISALLOWED_URL_CHARS =
    /[\s@?#\\%\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2028\u2029\u2800\u3164\uFFA0]/u;

const DEFAULT_CONTEXT_TEXT = "Tailscale SSH requires an additional check before connecting.";
const PLAIN_TEXT_NOTICE =
    "Shown as plain text only. Pi Pocket never opens this URL. Copy or type it into your own browser, complete the check, then select Test again.";
const DEFAULT_UNAVAILABLE_REASON =
    "Tailscale SSH requires an additional check, but no valid check URL was returned. Run ssh manually or complete the check in Tailscale, then select Test again.";
const COPY_SUCCESS_TEXT = "Copied URL";
const COPY_FAILURE_TEXT = "Could not copy automatically; select the URL text above.";
const COPY_STATUS_CLEAR_MS = 2500;

/**
 * Client-side fail-closed mirror of the server Tailscale SSH check URL allowlist.
 * Accepts only canonical `https://login.tailscale.com/a/<id>` URLs with no credentials,
 * port, query, fragment, escapes, whitespace, or invisible/bidi/control characters.
 */
export function isSafeTailscaleCheckUrl(raw) {
    if (typeof raw !== "string") {
        return false;
    }

    if (raw.length === 0 || raw.length > MAX_TAILSCALE_CHECK_URL_LENGTH) {
        return false;
    }

    if (!raw.startsWith(TAILSCALE_CHECK_URL_PREFIX)) {
        return false;
    }

    if (DISALLOWED_URL_CHARS.test(raw)) {
        return false;
    }

    let parsed;

    try {
        parsed = new URL(raw);
    } catch {
        return false;
    }

    return (
        parsed.protocol === "https:" &&
        parsed.username === "" &&
        parsed.password === "" &&
        parsed.hostname === "login.tailscale.com" &&
        parsed.port === "" &&
        parsed.search === "" &&
        parsed.hash === "" &&
        parsed.href === raw &&
        TAILSCALE_CHECK_PATHNAME.test(parsed.pathname)
    );
}

/**
 * Transient card shown when a Tailscale SSH connection requires an additional interactive check.
 * Renders validated check URLs strictly as inert plain text, or fails closed without a URL.
 */
export function TailscaleCheckCard({ pocket, authUrl, context, reason, onRetry, onBack }) {
    const { html, useEffect, useRef, useState } = pocket;
    const [copyStatus, setCopyStatus] = useState("");
    const copyTimerRef = useRef(null);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;

            if (copyTimerRef.current !== null) {
                clearTimeout(copyTimerRef.current);
                copyTimerRef.current = null;
            }
        };
    }, []);

    useEffect(() => {
        setCopyStatus("");

        if (copyTimerRef.current !== null) {
            clearTimeout(copyTimerRef.current);
            copyTimerRef.current = null;
        }
    }, [authUrl]);

    const hasSafeUrl = isSafeTailscaleCheckUrl(authUrl);

    async function handleCopyUrl() {
        if (!hasSafeUrl) {
            return;
        }

        const copied = await copyToClipboard(authUrl);

        if (!mountedRef.current) {
            return;
        }

        setCopyStatus(copied ? COPY_SUCCESS_TEXT : COPY_FAILURE_TEXT);

        if (copyTimerRef.current !== null) {
            clearTimeout(copyTimerRef.current);
        }

        copyTimerRef.current = setTimeout(() => {
            copyTimerRef.current = null;

            if (mountedRef.current) {
                setCopyStatus("");
            }
        }, COPY_STATUS_CLEAR_MS);
    }

    if (!hasSafeUrl) {
        const unavailableText =
            typeof reason === "string" && reason.trim() !== ""
                ? reason
                : DEFAULT_UNAVAILABLE_REASON;

        return html`<section
            class="rm-card rm-ts-card"
            role="region"
            aria-label="Tailscale SSH check required"
        >
            <div class="rm-card-title">Tailscale SSH check required</div>
            <p class="small">${unavailableText}</p>
            <div class="rm-actions">
                <button type="button" class="button primary" onClick=${onRetry}>Test again</button>
                <button type="button" class="button" onClick=${onBack}>Back</button>
            </div>
        </section>`;
    }

    const contextText =
        typeof context === "string" && context.trim() !== "" ? context : DEFAULT_CONTEXT_TEXT;

    return html`<section
        class="rm-card rm-ts-card"
        role="region"
        aria-label="Tailscale SSH check required"
    >
        <div class="rm-card-title">Tailscale SSH check required</div>
        <p class="small">${contextText}</p>
        <p class="small muted">${PLAIN_TEXT_NOTICE}</p>
        <pre class="rm-code rm-ts-url mono" data-testid="tailscale-check-url">${authUrl}</pre>
        <div class="rm-actions">
            <button type="button" class="button" onClick=${() => void handleCopyUrl()}>
                Copy URL
            </button>
            <button type="button" class="button primary" onClick=${onRetry}>Test again</button>
            <button type="button" class="button" onClick=${onBack}>Back</button>
        </div>
        <div class="small muted" role="status" aria-live="polite">${copyStatus}</div>
    </section>`;
}
