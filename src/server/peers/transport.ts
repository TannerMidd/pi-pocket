/**
 * Reusable, allow-listed, bounded server-side outbound transport for Pi Pocket peers (M3 slice 2b.2,
 * §H, rules 34, 37, 43, and 49).
 *
 * Security invariants:
 * - Hardcoded fixed operation table only (no arbitrary URL/path/verb/header relay).
 * - Strict total deadline covering DNS lookup, connect, TLS handshake, response headers, and body.
 * - Strict raw response byte caps enforced on both `Content-Length` and streamed chunks before any
 *   caller sees the bytes; never auto-parses JSON or auto-decompresses.
 * - Never follows redirects (any 3xx fails closed with `REDIRECT_FORBIDDEN`).
 * - Never forwards cookies, bearer tokens, or credential headers, and rejects them on replies.
 * - Never uses environment proxies (`agent: false`).
 * - Plain `http://` resolves DNS at most once, verifies EVERY resolved IP is numeric loopback
 *   (`127.0.0.0/8` or `::1`, never IPv4-mapped) BEFORE opening any socket, and connects using only
 *   those pinned numeric addresses (zero second DNS lookup).
 * - `https://` retains full TLS certificate and hostname verification (`rejectUnauthorized: true`,
 *   SNI `servername` for DNS names) while still pinning the single DNS lookup under the deadline.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import {
    assertNoForbiddenPeerHeaders,
    isTailscaleOverlayIp,
    matchesConnectedAddress,
    type NormalizedPeerEndpoint,
    normalizePeerEndpoint,
    normalizePeerRoute,
    type PeerHeaderMap,
    type PeerHttpMethod,
} from "./endpoint.ts";
import { parseFingerprint, type PeerFingerprint } from "./identity.ts";
import {
    assertSafeNonNegativeInt,
    type Clock,
    MAX_DESCRIPTOR_BYTES,
    MAX_PAIR_REQUEST_BYTES,
    MAX_PAIR_RESPONSE_BYTES,
    MAX_PEER_APPROVAL_ANSWER_BYTES,
    MAX_PEER_APPROVAL_DECIDE_RESPONSE_BYTES,
    MAX_PEER_APPROVALS_RESPONSE_BYTES,
    MAX_PEER_CONTROL_BODY_BYTES,
    MAX_PEER_DISCOVERY_RESPONSE_BYTES,
    MAX_PEER_MESSAGE_BODY_BYTES,
    MAX_PEER_MUTATION_RESPONSE_BYTES,
    MAX_PEER_REPORT_ACK_BYTES,
    MAX_PEER_REPORT_BODY_BYTES,
    MAX_PEER_RESPONSE_HEADER_BYTES,
    MAX_PEER_SPEND_RESPONSE_BYTES,
    MAX_PEER_START_BODY_BYTES,
    MAX_PEER_TRANSFER_BODY_BYTES,
    MAX_PEER_TRANSFER_RESPONSE_BYTES,
    MAX_PROBE_RESPONSE_BYTES,
    MAX_RESPONSE_BYTES,
    MAX_UNLINK_RESPONSE_BYTES,
    PEER_MAX_TIMEOUT_MS,
    PeerProtocolError,
    SYSTEM_CLOCK,
} from "./limits.ts";
import { verifyPeerPinnedX509Certificate } from "./peer-tls-cert.ts";

/** Fixed allow-listed P1 peer wire operations (no generic relay or arbitrary path proxy). */
export type PeerWireOperation =
    | "descriptor"
    | "pair"
    | "probe"
    | "unlink"
    | "sessions.list"
    | "sessions.entries"
    | "events"
    | "folders"
    | "models"
    | "spend"
    | "sessions.start"
    | "sessions.message"
    | "sessions.stop"
    | "sessions.archive"
    | "sessions.transfer"
    | "approvals.list"
    | "approvals.decide"
    | "reports.deliver";

interface WireOperationSpec {
    readonly method: PeerHttpMethod;
    readonly path?: string;
    readonly pathPattern?: RegExp;
    readonly allowQuery: boolean;
    readonly allowedQueryKeys?: ReadonlySet<string>;
    readonly maxRequestBytes: number;
    readonly maxResponseBytes: number;
}

const SESSION_ENTRIES_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/entries$/;
const SESSION_MESSAGES_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/messages$/;
const SESSION_STOP_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/stop$/;
const SESSION_ARCHIVE_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/archive$/;
const APPROVAL_DECIDE_PATH_RE = /^\/peer\/v1\/approvals\/([a-f0-9]{64})$/;
const ENTRIES_QUERY_KEYS = new Set(["after", "before", "limit", "tail"]);
const EVENTS_QUERY_KEYS = new Set(["cursor", "limit", "waitMs"]);
const APPROVALS_QUERY_KEYS = new Set(["sessionId"]);

