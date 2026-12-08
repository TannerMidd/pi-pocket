/**
 * Owner-only, single-origin human P1 peer relay HTTP routes on home server A under
 * `/api/peers/outgoing/*` (M3 slice 3c, §E, §G, rules 39–45, 47, 49–52).
 *
 * Security invariants:
 * - Mounted exclusively inside `/api/peers/*` behind `user.role === "owner"` for EVERY verb
 *   (including GET lists and long polls) and `X-Pocket: 1` CSRF enforcement on every POST.
 * - Fixed allow-listed route table only (never a generic HTTP proxy or arbitrary path bridge).
 * - Strict query parameter and JSON body validation on every route; rejects unknown query params,
 *   invalid IDs, path traversal, and unexpected fields fail-closed.
 * - All replies are `application/json`, `cache-control: no-store`, `x-content-type-options: nosniff`;
 *   never serves peer HTML, scripts, files, or forwarded peer headers/credentials.
 * - Forwards `disconnectSignal` into every outbound peer call so browser disconnects cancel
 *   remote waits immediately.
 */
import { timingSafeEqual } from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import { isThinkingLevel } from "../models.ts";
import {
    archiveTransferredSourceSession,
    assertAllowedKeys,
    hashPeerTransferIntentFromDigest,
    hashPeerTransferPayload,
    isLowerHex64,
    isPlainRecord,
    MAX_PEER_CURSOR_LENGTH,
    MAX_PEER_ENTRIES_PAGE,
    MAX_PEER_EVENT_POLL_WAIT_MS,
    MAX_PEER_EVENTS_PAGE,
    parsePeerOperationKey,
    PeerProtocolError,
    preparePeerTransferSource,
    validatePeerDisplayName,
    validatePeerModelId,
    validatePositiveSessionId,
} from "../peers/index.ts";
import { type ApiRequest, disconnectSignal, json, readJson } from "./io.ts";

const HEX_32_RE = /^[a-f0-9]{32}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,14}$/;
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9][0-9]{0,14})$/;

const EMPTY_QUERY_KEYS = new Set<string>();
const REFRESH_QUERY_KEYS = new Set(["refresh"]);
const ENTRIES_QUERY_KEYS = new Set(["after", "limit"]);
const EVENTS_QUERY_KEYS = new Set(["cursor", "limit", "waitMs"]);
const APPROVALS_QUERY_KEYS = new Set(["sessionId"]);
const TRANSFER_PREVIEW_BODY_KEYS = new Set([
    "sessionId",
    "folder",
    "model",
    "includeGit",
    "thinking",
]);
const TRANSFER_CONFIRM_BODY_KEYS = new Set([
    "sessionId",
    "folder",
    "model",
    "includeGit",
    "thinking",
    "confirmationHash",
    "operationKey",
    "archiveSource",
]);
const TRANSFER_RECONCILE_BODY_KEYS = new Set([
    "sessionId",
    "operationKey",
    "folder",
    "model",
    "thinking",
    "payloadDigest",
    "intentHash",
]);

function parseTransferDestinationBody(
    body: unknown,
    allowedKeys: ReadonlySet<string>,
    label: string,
): {
    readonly raw: Record<string, unknown>;
    readonly sessionId: number;
    readonly destination: {
        readonly folder: string;
        readonly model: string;
        readonly includeGit: boolean;
        readonly thinking?: ModelThinkingLevel;
    };
} {
    if (!isPlainRecord(body)) {
        throw new HttpError(400, `${label} must be an object.`);
    }

    assertAllowedKeys(body, allowedKeys, label);

    const sessionId = validatePositiveSessionId(body.sessionId);
    const folder = validatePeerDisplayName(body.folder, "Folder label");
    const model = validatePeerModelId(body.model);

    if (typeof body.includeGit !== "boolean") {
        throw new HttpError(400, "includeGit must be a boolean.");
    }

    let thinking: ModelThinkingLevel | undefined;

    if (body.thinking !== undefined) {
        if (!isThinkingLevel(body.thinking)) {
            throw new HttpError(400, "Invalid thinking level.");
        }

        thinking = body.thinking;
    }

    return {
        raw: body,
        sessionId,
        destination: {
            folder,
            model,
            includeGit: body.includeGit,
            ...(thinking === undefined ? {} : { thinking }),
        },
    };
}

