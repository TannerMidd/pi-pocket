/**
 * Peer transport endpoint, canonical route, and header hygiene validation (§E, §H, rules 34 and 37).
 *
 * Pure offline validation: never opens sockets, resolves DNS, or follows redirects.
 * Note: `isLoopbackHostname` is syntax-only; Slice 2's outbound HTTP client MUST verify the
 * actual resolved/connected remote IP address is loopback (`127.0.0.0/8` or `::1`) before sending
 * any plain `http:` request.
 */
import {
    FORBIDDEN_PEER_TEXT,
    MAX_PATH_LENGTH,
    MAX_QUERY_LENGTH,
    MAX_QUERY_PARAMS,
    MAX_URL_LENGTH,
    PEER_ROUTE_PREFIX,
    PeerProtocolError,
} from "./limits.ts";

/** Dotted-quad IPv4 loopback (`127.0.0.0/8`), matching WHATWG URL's normalized hostname. */
const IPV4_LOOPBACK =
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** Known third-party TLS-terminating tunnel host patterns that require explicit opt-in (§H, rule 37). */
const TLS_TERMINATING_TUNNELS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
    { pattern: /^[a-z0-9-]+\.trycloudflare\.com$/, label: "Cloudflare quick tunnel" },
    { pattern: /^[a-z0-9-]+\.ngrok(?:-free)?\.(?:app|dev|io)$/, label: "ngrok tunnel" },
    { pattern: /^[a-z0-9-]+\.loca\.lt$/, label: "localtunnel" },
];

/** Allowed HTTP methods on `/peer/v1/*` (§E). */
export type PeerHttpMethod = "GET" | "POST";

const ALLOWED_METHODS = new Set<string>(["GET", "POST"]);
const ROUTE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const QUERY_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ENCODED_PATH_TRICK = /%(?:2e|2f|5c|00)/i;

/** Credential-bearing headers that must never cross a peer link (rule 34). */
export const FORBIDDEN_PEER_HEADERS: ReadonlySet<string> = new Set([
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-pocket-token",
    "x-owner-token",
]);

/** Query parameter names that look like credentials and must never appear in peer URLs (rule 34). */
const FORBIDDEN_QUERY_KEYS: ReadonlySet<string> = new Set([
    "token",
    "auth",
    "authorization",
    "access_token",
    "api_key",
    "apikey",
    "secret",
    "password",
    "passwd",
    "cookie",
    "owner_token",
    "pairing",
    "pairing_secret",
]);

export interface NormalizedPeerEndpoint {
    readonly origin: string;
    readonly url: string;
    readonly protocol: "https:" | "http:";
    readonly host: string;
    readonly hostname: string;
    readonly port: string;
    readonly isLoopback: boolean;
    readonly tlsTerminatingTunnel: string | undefined;
}

export interface NormalizePeerEndpointOptions {
    /** Allow plain `http:` for loopback hosts (`localhost`, `127.0.0.0/8`, `[::1]`). Default: true (rule 37). */
    readonly allowLoopbackHttp?: boolean;
    /** Explicit opt-in for known TLS-terminating third-party tunnels such as Cloudflare quick tunnels (§H). */
    readonly allowTlsTerminatingTunnel?: boolean;
    /** Prior endpoint for this link; if it was `https:`, downgrading to `http:` is rejected (rule 37). */
    readonly previousEndpoint?: Pick<NormalizedPeerEndpoint, "protocol">;
}

export interface NormalizedPeerRoute {
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly query: string;
}

export type PeerHeaderValue = string | readonly string[] | undefined;
export type PeerHeaderMap = Readonly<Record<string, PeerHeaderValue>>;

/**
 * Normalize a DNS hostname consistently for identity, loopback, and tunnel consent checks:
 * lowercase and strip a single trailing FQDN dot. Rejects empty labels or repeated trailing dots.
 */