export const PEER_WIRE_OPERATIONS: Readonly<Record<PeerWireOperation, WireOperationSpec>> =
    Object.freeze({
        descriptor: Object.freeze({
            method: "GET",
            path: "/peer/v1/descriptor",
            allowQuery: false,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_DESCRIPTOR_BYTES,
        }),
        pair: Object.freeze({
            method: "POST",
            path: "/peer/v1/pair",
            allowQuery: false,
            maxRequestBytes: MAX_PAIR_REQUEST_BYTES,
            maxResponseBytes: MAX_PAIR_RESPONSE_BYTES,
        }),
        probe: Object.freeze({
            method: "POST",
            path: "/peer/v1/probe",
            allowQuery: false,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_PROBE_RESPONSE_BYTES,
        }),
        unlink: Object.freeze({
            method: "POST",
            path: "/peer/v1/unlink",
            allowQuery: false,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_UNLINK_RESPONSE_BYTES,
        }),
        "sessions.list": Object.freeze({
            method: "GET",
            path: "/peer/v1/sessions",
            allowQuery: false,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_RESPONSE_BYTES,
        }),
        "sessions.entries": Object.freeze({
            method: "GET",
            pathPattern: SESSION_ENTRIES_PATH_RE,
            allowQuery: true,
            allowedQueryKeys: ENTRIES_QUERY_KEYS,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_RESPONSE_BYTES,
        }),
        events: Object.freeze({
            method: "GET",
            path: "/peer/v1/events",
            allowQuery: true,
            allowedQueryKeys: EVENTS_QUERY_KEYS,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_RESPONSE_BYTES,
        }),
        folders: Object.freeze({
            method: "GET",
            path: "/peer/v1/folders",
            allowQuery: false,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_PEER_DISCOVERY_RESPONSE_BYTES,
        }),
        models: Object.freeze({
            method: "GET",
            path: "/peer/v1/models",
            allowQuery: false,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_PEER_DISCOVERY_RESPONSE_BYTES,
        }),
        spend: Object.freeze({
            method: "GET",
            path: "/peer/v1/spend",
            allowQuery: false,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_PEER_SPEND_RESPONSE_BYTES,
        }),
        "sessions.start": Object.freeze({
            method: "POST",
            path: "/peer/v1/sessions",
            allowQuery: false,
            maxRequestBytes: MAX_PEER_START_BODY_BYTES,
            maxResponseBytes: MAX_PEER_MUTATION_RESPONSE_BYTES,
        }),
        "sessions.message": Object.freeze({
            method: "POST",
            pathPattern: SESSION_MESSAGES_PATH_RE,
            allowQuery: false,
            maxRequestBytes: MAX_PEER_MESSAGE_BODY_BYTES,
            maxResponseBytes: MAX_PEER_MUTATION_RESPONSE_BYTES,
        }),
        "sessions.stop": Object.freeze({
            method: "POST",
            pathPattern: SESSION_STOP_PATH_RE,
            allowQuery: false,
            maxRequestBytes: MAX_PEER_CONTROL_BODY_BYTES,
            maxResponseBytes: MAX_PEER_MUTATION_RESPONSE_BYTES,
        }),
        "sessions.archive": Object.freeze({
            method: "POST",
            pathPattern: SESSION_ARCHIVE_PATH_RE,
            allowQuery: false,
            maxRequestBytes: MAX_PEER_CONTROL_BODY_BYTES,
            maxResponseBytes: MAX_PEER_MUTATION_RESPONSE_BYTES,
        }),
        "sessions.transfer": Object.freeze({
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            allowQuery: false,
            maxRequestBytes: MAX_PEER_TRANSFER_BODY_BYTES,
            maxResponseBytes: MAX_PEER_TRANSFER_RESPONSE_BYTES,
        }),
        "approvals.list": Object.freeze({
            method: "GET",
            path: "/peer/v1/approvals",
            allowQuery: true,
            allowedQueryKeys: APPROVALS_QUERY_KEYS,
            maxRequestBytes: 0,
            maxResponseBytes: MAX_PEER_APPROVALS_RESPONSE_BYTES,
        }),
        "approvals.decide": Object.freeze({
            method: "POST",
            pathPattern: APPROVAL_DECIDE_PATH_RE,
            allowQuery: false,
            maxRequestBytes: MAX_PEER_APPROVAL_ANSWER_BYTES,
            maxResponseBytes: MAX_PEER_APPROVAL_DECIDE_RESPONSE_BYTES,
        }),
        "reports.deliver": Object.freeze({
            method: "POST",
            path: "/peer/v1/reports",
            allowQuery: false,
            maxRequestBytes: MAX_PEER_REPORT_BODY_BYTES,
            maxResponseBytes: MAX_PEER_REPORT_ACK_BYTES,
        }),
    });

const RESERVED_OUTBOUND_HEADERS = new Set([
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "proxy-connection",
    "keep-alive",
    "upgrade",
    "te",
    "accept-encoding",
]);

const HEADER_NAME_RE = /^[a-z0-9-]+$/;
const HEADER_VALUE_FORBIDDEN_RE = /[\r\n\0]/;

export interface ResolvedAddress {
    readonly address: string;
    readonly family: 4 | 6;
}

export type PeerDnsLookup = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface PeerTlsPin {
    readonly mode: "peer_key_pin";
    readonly fingerprint: PeerFingerprint;
}