function requireHex32(value: string | undefined, label: string): string {
    if (value === undefined || !HEX_32_RE.test(value)) {
        throw new HttpError(400, `Invalid ${label}.`);
    }

    return value;
}

function requireHex64(value: string | undefined, label: string): string {
    if (value === undefined || !HEX_64_RE.test(value)) {
        throw new HttpError(400, `Invalid ${label}.`);
    }

    return value;
}

function requirePositiveSessionIdParam(value: string | undefined): number {
    if (value === undefined || !POSITIVE_INT_RE.test(value)) {
        throw new HttpError(400, "Invalid peer session id.");
    }

    const parsed = Number(value);

    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new HttpError(400, "Invalid peer session id.");
    }

    return parsed;
}

function assertAllowedQueryParams(url: URL, allowed: ReadonlySet<string>): void {
    const seen = new Set<string>();

    for (const [key] of url.searchParams) {
        if (!allowed.has(key) || seen.has(key)) {
            throw new HttpError(400, "Unexpected or duplicate query parameter.");
        }

        seen.add(key);
    }
}

function parseOptionalNonNegInt(
    raw: string | null,
    label: string,
    max = Number.MAX_SAFE_INTEGER,
): number | undefined {
    if (raw === null || raw === "") {
        return undefined;
    }

    if (!NON_NEGATIVE_INT_RE.test(raw)) {
        throw new HttpError(400, `Invalid ${label} query parameter.`);
    }

    const parsed = Number(raw);

    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) {
        throw new HttpError(400, `${label} must be an integer between 0 and ${max}.`);
    }

    return parsed;
}

function parseOptionalBoundedLimit(raw: string | null, max: number): number | undefined {
    const parsed = parseOptionalNonNegInt(raw, "limit", max);

    if (parsed !== undefined && parsed < 1) {
        throw new HttpError(400, `limit must be an integer between 1 and ${max}.`);
    }

    return parsed;
}

function parseOptionalRefresh(url: URL): boolean {
    assertAllowedQueryParams(url, REFRESH_QUERY_KEYS);

    const raw = url.searchParams.get("refresh");

    if (raw === null || raw === "0" || raw === "false") {
        return false;
    }

    if (raw === "1" || raw === "true") {
        return true;
    }

    throw new HttpError(400, "refresh must be '1', '0', 'true', or 'false'.");
}

function isClientGone(route: ApiRequest, signal: AbortSignal): boolean {
    return signal.aborted && (route.response.destroyed || route.response.writableEnded);
}

interface TransferRequestScope {
    readonly disconnectSignal: AbortSignal;
    readonly signal: AbortSignal;
    readonly isOwnerRevoked: () => boolean;
    readonly assertLiveOwner: () => void;
    readonly dispose: () => void;
}

function ownerRevokedHttpError(): HttpError {
    return new HttpError(401, "Sign in again.");
}

function isLiveAdmittedOwner(app: PocketApp, admitted: User): boolean {
    if (
        admitted.role !== "owner" ||
        admitted.sessions !== undefined ||
        typeof admitted.tokenHash !== "string" ||
        admitted.tokenHash === ""
    ) {
        return false;
    }

    const live = app.config.userById(admitted.id);

    return (
        live !== undefined &&
        live.role === "owner" &&
        live.sessions === undefined &&
        live.tokenHash === admitted.tokenHash
    );
}