function normalizeDnsHostname(hostname: string): string {
    const lower = hostname.toLowerCase();

    if (lower.startsWith("[") && lower.endsWith("]")) {
        return lower;
    }

    if (lower.endsWith("..") || lower.includes("..") || lower.startsWith(".")) {
        throw new PeerProtocolError("INVALID_ENDPOINT", 400, "Peer endpoint host name is invalid.");
    }

    const stripped = lower.endsWith(".") ? lower.slice(0, -1) : lower;

    if (stripped.length === 0) {
        throw new PeerProtocolError("INVALID_ENDPOINT", 400, "Peer endpoint must include a host.");
    }

    return stripped;
}

/** True only for loopback hostnames (`localhost`, `127.0.0.0/8`, `[::1]`) after DNS normalization. */
export function isLoopbackHostname(hostname: string): boolean {
    const lower = hostname.toLowerCase();

    if (lower === "[::1]" || lower === "::1") {
        return true;
    }

    let normalized: string;

    try {
        normalized = normalizeDnsHostname(lower);
    } catch {
        return false;
    }

    return normalized === "localhost" || IPV4_LOOPBACK.test(normalized);
}

/** Return the tunnel label if `hostname` (normalized for case and trailing dot) is a TLS-terminating tunnel. */
export function detectTlsTerminatingTunnel(hostname: string): string | undefined {
    let normalized: string;

    try {
        normalized = normalizeDnsHostname(hostname);
    } catch {
        return undefined;
    }

    for (const entry of TLS_TERMINATING_TUNNELS) {
        if (entry.pattern.test(normalized)) {
            return entry.label;
        }
    }

    return undefined;
}

/** Refuse downgrading a link from `https:` to `http:` (rule 37). */
export function assertNoTransportDowngrade(
    previous: Pick<NormalizedPeerEndpoint, "protocol">,
    next: Pick<NormalizedPeerEndpoint, "protocol">,
): void {
    if (previous.protocol === "https:" && next.protocol === "http:") {
        throw new PeerProtocolError(
            "DOWNGRADE_FORBIDDEN",
            400,
            "Cannot downgrade an https peer link to http.",
        );
    }
}

/**
 * Validate and normalize a peer server's base endpoint URL (§H, rules 34 and 37).
 *
 * Accepts only `https:` (or `http:` for loopback when allowed), with root path only, no
 * credentials/userinfo, no query string, and no fragment. Normalizes DNS hostnames (case and
 * trailing FQDN dot) before tunnel consent and loopback checks.
 */