export interface PeerTransportRequest {
    readonly operation: PeerWireOperation;
    readonly endpoint: NormalizedPeerEndpoint;
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly query?: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly rawBody: Uint8Array;
    readonly maxResponseBytes: number;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly tlsPin?: PeerTlsPin;
}

export interface PeerTransportResponse {
    readonly status: number;
    readonly headers: PeerHeaderMap;
    readonly rawBody: Uint8Array;
}

export interface PeerTransport {
    send(request: PeerTransportRequest): Promise<PeerTransportResponse>;
}

export interface NodePeerTransportOptions {
    /** Allow plain `http://` to real loopback addresses (`127.0.0.0/8` or `::1`). Default: true. */
    readonly allowLoopbackHttp?: boolean;
    /** Test-only opt-in allowing loopback addresses for `tailnet-pin` TLS pinning. Default: false. */
    readonly allowLoopbackPeerPin?: boolean;
    /** Injectable single-shot DNS resolver (used in tests for DNS timeout / rebinding checks). */
    readonly dnsLookup?: PeerDnsLookup;
    /** Injectable clock for pinned certificate validity checks. */
    readonly clock?: Clock;
    /** Optional CA certificate(s) strictly for self-signed loopback HTTPS unit tests. */
    readonly ca?: string | Buffer | readonly (string | Buffer)[];
    /** Maximum response header block size in bytes (default: 16 KiB). */
    readonly maxHeaderSize?: number;
}

function unbracketHostname(hostname: string): string {
    return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/**
 * True strictly for real numeric IPv4 loopback (`127.0.0.0/8`) or native IPv6 loopback (`::1`).
 * Explicitly rejects IPv4-mapped IPv6 (`::ffff:127.0.0.1`), unspecified (`0.0.0.0`, `::`), and
 * non-loopback addresses.
 */
export function isLoopbackIp(address: string): boolean {
    const ip = unbracketHostname(address.trim());

    if (isIP(ip) === 4) {
        return ip.startsWith("127.");
    }

    return isIP(ip) === 6 && !/[.%]/.test(ip) && new URL(`http://[${ip}]/`).hostname === "[::1]";
}

/** Validate a transport request against the fixed allow-listed operation table and header hygiene. */
export function validateTransportRequest(
    request: PeerTransportRequest,
    allowLoopbackHttp: boolean,
    allowLoopbackPeerPin = false,
): {
    readonly spec: WireOperationSpec;
    readonly endpoint: NormalizedPeerEndpoint;
    readonly requestTarget: string;
    readonly headers: Record<string, string>;
    readonly maxResponseBytes: number;
    readonly timeoutMs: number;
    readonly tlsPin: PeerTlsPin | undefined;
} {
    const spec = PEER_WIRE_OPERATIONS[request.operation];

    if (spec === undefined) {
        throw new PeerProtocolError("INVALID_ROUTE", 400, "Unsupported peer wire operation.");
    }

    const rawQuery = request.query ?? "";
    const route = normalizePeerRoute(request.method, request.path, rawQuery);

    if (route.method !== spec.method) {
        throw new PeerProtocolError(
            "INVALID_ROUTE",
            400,
            "Peer transport method does not match the fixed operation.",
        );
    }

    const pathMatched =
        spec.path !== undefined
            ? route.path === spec.path
            : spec.pathPattern !== undefined && spec.pathPattern.test(route.path);

    if (!pathMatched) {
        throw new PeerProtocolError(
            "INVALID_ROUTE",
            400,
            "Peer transport path does not match the fixed operation.",
        );
    }

    if (!spec.allowQuery) {
        if (rawQuery !== "" || route.query !== "") {
            throw new PeerProtocolError(
                "INVALID_ROUTE",
                400,
                "Peer transport operation does not allow a query string.",
            );
        }
    } else if (route.query !== "") {
        if (rawQuery !== route.query) {
            throw new PeerProtocolError(
                "INVALID_ROUTE",
                400,
                "Peer transport query string must be canonical.",
            );
        }

        const seen = new Set<string>();

        for (const part of route.query.split("&")) {
            const eq = part.indexOf("=");
            const key = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));

            if (
                spec.allowedQueryKeys === undefined ||
                !spec.allowedQueryKeys.has(key) ||
                seen.has(key)
            ) {
                throw new PeerProtocolError(
                    "INVALID_ROUTE",
                    400,
                    "Peer transport query contains an unexpected or duplicate parameter.",
                );
            }

            seen.add(key);
        }
    }

    const requestTarget = route.query === "" ? route.path : `${route.path}?${route.query}`;

    if (!(request.rawBody instanceof Uint8Array)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer request body must be raw bytes.");
    }

    if (request.rawBody.byteLength > spec.maxRequestBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Peer request body exceeds the ${spec.maxRequestBytes}-byte limit.`,
        );
    }

    const maxResponseBytes = assertSafeNonNegativeInt(
        request.maxResponseBytes,
        "maxResponseBytes",
        Math.min(spec.maxResponseBytes, MAX_RESPONSE_BYTES),
    );
    const timeoutMs = assertSafeNonNegativeInt(request.timeoutMs, "timeoutMs", PEER_MAX_TIMEOUT_MS);

    if (timeoutMs < 1) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer timeoutMs must be >= 1.");
    }

    let tlsPin: PeerTlsPin | undefined;
    let endpoint: NormalizedPeerEndpoint;

    if (request.tlsPin !== undefined) {
        if (request.tlsPin.mode !== "peer_key_pin") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Unsupported peer TLS pin mode.");
        }

        const fingerprint = parseFingerprint(
            request.tlsPin.fingerprint,
            "Peer TLS pin fingerprint",
        );

        endpoint = normalizePeerEndpoint(request.endpoint.url, {
            allowLoopbackHttp: false,
            allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: false,
            transportMode: "tailnet-pin",
        });
        tlsPin = { mode: "peer_key_pin", fingerprint };
    } else {
        endpoint = normalizePeerEndpoint(request.endpoint.url, {
            allowLoopbackHttp,
            allowTlsTerminatingTunnel: request.endpoint.tlsTerminatingTunnel !== undefined,
        });
    }

    assertNoForbiddenPeerHeaders(request.headers);

    const headers: Record<string, string> = {};

    for (const [rawKey, rawValue] of Object.entries(request.headers)) {
        const key = rawKey.toLowerCase();

        if (!HEADER_NAME_RE.test(key) || RESERVED_OUTBOUND_HEADERS.has(key)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `Disallowed outbound peer header: ${key}.`,
            );
        }

        if (typeof rawValue !== "string" || HEADER_VALUE_FORBIDDEN_RE.test(rawValue)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, `Invalid outbound header: ${key}.`);
        }

        headers[key] = rawValue;
    }

    return { spec, endpoint, requestTarget, headers, maxResponseBytes, timeoutMs, tlsPin };
}

/**
 * Enforce transport-level response invariants on ANY transport result (including injected test
 * doubles): valid status, no 3xx redirects, no credential headers, no unexpected encoding, and
 * strict raw byte cap.
 */
export function validateTransportResponseBounds(
    response: PeerTransportResponse,
    maxResponseBytes: number,
): PeerTransportResponse {
    if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer returned an invalid HTTP status.",
        );
    }

    if (response.status >= 300 && response.status < 400) {
        throw new PeerProtocolError("REDIRECT_FORBIDDEN", 502, "Peer redirects are forbidden.");
    }

    assertNoForbiddenPeerHeaders(response.headers);

    for (const [key, value] of Object.entries(response.headers)) {
        if (key.toLowerCase() === "content-encoding" && value !== undefined) {
            const normalized =
                typeof value === "string"
                    ? value.trim().toLowerCase()
                    : value.join(",").trim().toLowerCase();

            if (normalized !== "" && normalized !== "identity") {
                throw new PeerProtocolError(
                    "UNVERIFIED_RESPONSE",
                    502,
                    "Compressed peer responses are not accepted.",
                );
            }
        }
    }

    if (!(response.rawBody instanceof Uint8Array)) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer response body must be raw bytes.",
        );
    }

    if (response.rawBody.byteLength > maxResponseBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Peer response exceeds the ${maxResponseBytes}-byte limit.`,
        );
    }

    return response;
}