function createTransferRequestScope(route: ApiRequest, admittedOwner: User): TransferRequestScope {
    const disconnect = disconnectSignal(route.request, route.response);
    const controller = new AbortController();
    let ownerRevoked = false;
    let disposed = false;

    const abortForDisconnect = (): void => {
        if (!controller.signal.aborted) {
            controller.abort(disconnect.signal.reason);
        }
    };

    const abortForOwnerChange = (): void => {
        ownerRevoked = true;

        if (!controller.signal.aborted) {
            controller.abort(ownerRevokedHttpError());
        }
    };

    if (disconnect.signal.aborted) {
        abortForDisconnect();
    } else {
        disconnect.signal.addEventListener("abort", abortForDisconnect, { once: true });
    }

    const unsubOwner = route.app.config.onOwnerChange(abortForOwnerChange);

    if (!isLiveAdmittedOwner(route.app, admittedOwner)) {
        abortForOwnerChange();
    }

    return {
        disconnectSignal: disconnect.signal,
        signal: controller.signal,
        isOwnerRevoked: () => ownerRevoked || !isLiveAdmittedOwner(route.app, admittedOwner),
        assertLiveOwner: () => {
            if (ownerRevoked || !isLiveAdmittedOwner(route.app, admittedOwner)) {
                throw ownerRevokedHttpError();
            }
        },
        dispose: () => {
            if (disposed) {
                return;
            }

            disposed = true;
            unsubOwner();
            disconnect.signal.removeEventListener("abort", abortForDisconnect);
            disconnect.dispose();
        },
    };
}

/**
 * Handle `/api/peers/outgoing/*` human relay routes for the owner.
 * Returns `true` when matched and handled, or `false` to let management routes check remaining paths.
 */