export function normalizePeerEndpoint(
    input: unknown,
    options: NormalizePeerEndpointOptions = {},
): NormalizedPeerEndpoint {
    if (typeof input !== "string") {
        throw new PeerProtocolError("INVALID_ENDPOINT", 400, "Peer endpoint must be a URL string.");
    }

    const trimmed = input.trim();

    if (trimmed.length === 0) {
        throw new PeerProtocolError("INVALID_ENDPOINT", 400, "Peer endpoint is required.");
    }

    if (trimmed.length > MAX_URL_LENGTH) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `Peer endpoint must be at most ${MAX_URL_LENGTH} characters.`,
        );
    }

    if (FORBIDDEN_PEER_TEXT.test(trimmed) || /\s/.test(trimmed) || trimmed.includes("\\")) {
        throw new PeerProtocolError(
            "INVALID_ENDPOINT",
            400,
            "Peer endpoint contains forbidden characters.",
        );
    }

    let parsed: URL;

    try {
        parsed = new URL(trimmed);
    } catch {
        throw new PeerProtocolError(
            "INVALID_ENDPOINT",
            400,
            "Peer endpoint must be a valid https:// URL.",
        );
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new PeerProtocolError(
            "INVALID_ENDPOINT",
            400,
            "Peer endpoint must use https:// (or http:// for loopback only).",
        );
    }

    // Refuse userinfo even when empty (e.g. `https://@host/`), which URL strips from username/password.
    const afterScheme = trimmed.slice(parsed.protocol.length + 2);
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";

    if (parsed.username !== "" || parsed.password !== "" || authority.includes("@")) {
        throw new PeerProtocolError(
            "CREDENTIALS_FORBIDDEN",
            400,
            "Peer endpoint must not include credentials.",
        );
    }

    if (parsed.search !== "" || trimmed.includes("?")) {
        throw new PeerProtocolError(
            "INVALID_ENDPOINT",
            400,
            "Peer endpoint must not include a query string.",
        );
    }

    if (parsed.hash !== "" || trimmed.includes("#")) {
        throw new PeerProtocolError(
            "INVALID_ENDPOINT",
            400,
            "Peer endpoint must not include a fragment.",
        );
    }

    const rawPath = afterScheme.slice(authority.length);

    if (parsed.pathname !== "/" || (rawPath !== "" && rawPath !== "/")) {
        throw new PeerProtocolError(
            "INVALID_ENDPOINT",
            400,
            "Peer endpoint must be an origin without a subpath.",
        );
    }

    const hostname = normalizeDnsHostname(parsed.hostname);
    const host = parsed.port === "" ? hostname : `${hostname}:${parsed.port}`;
    const origin = `${parsed.protocol}//${host}`;
    const loopback = isLoopbackHostname(hostname);
    const allowLoopbackHttp = options.allowLoopbackHttp ?? true;

    if (parsed.protocol === "http:" && (!loopback || !allowLoopbackHttp)) {
        throw new PeerProtocolError(
            "HTTP_FORBIDDEN",
            400,
            "Plain http:// peer endpoints are forbidden outside loopback.",
        );
    }

    const tunnel = detectTlsTerminatingTunnel(hostname);

    if (tunnel !== undefined && options.allowTlsTerminatingTunnel !== true) {
        throw new PeerProtocolError(
            "TLS_TUNNEL_OPT_IN_REQUIRED",
            400,
            `${tunnel} endpoints terminate TLS at a third party and require explicit opt-in.`,
        );
    }

    const normalized: NormalizedPeerEndpoint = {
        origin,
        url: origin,
        protocol: parsed.protocol,
        host,
        hostname,
        port: parsed.port,
        isLoopback: loopback,
        tlsTerminatingTunnel: tunnel,
    };

    if (options.previousEndpoint !== undefined) {
        assertNoTransportDowngrade(options.previousEndpoint, normalized);
    }

    return normalized;
}

/** Validate and canonicalize a `/peer/v1/*` request method, path, and optional query string. */
export function normalizePeerRoute(
    method: unknown,
    path: unknown,
    query: unknown = "",
): NormalizedPeerRoute {
    if (typeof method !== "string") {
        throw new PeerProtocolError("INVALID_ROUTE", 400, "Request method must be a string.");
    }

    const upperMethod = method.toUpperCase();

    if (!ALLOWED_METHODS.has(upperMethod)) {
        throw new PeerProtocolError(
            "INVALID_ROUTE",
            400,
            "Peer routes accept only GET and POST requests.",
        );
    }

    if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_LENGTH) {
        throw new PeerProtocolError(
            "INVALID_ROUTE",
            400,
            `Request path must be 1 to ${MAX_PATH_LENGTH} characters.`,
        );
    }

    if (
        FORBIDDEN_PEER_TEXT.test(path) ||
        /\s/.test(path) ||
        path.includes("?") ||
        path.includes("#") ||
        path.includes("\\") ||
        ENCODED_PATH_TRICK.test(path) ||
        !path.startsWith(PEER_ROUTE_PREFIX) ||
        path.endsWith("/")
    ) {
        throw new PeerProtocolError("INVALID_ROUTE", 400, "Request path is invalid.");
    }

    const segments = path.slice(PEER_ROUTE_PREFIX.length).split("/");

    if (segments.length === 0 || segments.length > 8) {
        throw new PeerProtocolError("INVALID_ROUTE", 400, "Request path has an invalid depth.");
    }

    for (const segment of segments) {
        if (
            segment === "" ||
            segment === "." ||
            segment === ".." ||
            !ROUTE_SEGMENT_RE.test(segment)
        ) {
            throw new PeerProtocolError("INVALID_ROUTE", 400, "Request path segment is invalid.");
        }
    }

    return {
        method: upperMethod as PeerHttpMethod,
        path,
        query: normalizePeerQuery(query),
    };
}