/** Default single-shot DNS resolver that bypasses DNS completely for IP literals. */
export async function defaultPeerDnsLookup(hostname: string): Promise<readonly ResolvedAddress[]> {
    const bare = unbracketHostname(hostname);
    const literalFamily = isIP(bare);

    if (literalFamily === 4 || literalFamily === 6) {
        return [{ address: bare, family: literalFamily }];
    }

    const records = await dnsLookup(bare, { all: true, verbatim: true });

    return records.map((entry) => ({
        address: entry.address,
        family: entry.family === 6 ? 6 : 4,
    }));
}

/** Build a Node `lookup` callback pinned to an already-resolved address list (zero second DNS). */
function createPinnedLookup(resolved: readonly ResolvedAddress[]): LookupFunction {
    const list = resolved.map((entry) => ({ address: entry.address, family: entry.family }));
    const first = list[0]!;

    return ((_hostname: string, options: unknown, callback?: unknown) => {
        const cb = (typeof options === "function" ? options : callback) as
            | ((err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void)
            | undefined;

        if (cb === undefined) {
            return;
        }

        const all =
            typeof options === "object" &&
            options !== null &&
            (options as { all?: boolean }).all === true;

        queueMicrotask(() => {
            if (all) {
                cb(null, list);
            } else {
                cb(null, first.address, first.family);
            }
        });
    }) as LookupFunction;
}

function defaultPort(protocol: "https:" | "http:"): number {
    return protocol === "https:" ? 443 : 80;
}

/**
 * Create the production Node `http`/`https` bounded peer transport (no env proxy, no redirects,
 * single timeout-bounded DNS resolution, numeric loopback pinning for plain `http:`, full TLS
 * verification for `https:`, and Ed25519-pinned TLS 1.3 verification before sending HTTP bytes for
 * `tailnet-pin`).
 */
export function createNodePeerTransport(options: NodePeerTransportOptions = {}): PeerTransport {
    const allowLoopbackHttp = options.allowLoopbackHttp ?? true;
    const allowLoopbackPeerPin = options.allowLoopbackPeerPin === true;
    const resolveHost = options.dnsLookup ?? defaultPeerDnsLookup;
    const clock = options.clock ?? SYSTEM_CLOCK;
    const maxHeaderSize = options.maxHeaderSize ?? MAX_PEER_RESPONSE_HEADER_BYTES;
    const ca = options.ca;

    return {
        async send(request: PeerTransportRequest): Promise<PeerTransportResponse> {
            const validated = validateTransportRequest(
                request,
                allowLoopbackHttp,
                allowLoopbackPeerPin,
            );
            const { endpoint, maxResponseBytes, timeoutMs, tlsPin } = validated;

            if (request.signal?.aborted) {
                throw new PeerProtocolError(
                    "TRANSPORT_ABORTED",
                    503,
                    "Peer request was cancelled.",
                );
            }

            const bareHostname = unbracketHostname(endpoint.hostname);
            const port =
                endpoint.port === "" ? defaultPort(endpoint.protocol) : Number(endpoint.port);
            const deadlineController = new AbortController();
            let abortFailure: PeerProtocolError | undefined;

            const triggerFailure = (error: PeerProtocolError): void => {
                if (abortFailure === undefined) {
                    abortFailure = error;
                }

                if (!deadlineController.signal.aborted) {
                    deadlineController.abort(error);
                }
            };

            const onCallerAbort = (): void => {
                triggerFailure(
                    new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer request was cancelled."),
                );
            };

            request.signal?.addEventListener("abort", onCallerAbort, { once: true });

            const timer = setTimeout(() => {
                triggerFailure(
                    new PeerProtocolError(
                        "TRANSPORT_TIMEOUT",
                        504,
                        `Peer request timed out after ${timeoutMs}ms.`,
                    ),
                );
            }, timeoutMs);

            timer.unref?.();

            let verifiedPinnedSocket: TLSSocket | undefined;
            let detachPinnedHandoff: (() => void) | undefined;
            let pinnedHandoffError: PeerProtocolError | undefined;

            const destroyPinnedSocket = (sock: TLSSocket | undefined): void => {
                if (sock === undefined) {
                    return;
                }

                if (sock.listenerCount("error") === 0) {
                    sock.on("error", () => {});
                }

                if (!sock.destroyed) {
                    sock.destroy();
                }
            };

            try {
                // Step 1: Single DNS resolution under the shared deadline (IP literals bypass DNS).
                const resolved = await new Promise<readonly ResolvedAddress[]>(
                    (resolve, reject) => {
                        let done = false;

                        const finishResolve = (value: readonly ResolvedAddress[]): void => {
                            if (done) {
                                return;
                            }

                            done = true;
                            deadlineController.signal.removeEventListener("abort", onDeadline);
                            resolve(value);
                        };

                        const finishReject = (err: Error): void => {
                            if (done) {
                                return;
                            }

                            done = true;
                            deadlineController.signal.removeEventListener("abort", onDeadline);
                            reject(err);
                        };

                        const onDeadline = (): void => {
                            finishReject(
                                abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_TIMEOUT",
                                        504,
                                        "Peer DNS lookup timed out.",
                                    ),
                            );
                        };

                        deadlineController.signal.addEventListener("abort", onDeadline, {
                            once: true,
                        });

                        Promise.resolve()
                            .then(() => resolveHost(bareHostname))
                            .then((addresses) => finishResolve(addresses))
                            .catch((error: unknown) => {
                                if (error instanceof PeerProtocolError) {
                                    finishReject(error);

                                    return;
                                }

                                finishReject(
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Peer host could not be resolved.",
                                    ),
                                );
                            });
                    },
                );

                if (abortFailure !== undefined) {
                    throw abortFailure;
                }

                if (resolved.length === 0) {
                    throw new PeerProtocolError(
                        "TRANSPORT_ERROR",
                        502,
                        "Peer host resolved to no addresses.",
                    );
                }

                for (const entry of resolved) {
                    if (isIP(entry.address) === 0) {
                        throw new PeerProtocolError(
                            "TRANSPORT_ERROR",
                            502,
                            "Peer DNS lookup returned a non-IP address.",
                        );
                    }
                }

                // Step 2: For plain `http:`, verify EVERY resolved IP is real numeric loopback BEFORE
                // opening any socket or writing any request bytes (rule 37).
                if (endpoint.protocol === "http:") {
                    if (!allowLoopbackHttp || !endpoint.isLoopback) {
                        throw new PeerProtocolError(
                            "HTTP_FORBIDDEN",
                            400,
                            "Plain http:// peer endpoints are forbidden outside loopback.",
                        );
                    }

                    for (const entry of resolved) {
                        if (!isLoopbackIp(entry.address)) {
                            throw new PeerProtocolError(
                                "HTTP_FORBIDDEN",
                                400,
                                "Plain http:// peer endpoints must resolve exclusively to loopback.",
                            );
                        }
                    }
                }

                // Step 2b: For `tailnet-pin`, verify EVERY resolved IP is a Tailscale overlay IP
                // (or loopback under test opt-in) BEFORE opening any TLS socket, and complete the
                // TLS 1.3 handshake + pinned Ed25519 certificate check BEFORE sending HTTP bytes.
                if (tlsPin !== undefined) {
                    for (const entry of resolved) {
                        const allowedPinIp =
                            isTailscaleOverlayIp(entry.address) ||
                            (allowLoopbackPeerPin && isLoopbackIp(entry.address));

                        if (!allowedPinIp) {
                            throw new PeerProtocolError(
                                "INVALID_ENDPOINT",
                                400,
                                "Direct tailnet-pin endpoint must resolve to a Tailscale overlay IP.",
                            );
                        }
                    }

                    const target = resolved[0]!;

                    verifiedPinnedSocket = await new Promise<TLSSocket>((resolve, reject) => {
                        let done = false;
                        const socket = tlsConnect({
                            host: target.address,
                            port,
                            lookup: createPinnedLookup([target]),
                            rejectUnauthorized: false,
                            minVersion: "TLSv1.3",
                        });

                        const cleanup = (): void => {
                            deadlineController.signal.removeEventListener("abort", onAbort);
                            socket.off("secureConnect", onSecureConnect);
                            socket.off("error", onError);
                            socket.off("close", onClose);
                        };

                        const rejectSocket = (error: PeerProtocolError): void => {
                            if (done) {
                                return;
                            }

                            done = true;
                            // Attach a swallow error listener before removing onError so any
                            // error emitted during socket.destroy() cannot crash the process.
                            socket.on("error", () => {});
                            cleanup();
                            socket.destroy();
                            reject(error);
                        };

                        const onAbort = (): void => {
                            rejectSocket(
                                abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_TIMEOUT",
                                        504,
                                        `Peer TLS handshake timed out after ${timeoutMs}ms.`,
                                    ),
                            );
                        };

                        const onError = (): void => {
                            rejectSocket(
                                abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Could not complete TLS handshake with peer.",
                                    ),
                            );
                        };

                        const onClose = (): void => {
                            rejectSocket(
                                abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Peer closed connection during TLS handshake.",
                                    ),
                            );
                        };

                        const onSecureConnect = (): void => {
                            if (done) {
                                return;
                            }

                            if (
                                !matchesConnectedAddress(
                                    socket.remoteAddress,
                                    target.address,
                                    target.family,
                                )
                            ) {
                                rejectSocket(
                                    new PeerProtocolError(
                                        "FINGERPRINT_MISMATCH",
                                        401,
                                        "Connected peer address did not match pinned endpoint.",
                                    ),
                                );

                                return;
                            }

                            if (socket.getProtocol() !== "TLSv1.3") {
                                rejectSocket(
                                    new PeerProtocolError(
                                        "FINGERPRINT_MISMATCH",
                                        401,
                                        "Peer TLS connection did not negotiate TLS 1.3.",
                                    ),
                                );

                                return;
                            }

                            const certCheck = verifyPeerPinnedX509Certificate(
                                socket.getPeerX509Certificate(),
                                tlsPin.fingerprint,
                                clock.now(),
                            );

                            if (!certCheck.ok) {
                                rejectSocket(
                                    new PeerProtocolError(
                                        "FINGERPRINT_MISMATCH",
                                        401,
                                        certCheck.reason,
                                    ),
                                );

                                return;
                            }

                            done = true;

                            // Keep guarding error/close listeners across the await microtask
                            // boundary until httpRequest attaches its own listeners so a peer
                            // RST right after handshake can never emit an unhandled 'error'.
                            const onHandoffError = (): void => {
                                pinnedHandoffError ??=
                                    abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Peer closed connection after TLS handshake.",
                                    );
                            };

                            const onHandoffClose = (): void => {
                                pinnedHandoffError ??=
                                    abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Peer closed connection after TLS handshake.",
                                    );
                            };

                            socket.on("error", onHandoffError);
                            socket.on("close", onHandoffClose);

                            detachPinnedHandoff = () => {
                                socket.off("error", onHandoffError);
                                socket.off("close", onHandoffClose);
                            };

                            cleanup();
                            resolve(socket);
                        };

                        deadlineController.signal.addEventListener("abort", onAbort, {
                            once: true,
                        });
                        socket.once("secureConnect", onSecureConnect);
                        socket.once("error", onError);
                        socket.once("close", onClose);

                        if (deadlineController.signal.aborted) {
                            onAbort();
                        }
                    });

                    if (
                        abortFailure !== undefined ||
                        deadlineController.signal.aborted ||
                        pinnedHandoffError !== undefined ||
                        verifiedPinnedSocket.destroyed
                    ) {
                        detachPinnedHandoff?.();
                        detachPinnedHandoff = undefined;
                        destroyPinnedSocket(verifiedPinnedSocket);

                        throw (
                            abortFailure ??
                            pinnedHandoffError ??
                            new PeerProtocolError(
                                "TRANSPORT_ABORTED",
                                503,
                                "Peer request was cancelled.",
                            )
                        );
                    }
                }

                const pinnedLookup = createPinnedLookup(resolved);
                const outboundHeaders: Record<string, string> = {
                    ...validated.headers,
                    host: endpoint.host,
                    accept: "application/json",
                    "accept-encoding": "identity",
                    connection: "close",
                    "content-length": String(request.rawBody.byteLength),
                };

                // Step 3: Execute direct HTTP/HTTPS request (`agent: false` ignores all env proxies;
                // pinned TLS 1.3 omits `agent` so `httpRequest` uses `verifiedPinnedSocket` directly).
                return await new Promise<PeerTransportResponse>((resolve, reject) => {
                    let settled = false;
                    let activeResponse: IncomingMessage | undefined;
                    let req: ReturnType<typeof httpRequest> | undefined;

                    const fail = (error: PeerProtocolError): void => {
                        if (settled) {
                            return;
                        }

                        settled = true;
                        deadlineController.signal.removeEventListener("abort", onAbort);
                        detachPinnedHandoff?.();
                        detachPinnedHandoff = undefined;
                        activeResponse?.destroy();
                        req?.destroy();
                        destroyPinnedSocket(verifiedPinnedSocket);
                        reject(error);
                    };

                    const succeed = (result: PeerTransportResponse): void => {
                        if (settled) {
                            return;
                        }

                        settled = true;
                        deadlineController.signal.removeEventListener("abort", onAbort);
                        detachPinnedHandoff?.();
                        detachPinnedHandoff = undefined;
                        destroyPinnedSocket(verifiedPinnedSocket);
                        resolve(result);
                    };

                    const onAbort = (): void => {
                        fail(
                            abortFailure ??
                                new PeerProtocolError(
                                    "TRANSPORT_TIMEOUT",
                                    504,
                                    `Peer request timed out after ${timeoutMs}ms.`,
                                ),
                        );
                    };

                    deadlineController.signal.addEventListener("abort", onAbort, { once: true });

                    const onResponse = (res: IncomingMessage): void => {
                        activeResponse = res;

                        const status = res.statusCode ?? 0;

                        if (status >= 300 && status < 400) {
                            fail(
                                new PeerProtocolError(
                                    "REDIRECT_FORBIDDEN",
                                    502,
                                    "Peer redirects are forbidden.",
                                ),
                            );

                            return;
                        }

                        try {
                            assertNoForbiddenPeerHeaders(res.headers);
                        } catch {
                            fail(
                                new PeerProtocolError(
                                    "CREDENTIALS_FORBIDDEN",
                                    502,
                                    "Peer response contained forbidden credential headers.",
                                ),
                            );

                            return;
                        }

                        const rawEncoding = res.headers["content-encoding"];

                        if (rawEncoding !== undefined) {
                            const normalizedEncoding = Array.isArray(rawEncoding)
                                ? rawEncoding.join(",").trim().toLowerCase()
                                : rawEncoding.trim().toLowerCase();

                            if (normalizedEncoding !== "" && normalizedEncoding !== "identity") {
                                fail(
                                    new PeerProtocolError(
                                        "UNVERIFIED_RESPONSE",
                                        502,
                                        "Compressed peer responses are not accepted.",
                                    ),
                                );

                                return;
                            }
                        }

                        const rawContentLength = res.headers["content-length"];

                        if (rawContentLength !== undefined) {
                            if (
                                Array.isArray(rawContentLength) ||
                                !/^\d+$/.test(rawContentLength.trim())
                            ) {
                                fail(
                                    new PeerProtocolError(
                                        "UNVERIFIED_RESPONSE",
                                        502,
                                        "Peer returned an invalid Content-Length header.",
                                    ),
                                );

                                return;
                            }

                            const declared = Number(rawContentLength.trim());

                            if (!Number.isSafeInteger(declared) || declared > maxResponseBytes) {
                                fail(
                                    new PeerProtocolError(
                                        "SIZE_LIMIT",
                                        413,
                                        `Peer response exceeds the ${maxResponseBytes}-byte limit.`,
                                    ),
                                );

                                return;
                            }
                        }

                        const chunks: Buffer[] = [];
                        let total = 0;

                        res.on("data", (chunk: Buffer | Uint8Array) => {
                            if (settled) {
                                return;
                            }

                            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

                            total += buf.length;

                            if (total > maxResponseBytes) {
                                fail(
                                    new PeerProtocolError(
                                        "SIZE_LIMIT",
                                        413,
                                        `Peer response exceeds the ${maxResponseBytes}-byte limit.`,
                                    ),
                                );

                                return;
                            }

                            if (buf.length > 0) {
                                chunks.push(buf);
                            }
                        });

                        res.on("end", () => {
                            if (settled) {
                                return;
                            }

                            if (!res.complete) {
                                fail(
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Peer response ended prematurely.",
                                    ),
                                );

                                return;
                            }

                            const rawBody =
                                total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);

                            try {
                                succeed(
                                    validateTransportResponseBounds(
                                        {
                                            status,
                                            headers: res.headers,
                                            rawBody,
                                        },
                                        maxResponseBytes,
                                    ),
                                );
                            } catch (error) {
                                fail(
                                    error instanceof PeerProtocolError
                                        ? error
                                        : new PeerProtocolError(
                                              "UNVERIFIED_RESPONSE",
                                              502,
                                              "Peer response failed transport validation.",
                                          ),
                                );
                            }
                        });

                        res.on("aborted", () => {
                            fail(
                                abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Peer response stream was aborted.",
                                    ),
                            );
                        });

                        res.on("error", () => {
                            fail(
                                abortFailure ??
                                    new PeerProtocolError(
                                        "TRANSPORT_ERROR",
                                        502,
                                        "Peer response stream failed.",
                                    ),
                            );
                        });
                    };

                    const singleResolved = resolved.length === 1 ? resolved[0] : undefined;

                    try {
                        req =
                            verifiedPinnedSocket !== undefined
                                ? httpRequest(
                                      {
                                          host: bareHostname,
                                          port,
                                          method: validated.spec.method,
                                          path: validated.requestTarget,
                                          headers: outboundHeaders,
                                          maxHeaderSize,
                                          createConnection: () => verifiedPinnedSocket,
                                      },
                                      onResponse,
                                  )
                                : endpoint.protocol === "https:"
                                  ? httpsRequest(
                                        {
                                            protocol: "https:",
                                            hostname: bareHostname,
                                            port,
                                            method: validated.spec.method,
                                            path: validated.requestTarget,
                                            headers: outboundHeaders,
                                            agent: false,
                                            lookup: pinnedLookup,
                                            maxHeaderSize,
                                            rejectUnauthorized: true,
                                            ...(isIP(bareHostname) === 0
                                                ? { servername: bareHostname }
                                                : {}),
                                            ...(ca === undefined
                                                ? {}
                                                : {
                                                      ca: Array.isArray(ca)
                                                          ? [...ca]
                                                          : (ca as string | Buffer),
                                                  }),
                                        },
                                        onResponse,
                                    )
                                  : httpRequest(
                                        {
                                            protocol: "http:",
                                            hostname:
                                                singleResolved !== undefined
                                                    ? singleResolved.address
                                                    : bareHostname,
                                            ...(singleResolved !== undefined
                                                ? { family: singleResolved.family }
                                                : {
                                                      lookup: pinnedLookup,
                                                      autoSelectFamily: true,
                                                  }),
                                            port,
                                            method: validated.spec.method,
                                            path: validated.requestTarget,
                                            headers: outboundHeaders,
                                            agent: false,
                                            maxHeaderSize,
                                        },
                                        onResponse,
                                    );
                    } catch {
                        fail(
                            new PeerProtocolError(
                                "TRANSPORT_ERROR",
                                502,
                                "Could not send request to peer.",
                            ),
                        );

                        return;
                    }

                    if (endpoint.protocol === "http:") {
                        req.on("socket", (socket) => {
                            const verifyConnectedLoopback = (): void => {
                                if (
                                    socket.remoteAddress !== undefined &&
                                    !isLoopbackIp(socket.remoteAddress)
                                ) {
                                    fail(
                                        new PeerProtocolError(
                                            "HTTP_FORBIDDEN",
                                            400,
                                            "Plain http:// connection did not connect to loopback.",
                                        ),
                                    );
                                }
                            };

                            if (socket.remoteAddress !== undefined) {
                                verifyConnectedLoopback();
                            } else {
                                socket.once("connect", verifyConnectedLoopback);
                            }
                        });
                    }

                    req.on("error", (error: NodeJS.ErrnoException) => {
                        if (abortFailure !== undefined) {
                            fail(abortFailure);

                            return;
                        }

                        if (error.code === "HPE_HEADER_OVERFLOW") {
                            fail(
                                new PeerProtocolError(
                                    "SIZE_LIMIT",
                                    413,
                                    "Peer response headers exceeded the size limit.",
                                ),
                            );

                            return;
                        }

                        fail(
                            new PeerProtocolError(
                                "TRANSPORT_ERROR",
                                502,
                                "Could not reach peer over the network.",
                            ),
                        );
                    });

                    detachPinnedHandoff?.();
                    detachPinnedHandoff = undefined;

                    if (
                        verifiedPinnedSocket !== undefined &&
                        (pinnedHandoffError !== undefined || verifiedPinnedSocket.destroyed)
                    ) {
                        fail(
                            pinnedHandoffError ??
                                new PeerProtocolError(
                                    "TRANSPORT_ERROR",
                                    502,
                                    "Peer closed connection after TLS handshake.",
                                ),
                        );

                        return;
                    }

                    if (request.rawBody.byteLength > 0) {
                        req.end(request.rawBody);
                    } else {
                        req.end();
                    }
                });
            } finally {
                clearTimeout(timer);
                request.signal?.removeEventListener("abort", onCallerAbort);
                detachPinnedHandoff?.();
                destroyPinnedSocket(verifiedPinnedSocket);
            }
        },
    };
}