export async function peerRelayRoutes(
    route: ApiRequest,
    method: string,
    outgoingParts: readonly string[],
): Promise<boolean> {
    const liveOwner = route.app.config.userById(route.user.id);

    if (
        route.user.role !== "owner" ||
        route.user.sessions !== undefined ||
        typeof route.user.tokenHash !== "string" ||
        route.user.tokenHash === "" ||
        liveOwner === undefined ||
        liveOwner.role !== "owner" ||
        liveOwner.sessions !== undefined ||
        liveOwner.tokenHash !== route.user.tokenHash
    ) {
        throw new HttpError(403, "Only the owner can do that");
    }

    // Snapshot admitted owner credentials synchronously before any await so in-place tokenHash
    // rotation on the live config User record cannot mask an authority change.
    const admittedOwner: User = Object.freeze({
        ...route.user,
        tokenHash: route.user.tokenHash,
    });

    const { app, request, response, url } = route;
    const [first, second, third, fourth] = outgoingParts;

    // GET /api/peers/outgoing/status — non-blocking status + safe Open-on-machine metadata for all links
    if (first === "status" && outgoingParts.length === 1 && method === "GET") {
        assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

        const peers = app.peerClient().listLinkStatuses();

        json(response, 200, { peers });

        return true;
    }

    // GET /api/peers/outgoing/sessions — isolated parallel session list across all outgoing peers
    if (first === "sessions" && outgoingParts.length === 1 && method === "GET") {
        assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().listAllSessions({ signal: disconnect.signal });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            const inbox = app.peerReportsInbox();
            const service = app.peerService();
            const peers = result.peers.map((group) => {
                const link = service?.getOutgoingLink(group.linkId);
                const view =
                    inbox !== undefined && link !== undefined
                        ? inbox.getLinkView(group.linkId, { peerId: link.peerId })
                        : undefined;

                return {
                    ...group,
                    reportReceive: view?.enabled === true ? view : null,
                };
            });

            json(response, 200, { ...result, peers });

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // Per-link relay routes require a 32-hex linkId in `first`.
    if (first === undefined || !HEX_32_RE.test(first)) {
        return false;
    }

    const linkId = requireHex32(first, "link id");

    // GET /api/peers/outgoing/:linkId/status — non-blocking link status + safe Open-on-machine metadata
    if (second === "status" && outgoingParts.length === 2 && method === "GET") {
        assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

        const status = app.peerClient().linkStatus(linkId);

        json(response, 200, { status });

        return true;
    }

    // GET /api/peers/outgoing/:linkId/sessions — list sessions on one peer
    if (second === "sessions" && outgoingParts.length === 2 && method === "GET") {
        assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().listSessions(linkId, {
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, 200, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // POST /api/peers/outgoing/:linkId/sessions — start a remote session with caller operationKey
    if (second === "sessions" && outgoingParts.length === 2 && method === "POST") {
        assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

        const body = await readJson<Record<string, unknown>>(request);
        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().startSession(linkId, body, {
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, result.status === "replayed" ? 200 : 201, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // GET /api/peers/outgoing/:linkId/events?cursor=&limit=&waitMs= — bounded event long-poll
    if (second === "events" && outgoingParts.length === 2 && method === "GET") {
        assertAllowedQueryParams(url, EVENTS_QUERY_KEYS);

        const rawCursor = url.searchParams.get("cursor");

        if (rawCursor !== null && rawCursor.length > MAX_PEER_CURSOR_LENGTH) {
            throw new HttpError(400, "Event cursor is too long.");
        }

        const limit = parseOptionalBoundedLimit(
            url.searchParams.get("limit"),
            MAX_PEER_EVENTS_PAGE,
        );
        const waitMs = parseOptionalNonNegInt(
            url.searchParams.get("waitMs"),
            "waitMs",
            MAX_PEER_EVENT_POLL_WAIT_MS,
        );
        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().pollEvents(linkId, {
                ...(rawCursor === null || rawCursor === "" ? {} : { cursor: rawCursor }),
                ...(limit === undefined ? {} : { limit }),
                ...(waitMs === undefined ? {} : { waitMs }),
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, 200, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // GET /api/peers/outgoing/:linkId/folders?refresh=1 — discovered folder labels (never local paths)
    if (second === "folders" && outgoingParts.length === 2 && method === "GET") {
        const refresh = parseOptionalRefresh(url);
        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().listFolders(linkId, {
                refresh,
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, 200, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // GET /api/peers/outgoing/:linkId/models?refresh=1 — discovered models allowed on this link
    if (second === "models" && outgoingParts.length === 2 && method === "GET") {
        const refresh = parseOptionalRefresh(url);
        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().listModels(linkId, {
                refresh,
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, 200, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // GET /api/peers/outgoing/:linkId/spend?refresh=1 — actual B-observed per-link spend and limit usage
    if (second === "spend" && outgoingParts.length === 2 && method === "GET") {
        const refresh = parseOptionalRefresh(url);
        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().getLinkSpend(linkId, {
                refresh,
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, 200, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // GET /api/peers/outgoing/:linkId/approvals?sessionId= — owner-only human Lancet Guard approvals
    if (second === "approvals" && outgoingParts.length === 2 && method === "GET") {
        if (app.config.userById(route.user.id)?.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        assertAllowedQueryParams(url, APPROVALS_QUERY_KEYS);

        const rawSessionId = url.searchParams.get("sessionId");
        const sessionId =
            rawSessionId === null || rawSessionId === ""
                ? undefined
                : requirePositiveSessionIdParam(rawSessionId);
        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().listApprovals(linkId, {
                ...(sessionId === undefined ? {} : { sessionId }),
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, 200, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // POST /api/peers/outgoing/:linkId/approvals/:challenge — owner-only explicit human approval answer
    if (second === "approvals" && outgoingParts.length === 3 && method === "POST") {
        if (
            app.config.userById(route.user.id)?.role !== "owner" ||
            request.headers["x-pocket"] !== "1"
        ) {
            throw new HttpError(403, "Only the owner can do that");
        }

        assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

        const challenge = requireHex64(third, "approval challenge");
        const body = await readJson<Record<string, unknown>>(request);
        const disconnect = disconnectSignal(request, response);

        try {
            const result = await app.peerClient().decideApproval(linkId, challenge, body, {
                signal: disconnect.signal,
            });

            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            json(response, 200, result);

            return true;
        } catch (error) {
            if (isClientGone(route, disconnect.signal)) {
                return true;
            }

            throw error;
        } finally {
            disconnect.dispose();
        }
    }

    // Per-session routes: /api/peers/outgoing/:linkId/sessions/:sessionId/{entries,messages,stop,archive}
    if (second === "sessions" && outgoingParts.length === 4) {
        const sessionId = requirePositiveSessionIdParam(third);

        // GET /api/peers/outgoing/:linkId/sessions/:sessionId/entries?after=&limit=
        if (fourth === "entries" && method === "GET") {
            assertAllowedQueryParams(url, ENTRIES_QUERY_KEYS);

            const after = parseOptionalNonNegInt(url.searchParams.get("after"), "after");
            const limit = parseOptionalBoundedLimit(
                url.searchParams.get("limit"),
                MAX_PEER_ENTRIES_PAGE,
            );
            const disconnect = disconnectSignal(request, response);

            try {
                const result = await app.peerClient().listSessionEntries(linkId, sessionId, {
                    ...(after === undefined ? {} : { after }),
                    ...(limit === undefined ? {} : { limit }),
                    signal: disconnect.signal,
                });

                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                json(response, 200, result);

                return true;
            } catch (error) {
                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                throw error;
            } finally {
                disconnect.dispose();
            }
        }

        // POST /api/peers/outgoing/:linkId/sessions/:sessionId/messages
        if (fourth === "messages" && method === "POST") {
            assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

            const body = await readJson<Record<string, unknown>>(request);
            const disconnect = disconnectSignal(request, response);

            try {
                const result = await app.peerClient().sendMessage(linkId, sessionId, body, {
                    signal: disconnect.signal,
                });

                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                json(response, 200, result);

                return true;
            } catch (error) {
                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                throw error;
            } finally {
                disconnect.dispose();
            }
        }

        // POST /api/peers/outgoing/:linkId/sessions/:sessionId/stop
        if (fourth === "stop" && method === "POST") {
            assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

            const body = await readJson<Record<string, unknown>>(request);
            const disconnect = disconnectSignal(request, response);

            try {
                const result = await app.peerClient().stopSession(linkId, sessionId, body, {
                    signal: disconnect.signal,
                });

                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                json(response, 200, result);

                return true;
            } catch (error) {
                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                throw error;
            } finally {
                disconnect.dispose();
            }
        }

        // POST /api/peers/outgoing/:linkId/sessions/:sessionId/archive
        if (fourth === "archive" && method === "POST") {
            assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

            const body = await readJson<Record<string, unknown>>(request);
            const disconnect = disconnectSignal(request, response);

            try {
                const result = await app.peerClient().archiveSession(linkId, sessionId, body, {
                    signal: disconnect.signal,
                });

                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                json(response, 200, result);

                return true;
            } catch (error) {
                if (isClientGone(route, disconnect.signal)) {
                    return true;
                }

                throw error;
            } finally {
                disconnect.dispose();
            }
        }
    }

    // Owner-only confirmed idle session transfer routes: /api/peers/outgoing/:linkId/transfer/{preview,confirm}
    if (second === "transfer" && outgoingParts.length === 3 && method === "POST") {
        if (request.headers["x-pocket"] !== "1") {
            throw new HttpError(403, "Only the owner can do that");
        }

        assertAllowedQueryParams(url, EMPTY_QUERY_KEYS);

        // POST /api/peers/outgoing/:linkId/transfer/preview — read-only source preview & confirmationHash
        if (third === "preview") {
            const transferScope = createTransferRequestScope(route, admittedOwner);

            try {
                transferScope.assertLiveOwner();

                const body = await readJson<Record<string, unknown>>(request);

                transferScope.assertLiveOwner();

                const { sessionId, destination } = parseTransferDestinationBody(
                    body,
                    TRANSFER_PREVIEW_BODY_KEYS,
                    "Transfer preview request",
                );
                const status = app.peerClient().linkStatus(linkId);

                if (!status.actions.canTransfer) {
                    throw new PeerProtocolError(
                        status.actions.capabilitiesKnown
                            ? "SCOPE_FORBIDDEN"
                            : "CAPABILITY_REQUIRED",
                        403,
                        "This peer link does not currently support confirmed session moves.",
                    );
                }

                const preview = await preparePeerTransferSource(app, {
                    user: admittedOwner,
                    sessionId,
                    targetLinkId: linkId,
                    destination,
                    signal: transferScope.signal,
                });

                transferScope.assertLiveOwner();

                if (preview.exportPayload.git !== null && !status.actions.canTransferGit) {
                    throw new PeerProtocolError(
                        "CAPABILITY_REQUIRED",
                        403,
                        "This peer link does not support Git worktree transfers.",
                    );
                }

                if (isClientGone(route, transferScope.disconnectSignal)) {
                    return true;
                }

                transferScope.assertLiveOwner();

                json(response, 200, {
                    source: preview.source,
                    target: preview.target,
                    destination: preview.destination,
                    anchor: preview.anchor,
                    confirmationHash: preview.confirmationHash,
                    payloadDigest: hashPeerTransferPayload(preview.exportPayload),
                    included: preview.included,
                    excluded: preview.excluded,
                });

                return true;
            } catch (error) {
                if (isClientGone(route, transferScope.disconnectSignal)) {
                    return true;
                }

                if (transferScope.isOwnerRevoked()) {
                    throw ownerRevokedHttpError();
                }

                throw error;
            } finally {
                transferScope.dispose();
            }
        }

        // POST /api/peers/outgoing/:linkId/transfer/confirm — fresh drift check, signed send, optional drift-safe archive
        if (third === "confirm") {
            const transferScope = createTransferRequestScope(route, admittedOwner);

            try {
                transferScope.assertLiveOwner();

                const body = await readJson<Record<string, unknown>>(request);

                transferScope.assertLiveOwner();

                const { raw, sessionId, destination } = parseTransferDestinationBody(
                    body,
                    TRANSFER_CONFIRM_BODY_KEYS,
                    "Transfer confirm request",
                );
                const confirmationHash = requireHex64(
                    typeof raw.confirmationHash === "string" ? raw.confirmationHash : undefined,
                    "confirmationHash",
                );
                const operationKey = parsePeerOperationKey(raw.operationKey).token;

                if (raw.archiveSource !== undefined && typeof raw.archiveSource !== "boolean") {
                    throw new HttpError(400, "archiveSource must be a boolean.");
                }

                const archiveSource = raw.archiveSource === true;
                const status = app.peerClient().linkStatus(linkId);

                if (!status.actions.canTransfer) {
                    throw new PeerProtocolError(
                        status.actions.capabilitiesKnown
                            ? "SCOPE_FORBIDDEN"
                            : "CAPABILITY_REQUIRED",
                        403,
                        "This peer link does not currently support confirmed session moves.",
                    );
                }

                const fresh = await preparePeerTransferSource(app, {
                    user: admittedOwner,
                    sessionId,
                    targetLinkId: linkId,
                    destination,
                    signal: transferScope.signal,
                });

                transferScope.assertLiveOwner();

                if (fresh.exportPayload.git !== null && !status.actions.canTransferGit) {
                    throw new PeerProtocolError(
                        "CAPABILITY_REQUIRED",
                        403,
                        "This peer link does not support Git worktree transfers.",
                    );
                }

                const hashesMatch = timingSafeEqual(
                    Buffer.from(fresh.confirmationHash, "hex"),
                    Buffer.from(confirmationHash, "hex"),
                );

                if (!hashesMatch) {
                    throw new PeerProtocolError(
                        "SOURCE_MODIFIED",
                        409,
                        "Source session or Git state changed since preview. Refresh the preview and confirm again.",
                    );
                }

                // Final live-owner check before signing/sending the transfer to peer B.
                transferScope.assertLiveOwner();

                const transferred = await app.peerClient().transferSession(
                    linkId,
                    {
                        operationKey,
                        folder: destination.folder,
                        model: destination.model,
                        ...(destination.thinking === undefined
                            ? {}
                            : { thinking: destination.thinking }),
                        payload: fresh.exportPayload,
                    },
                    { signal: transferScope.signal },
                );

                // Peer B has already committed: NEVER undo/rollback on B, but re-verify live owner
                // before archiving the local source session or returning transfer details.
                transferScope.assertLiveOwner();

                let sourceArchived = false;
                let sourceDriftDetected = false;
                let nextAction: string | undefined;

                if (archiveSource) {
                    const archived = await archiveTransferredSourceSession(app, {
                        user: admittedOwner,
                        sessionId,
                        expectedAnchor: fresh.anchor,
                        signal: transferScope.signal,
                    });

                    sourceArchived = archived.archived;
                    sourceDriftDetected = archived.drifted;

                    if (archived.drifted) {
                        nextAction =
                            archived.reason ??
                            "Source session changed while moving; source was preserved unarchived. Review both sessions before archiving manually.";
                    }
                }

                if (isClientGone(route, transferScope.disconnectSignal)) {
                    return true;
                }

                transferScope.assertLiveOwner();

                json(response, transferred.status === "replayed" ? 200 : 201, {
                    ok: true,
                    op: "transfer",
                    status: transferred.status,
                    remoteSessionId: transferred.sessionId,
                    importedEntries: transferred.importedEntries,
                    ...(transferred.worktreeBranch === undefined
                        ? {}
                        : { worktreeBranch: transferred.worktreeBranch }),
                    sourceArchived,
                    sourceDriftDetected,
                    ...(nextAction === undefined ? {} : { nextAction }),
                    openOnMachine: transferred.openOnMachine,
                });

                return true;
            } catch (error) {
                if (isClientGone(route, transferScope.disconnectSignal)) {
                    return true;
                }

                if (transferScope.isOwnerRevoked()) {
                    throw ownerRevokedHttpError();
                }

                throw error;
            } finally {
                transferScope.dispose();
            }
        }

        // POST /api/peers/outgoing/:linkId/transfer/reconcile — strictly read-only signed receipt lookup
        // (never rebuilds/copies source payloads, never creates a destination session, never auto-archives A)
        if (third === "reconcile") {
            const transferScope = createTransferRequestScope(route, admittedOwner);

            try {
                transferScope.assertLiveOwner();

                const body = await readJson<Record<string, unknown>>(request);

                transferScope.assertLiveOwner();

                if (!isPlainRecord(body)) {
                    throw new HttpError(400, "Transfer reconcile request must be an object.");
                }

                assertAllowedKeys(body, TRANSFER_RECONCILE_BODY_KEYS, "Transfer reconcile request");

                // Validate sessionId binding without reading/mutating the local source session.
                validatePositiveSessionId(body.sessionId);

                const operationKey = parsePeerOperationKey(body.operationKey).token;
                const hasExplicitIntentHash = body.intentHash !== undefined;
                const hasDigestFields =
                    body.payloadDigest !== undefined ||
                    body.folder !== undefined ||
                    body.model !== undefined ||
                    body.thinking !== undefined;
                let intentHash: string;

                if (hasExplicitIntentHash && !isLowerHex64(body.intentHash)) {
                    throw new HttpError(400, "Invalid intentHash.");
                }

                if (hasDigestFields) {
                    const folder = validatePeerDisplayName(body.folder, "Folder label");
                    const model = validatePeerModelId(body.model);
                    let thinking: ModelThinkingLevel | undefined;

                    if (body.thinking !== undefined) {
                        if (!isThinkingLevel(body.thinking)) {
                            throw new HttpError(400, "Invalid thinking level.");
                        }

                        thinking = body.thinking;
                    }

                    const payloadDigest = requireHex64(
                        typeof body.payloadDigest === "string" ? body.payloadDigest : undefined,
                        "payloadDigest",
                    );
                    const computed = hashPeerTransferIntentFromDigest({
                        operationKey,
                        folder,
                        model,
                        ...(thinking === undefined ? {} : { thinking }),
                        payloadDigest,
                        role: "person",
                    });

                    if (hasExplicitIntentHash) {
                        const matches = timingSafeEqual(
                            Buffer.from(computed, "hex"),
                            Buffer.from(body.intentHash as string, "hex"),
                        );

                        if (!matches) {
                            throw new HttpError(
                                400,
                                "intentHash does not match destination and payloadDigest.",
                            );
                        }
                    }

                    intentHash = computed;
                } else if (hasExplicitIntentHash) {
                    intentHash = body.intentHash as string;
                } else {
                    throw new HttpError(
                        400,
                        "Transfer reconcile request requires intentHash or destination with payloadDigest.",
                    );
                }

                const status = app.peerClient().linkStatus(linkId);

                if (status.ceiling.sandboxOnly === true) {
                    throw new PeerProtocolError(
                        "WORKSPACE_FORBIDDEN",
                        403,
                        "Session transfer to a sandbox-only peer link is not supported.",
                    );
                }

                if (
                    status.ceiling.allowTransfer !== true ||
                    !status.ceiling.scopes.includes("start")
                ) {
                    throw new PeerProtocolError(
                        "SCOPE_FORBIDDEN",
                        403,
                        "This peer link does not currently support confirmed session moves.",
                    );
                }

                if (status.actions.capabilitiesKnown && !status.actions.canTransfer) {
                    throw new PeerProtocolError(
                        "CAPABILITY_REQUIRED",
                        403,
                        "This peer link does not currently support confirmed session moves.",
                    );
                }

                transferScope.assertLiveOwner();

                const reconciled = await app.peerClient().reconcileTransferReceipt(
                    linkId,
                    {
                        operationKey,
                        intentHash,
                    },
                    { signal: transferScope.signal },
                );

                transferScope.assertLiveOwner();

                if (isClientGone(route, transferScope.disconnectSignal)) {
                    return true;
                }

                if (!reconciled.found) {
                    json(response, 404, {
                        ok: false,
                        op: "transfer",
                        found: false,
                        status: "not_found",
                        code: "RECEIPT_NOT_FOUND",
                        error: `No completed move receipt was found on ${reconciled.peerName} for this operation key. No remote session was created.`,
                    });

                    return true;
                }

                json(response, 200, {
                    ok: true,
                    op: "transfer",
                    found: true,
                    reconciled: true,
                    status: "replayed",
                    remoteSessionId: reconciled.sessionId,
                    importedEntries: reconciled.importedEntries,
                    ...(reconciled.worktreeBranch === undefined
                        ? {}
                        : { worktreeBranch: reconciled.worktreeBranch }),
                    sourceArchived: false,
                    sourceDriftDetected: false,
                    nextAction: `Reconciled an existing move receipt on ${reconciled.peerName}. The local source session was preserved unarchived so no local changes are lost; review both sessions before archiving locally.`,
                    openOnMachine: reconciled.openOnMachine,
                });

                return true;
            } catch (error) {
                if (isClientGone(route, transferScope.disconnectSignal)) {
                    return true;
                }

                if (transferScope.isOwnerRevoked()) {
                    throw ownerRevokedHttpError();
                }

                throw error;
            } finally {
                transferScope.dispose();
            }
        }
    }

    return false;
}