/** Split a raw HTTP request target (`path` or `path?query`) and validate via `normalizePeerRoute`. */
export function parsePeerRequestTarget(method: unknown, rawTarget: unknown): NormalizedPeerRoute {
    if (typeof rawTarget !== "string" || rawTarget.includes("#")) {
        throw new PeerProtocolError("INVALID_ROUTE", 400, "Request target is invalid.");
    }

    const qIndex = rawTarget.indexOf("?");

    return qIndex === -1
        ? normalizePeerRoute(method, rawTarget, "")
        : normalizePeerRoute(method, rawTarget.slice(0, qIndex), rawTarget.slice(qIndex + 1));
}

/** Validate and canonically sort a peer query string (without leading `?`). */
export function normalizePeerQuery(query: unknown): string {
    if (query === undefined || query === null || query === "") {
        return "";
    }

    if (typeof query !== "string" || query.startsWith("?")) {
        throw new PeerProtocolError(
            "INVALID_ROUTE",
            400,
            "Query string must be text without a leading '?'.",
        );
    }

    if (query.length > MAX_QUERY_LENGTH) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `Query string must be at most ${MAX_QUERY_LENGTH} characters.`,
        );
    }

    if (FORBIDDEN_PEER_TEXT.test(query) || /\s/.test(query) || query.includes("#")) {
        throw new PeerProtocolError(
            "INVALID_ROUTE",
            400,
            "Query string contains forbidden characters.",
        );
    }

    const rawPairs = query.split("&");

    if (rawPairs.length > MAX_QUERY_PARAMS) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `Query string must have at most ${MAX_QUERY_PARAMS} parameters.`,
        );
    }

    const pairs: [string, string][] = [];

    for (const part of rawPairs) {
        if (part === "") {
            throw new PeerProtocolError("INVALID_ROUTE", 400, "Query has an empty parameter.");
        }

        const eqIndex = part.indexOf("=");
        const rawKey = eqIndex === -1 ? part : part.slice(0, eqIndex);
        const rawValue = eqIndex === -1 ? "" : part.slice(eqIndex + 1);
        let key: string;
        let value: string;

        try {
            key = decodeURIComponent(rawKey);
            value = decodeURIComponent(rawValue);
        } catch {
            throw new PeerProtocolError("INVALID_ROUTE", 400, "Malformed percent-encoding.");
        }

        if (!QUERY_KEY_RE.test(key) || FORBIDDEN_PEER_TEXT.test(value)) {
            throw new PeerProtocolError("INVALID_ROUTE", 400, "Invalid query parameter.");
        }

        if (FORBIDDEN_QUERY_KEYS.has(key.toLowerCase())) {
            throw new PeerProtocolError(
                "CREDENTIALS_FORBIDDEN",
                400,
                "Query string must not carry credential parameters.",
            );
        }

        pairs.push([key, value]);
    }

    pairs.sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
    );

    const canonical = pairs
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&");

    if (canonical.length > MAX_QUERY_LENGTH) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `Canonical query string exceeds ${MAX_QUERY_LENGTH} characters.`,
        );
    }

    return canonical;
}

/** Reject any forbidden credential-bearing headers on peer wire traffic (rule 34). */
export function assertNoForbiddenPeerHeaders(headers: PeerHeaderMap): void {
    for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined && FORBIDDEN_PEER_HEADERS.has(name.toLowerCase())) {
            throw new PeerProtocolError(
                "CREDENTIALS_FORBIDDEN",
                401,
                "Credential headers are forbidden on peer links.",
            );
        }
    }
}
