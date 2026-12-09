/**
 * Minimal owner-only management routes for server B (incoming) and home server A (outbound) under
 * `/api/peers/*` (M3 slices 2b.1 and 2b.2).
 *
 * Mounted inside `/api` (`http/api.ts`), inheriting signed-in user auth and `X-Pocket: 1` CSRF
 * enforcement on every non-GET call. Strictly gated to `user.role === "owner"`; responses are
 * `cache-control: no-store` and never leak pairing strings or peer management state to guests.
 */
import { HttpError } from "../errors.ts";
import {
    ceilingFromPreset,
    normalizePeerEndpoint,
    parseFingerprint,
    type PeerEndpointTransport,
    type PeerPreset,
    PeerProtocolError,
    PeerTransferSourceError,
    type PresetCeilingOverrides,
    snapshotDefaultPeerModels,
} from "../peers/index.ts";
import { type ApiRequest, json, readJson } from "./io.ts";
import { admitLiveOwner, withOwnerRequestScope } from "./peer-owner-scope.ts";
import { peerRelayRoutes } from "./peer-relay-routes.ts";

const HEX_32_RE = /^[a-f0-9]{32}$/;
const PRESETS = new Set<string>(["watch", "orchestrate", "drive"]);
const OUTGOING_PAIR_KEYS = new Set(["pairingString", "allowTlsTerminatingTunnel", "agentsEnabled"]);
const OUTGOING_ENDPOINT_KEYS = new Set(["endpoint", "allowTlsTerminatingTunnel", "transportMode"]);
const OUTGOING_AGENTS_KEYS = new Set(["agentsEnabled"]);
const OUTGOING_REPORTS_KEYS = new Set(["enabled"]);
const INCOMING_REVOKE_KEYS = new Set(["stopPeerOriginRuns"]);
const INCOMING_NARROW_KEYS = new Set(["ceiling"]);
const INCOMING_LIMITS_WRAPPER_KEYS = new Set(["limits"]);
const INCOMING_REPORTS_KEYS = new Set(["enabled", "endpoint", "allowTlsTerminatingTunnel"]);
const PENDING_CONFIRM_KEYS = new Set(["fingerprint", "folderBindings"]);
const FOLDERS_SET_KEYS = new Set(["folders"]);

function requireFolderBindingsRecord(
    raw: unknown,
    context: string,
): Readonly<Record<string, string>> {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new HttpError(400, `${context} must be an object mapping labels to local paths.`);
    }

    const out: Record<string, string> = {};

    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value !== "string") {
            throw new HttpError(400, `${context} values must be local directory path strings.`);
        }

        out[key] = value;
    }

    return out;
}

function requireOnlyKeys(
    body: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    context: string,
): void {
    for (const key of Object.keys(body)) {
        if (!allowed.has(key)) {
            throw new HttpError(400, `${context} contains an unexpected field.`);
        }
    }
}

function requireHex32(value: string | undefined, label: string): string {
    if (value === undefined || !HEX_32_RE.test(value)) {
        throw new HttpError(400, `Invalid ${label}.`);
    }

    return value;
}

function sendProtocolError(route: ApiRequest, error: unknown): void {
    if (error instanceof PeerProtocolError || error instanceof PeerTransferSourceError) {
        if (
            route.response.headersSent ||
            route.response.destroyed ||
            route.response.writableEnded
        ) {
            return;
        }

        return json(route.response, error.status, { error: error.message, code: error.code });
    }

    throw error;
}

async function enrichIncomingLinks(
    route: ApiRequest,
    links: readonly import("../peers/index.ts").StoredIncomingLink[],
    healthy: boolean,
) {
    if (!healthy || links.length === 0) {
        return links.map((link) => ({ ...link, observedSpend: null }));
    }

    const admission = route.app.peerMutations.admission;

    return Promise.all(
        links.map(async (link) => {
            try {
                const acc = await admission.getLinkAccounting(link.linkId);

                return {
                    ...link,
                    observedSpend: {
                        observedSpendUsd: Math.round(acc.observedSpendUsd * 1_000_000) / 1_000_000,
                        maxSpendUsd: link.ceiling.maxSpendUsd,
                        runningSessions: acc.activeSessionIds.length,
                        maxRunningSessions: link.ceiling.maxRunningSessions,
                        startsInHour: acc.recentStartsInHour,
                        maxStartsPerHour: link.ceiling.maxStartsPerHour,
                        messagesInHour: acc.recentMessagesInHour,
                        maxMessagesPerHour: link.ceiling.maxMessagesPerHour,
                        observedAt: acc.monotoneNowMs,
                    },
                };
            } catch {
                return { ...link, observedSpend: null };
            }
        }),
    );
}

/** Handle `/api/peers/*` for the server owner. */
export async function peerManagementRoutes(
    route: ApiRequest,
    method: string,
    parts: readonly string[],
): Promise<void> {
    const admittedOwner = admitLiveOwner(route);

    const { app, request, response, url } = route;
    const [section, id, action, subAction] = parts;

    try {
        // GET /api/peers — state, identity, open offer summaries (no secrets), pending, incoming & outgoing links
        if (section === undefined && method === "GET") {
            const forceRefresh = url.searchParams.get("refresh") === "1";

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                ownerScope.assertLiveOwner();

                const state = app.peerState();
                const service = app.peerService();
                const healthy = service !== undefined && !service.storageFaulted;
                const incomingLinks =
                    service !== undefined
                        ? await enrichIncomingLinks(route, service.listIncomingLinks(), healthy)
                        : [];

                ownerScope.assertLiveOwner();

                const sandboxAvailability = await app.refreshPeerSandboxAvailability();

                ownerScope.assertLiveOwner();

                const pairingDefaults = await app.resolvePeerPairingDefaults({
                    forceRefresh,
                    signal: ownerScope.signal,
                });

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, {
                    ...state,
                    offers: healthy ? service.listOpenPairingOffers() : [],
                    pendingConfirmations: healthy ? service.listPendingConfirmations() : [],
                    incomingLinks,
                    outgoingLinks: service !== undefined ? service.listOutgoingLinkViews() : [],
                    outgoingStatuses: healthy ? app.peerClient().listLinkStatuses() : [],
                    reportReceive:
                        healthy && app.peerReportsInbox() !== undefined
                            ? app.peerReportsInbox()!.listViews(service.listOutgoingLinks())
                            : {},
                    reportSend:
                        healthy && app.peerReportSender() !== undefined
                            ? app.peerReportSender()!.listSendViews()
                            : {},
                    configuredFolders: healthy ? (app.config.peerFolderBindings ?? {}) : {},
                    defaultModels: snapshotDefaultPeerModels(app.config.subagentModels),
                    pairingDefaults,
                    worktreeSafety: app.peerWorktreeDestinationSafety(),
                    sandboxAvailability,
                });
            });

            return;
        }

        // POST /api/peers/enable
        if (section === "enable" && id === undefined && method === "POST") {
            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                ownerScope.assertLiveOwner();

                const identity = app.enablePeers();

                await app.recoverPendingPeerMutations({ waitForTask: true });

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { enabled: true, identity });
            });

            return;
        }

        // POST /api/peers/disable
        if (section === "disable" && id === undefined && method === "POST") {
            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                ownerScope.assertLiveOwner();

                app.disablePeers();
                await app.flushPeerLifecycle();

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { enabled: false });
            });

            return;
        }

        // GET /api/peers/audit?limit=
        if (section === "audit" && id === undefined && method === "GET") {
            const rawLimit = url.searchParams.get("limit");
            const limit = rawLimit === null ? undefined : Number(rawLimit);

            if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
                throw new HttpError(400, "Audit limit must be an integer between 1 and 500.");
            }

            return json(response, 200, { records: app.readPeerAudit(limit) });
        }

        // All remaining management routes require Peers to be enabled.
        const service = app.peerService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        // GET /api/peers/folders — owner-only B configured opt-in canonical folder bindings
        if (section === "folders" && id === undefined && method === "GET") {
            return json(response, 200, { folders: app.config.peerFolderBindings ?? {} });
        }

        // POST /api/peers/folders — owner-only opt-in B canonical folder bindings for future grants
        if (section === "folders" && id === undefined && method === "POST") {
            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, FOLDERS_SET_KEYS, "Peer folders request");

                const bindings = requireFolderBindingsRecord(body.folders, "folders");

                ownerScope.assertLiveOwner();

                const saved = app.setPeerFolderBindings(bindings);

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { folders: saved });
            });

            return;
        }

        // POST /api/peers/offers — owner-only one-time pairing string (cache-control: no-store)
        if (section === "offers" && id === undefined && method === "POST") {
            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = (await readJson(request)) as {
                    endpoint?: unknown;
                    transportMode?: unknown;
                    preset?: unknown;
                    ceiling?: unknown;
                    overrides?: unknown;
                    folderBindings?: unknown;
                    ttlMs?: unknown;
                    allowTlsTerminatingTunnel?: unknown;
                    allowLoopbackHttp?: unknown;
                };

                ownerScope.assertLiveOwner();

                if (
                    body.transportMode !== undefined &&
                    body.transportMode !== "https" &&
                    body.transportMode !== "tailnet-pin"
                ) {
                    throw new HttpError(400, "transportMode must be 'https' or 'tailnet-pin'.");
                }

                const transportMode: PeerEndpointTransport =
                    (body.transportMode as PeerEndpointTransport | undefined) ?? "https";

                const folderBindings =
                    body.folderBindings === undefined
                        ? undefined
                        : requireFolderBindingsRecord(body.folderBindings, "folderBindings");
                let ceiling: unknown = body.ceiling;

                if (body.preset !== undefined) {
                    if (typeof body.preset !== "string" || !PRESETS.has(body.preset)) {
                        throw new HttpError(
                            400,
                            "Preset must be 'watch', 'orchestrate', or 'drive'.",
                        );
                    }

                    if (body.ceiling !== undefined) {
                        throw new HttpError(400, "Specify either preset or ceiling, not both.");
                    }

                    if (
                        body.overrides !== undefined &&
                        (body.overrides === null ||
                            typeof body.overrides !== "object" ||
                            Array.isArray(body.overrides))
                    ) {
                        throw new HttpError(400, "Ceiling overrides must be an object.");
                    }

                    const baseOverrides = (body.overrides ?? {}) as PresetCeilingOverrides;
                    const overrides: PresetCeilingOverrides =
                        baseOverrides.folders === undefined && folderBindings !== undefined
                            ? { ...baseOverrides, folders: Object.keys(folderBindings) }
                            : baseOverrides;

                    ceiling = ceilingFromPreset(
                        body.preset as PeerPreset,
                        overrides,
                        snapshotDefaultPeerModels(app.config.subagentModels),
                    );
                }

                if (body.ttlMs !== undefined && typeof body.ttlMs !== "number") {
                    throw new HttpError(400, "ttlMs must be a number.");
                }

                if (
                    ceiling !== null &&
                    typeof ceiling === "object" &&
                    !Array.isArray(ceiling) &&
                    (ceiling as { sandboxOnly?: unknown }).sandboxOnly === true
                ) {
                    const availability = await app.refreshPeerSandboxAvailability();

                    ownerScope.assertLiveOwner();

                    if (!availability.available) {
                        throw new PeerProtocolError(
                            "SANDBOX_UNAVAILABLE",
                            503,
                            availability.reason ??
                                "Gondolin sandboxes are unavailable on this server.",
                        );
                    }
                }

                ownerScope.assertLiveOwner();

                let offerEndpoint: unknown = body.endpoint;

                if (transportMode === "tailnet-pin") {
                    const directEndpoint = await app.ensurePeerDirectEndpoint();

                    ownerScope.assertLiveOwner();

                    if (directEndpoint === null) {
                        throw new PeerProtocolError(
                            "INVALID_ENDPOINT",
                            503,
                            "Direct tailnet peer listener is unavailable on this machine.",
                        );
                    }

                    if (
                        body.endpoint !== undefined &&
                        body.endpoint !== null &&
                        body.endpoint !== ""
                    ) {
                        const normalizedRequested = normalizePeerEndpoint(body.endpoint, {
                            transportMode: "tailnet-pin",
                            allowLoopbackHttp: false,
                            allowLoopbackPeerPin: service.allowLoopbackPeerPin,
                            allowTlsTerminatingTunnel: false,
                        });

                        if (normalizedRequested.url !== directEndpoint.url) {
                            throw new PeerProtocolError(
                                "INVALID_ENDPOINT",
                                400,
                                "Direct tailnet-pin offer endpoint must match this server's active direct listener.",
                            );
                        }
                    }

                    offerEndpoint = directEndpoint.url;
                }

                const offer = service.createPairingOffer({
                    endpoint: offerEndpoint,
                    transportMode,
                    endpointOptions: {
                        ...(typeof body.allowTlsTerminatingTunnel === "boolean"
                            ? { allowTlsTerminatingTunnel: body.allowTlsTerminatingTunnel }
                            : {}),
                        ...(typeof body.allowLoopbackHttp === "boolean"
                            ? { allowLoopbackHttp: body.allowLoopbackHttp }
                            : {}),
                    },
                    ceiling,
                    ...(folderBindings === undefined ? {} : { folderBindings }),
                    ttlMs: body.ttlMs,
                });

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 201, offer);
            });

            return;
        }

        // POST /api/peers/offers/:offerId/revoke
        if (
            section === "offers" &&
            action === "revoke" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const offerId = requireHex32(id, "offer id");
            const revoked = service.revokePairingOffer(offerId);

            return json(response, 200, { ok: true, revoked });
        }

        // POST /api/peers/pending/:linkId/confirm
        if (
            section === "pending" &&
            action === "confirm" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, PENDING_CONFIRM_KEYS, "Confirm request");

                if (typeof body.fingerprint !== "string") {
                    throw new HttpError(
                        400,
                        "Confirming a peer requires its expected fingerprint.",
                    );
                }

                const fingerprint = parseFingerprint(
                    body.fingerprint,
                    "Expected caller fingerprint",
                );
                const folderBindings =
                    body.folderBindings === undefined
                        ? undefined
                        : requireFolderBindingsRecord(body.folderBindings, "folderBindings");

                ownerScope.assertLiveOwner();

                const link = service.confirmPendingPairing(
                    linkId,
                    fingerprint,
                    folderBindings === undefined ? undefined : { folderBindings },
                );

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { link });
            });

            return;
        }

        // POST /api/peers/pending/:linkId/reject
        if (
            section === "pending" &&
            action === "reject" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");
            const rejected = service.rejectPendingPairing(linkId);

            return json(response, 200, { ok: true, rejected });
        }

        // GET /api/peers/links — explicitly separated incoming (B) vs outgoing (A) links
        if (section === "links" && id === undefined && method === "GET") {
            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const incoming = await enrichIncomingLinks(
                    route,
                    service.listIncomingLinks(),
                    !service.storageFaulted,
                );

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, {
                    incoming,
                    outgoing: service.listOutgoingLinkViews(),
                });
            });

            return;
        }

        // POST /api/peers/links/:linkId/narrow
        if (section === "links" && action === "narrow" && parts.length === 3 && method === "POST") {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, INCOMING_NARROW_KEYS, "Narrow request");

                const currentLink = service
                    .listIncomingLinks()
                    .find((link) => link.linkId === linkId);
                const requestsSandboxOnly =
                    body.ceiling !== null &&
                    typeof body.ceiling === "object" &&
                    !Array.isArray(body.ceiling) &&
                    (body.ceiling as { sandboxOnly?: unknown }).sandboxOnly === true;

                if (
                    currentLink !== undefined &&
                    currentLink.ceiling.sandboxOnly !== true &&
                    requestsSandboxOnly
                ) {
                    const availability = await app.refreshPeerSandboxAvailability();

                    ownerScope.assertLiveOwner();

                    if (!availability.available) {
                        throw new PeerProtocolError(
                            "SANDBOX_UNAVAILABLE",
                            503,
                            availability.reason ??
                                "Gondolin sandboxes are unavailable on this server.",
                        );
                    }
                }

                ownerScope.assertLiveOwner();

                const result = await app.narrowIncomingPeerLinkDetailed(linkId, body.ceiling, {
                    signal: ownerScope.signal,
                });

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, {
                    link: result.link,
                    cleanupComplete: result.cleanupComplete,
                    cleanupFailures: result.cleanupFailures,
                });
            });

            return;
        }

        // POST /api/peers/links/:linkId/limits — receiver-owner-only update for numeric limits
        if (section === "links" && action === "limits" && parts.length === 3 && method === "POST") {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                let rawLimits: unknown;

                if (Object.hasOwn(body, "limits")) {
                    requireOnlyKeys(body, INCOMING_LIMITS_WRAPPER_KEYS, "Limits update request");
                    rawLimits = body.limits;
                } else {
                    rawLimits = body;
                }

                const result = await app.updateIncomingPeerLinkLimits(linkId, rawLimits, {
                    signal: ownerScope.signal,
                });

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, {
                    link: result.link,
                    cleanupComplete: result.cleanupComplete,
                    cleanupFailures: result.cleanupFailures,
                });
            });

            return;
        }

        // POST /api/peers/links/:linkId/revoke
        if (section === "links" && action === "revoke" && parts.length === 3 && method === "POST") {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, INCOMING_REVOKE_KEYS, "Revoke request");

                if (
                    body.stopPeerOriginRuns !== undefined &&
                    typeof body.stopPeerOriginRuns !== "boolean"
                ) {
                    throw new HttpError(400, "stopPeerOriginRuns must be a boolean.");
                }

                const stopPeerOriginRuns = body.stopPeerOriginRuns !== false;

                ownerScope.assertLiveOwner();

                const result = await app.revokeIncomingPeerLink(linkId, { stopPeerOriginRuns });

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, {
                    ok: true,
                    revoked: result.revoked,
                    stopPeerOriginRuns: result.stopPeerOriginRuns,
                    stoppedRuns: result.stoppedRuns,
                    cleanupComplete: result.cleanupComplete,
                    cleanupFailures: result.cleanupFailures,
                    failedRunStops: result.failedRunStops,
                });
            });

            return;
        }

        // GET /api/peers/links/:linkId/reports — B-side owner view of outbound status report config
        if (section === "links" && action === "reports" && parts.length === 3 && method === "GET") {
            const linkId = requireHex32(id, "link id");
            const link = service.getIncomingLink(linkId);

            if (link === undefined) {
                throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
            }

            const sender = app.peerReportSender();

            if (sender === undefined) {
                throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
            }

            return json(response, 200, { linkId, send: sender.getSendView(linkId) });
        }

        // POST /api/peers/links/:linkId/reports — B-side owner opt-in/off to send status reports to pinned A
        if (
            section === "links" &&
            action === "reports" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, INCOMING_REPORTS_KEYS, "Incoming peer reports request");

                if (typeof body.enabled !== "boolean") {
                    throw new HttpError(400, "enabled must be a boolean.");
                }

                if (
                    body.allowTlsTerminatingTunnel !== undefined &&
                    typeof body.allowTlsTerminatingTunnel !== "boolean"
                ) {
                    throw new HttpError(400, "allowTlsTerminatingTunnel must be a boolean.");
                }

                const sender = app.peerReportSender();

                if (sender === undefined) {
                    throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
                }

                ownerScope.assertLiveOwner();

                const send = await sender.configureSend({
                    linkId,
                    enabled: body.enabled,
                    ...(body.endpoint === undefined ? {} : { endpoint: body.endpoint }),
                    allowTlsTerminatingTunnel: body.allowTlsTerminatingTunnel === true,
                    signal: ownerScope.signal,
                });

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { linkId, send });
            });

            return;
        }

        // ─── Home A outbound management & human relay routes (`/api/peers/outgoing/*`) ──

        // GET /api/peers/outgoing
        if (section === "outgoing" && id === undefined && method === "GET") {
            return json(response, 200, { outgoing: service.listOutgoingLinkViews() });
        }

        // Fixed allow-listed owner-only human relay routes under `/api/peers/outgoing/*` (Slice 3c)
        if (section === "outgoing" && parts.length >= 2) {
            if (await peerRelayRoutes(route, method, parts.slice(1))) {
                return;
            }
        }

        // POST /api/peers/outgoing/pair — owner-pasted pairing string (never echoed, logged, or persisted)
        if (section === "outgoing" && id === "pair" && parts.length === 2 && method === "POST") {
            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, OUTGOING_PAIR_KEYS, "Pair request");

                if (
                    body.allowTlsTerminatingTunnel !== undefined &&
                    typeof body.allowTlsTerminatingTunnel !== "boolean"
                ) {
                    throw new HttpError(400, "allowTlsTerminatingTunnel must be a boolean.");
                }

                if (body.agentsEnabled !== undefined && typeof body.agentsEnabled !== "boolean") {
                    throw new HttpError(400, "agentsEnabled must be a boolean.");
                }

                ownerScope.assertLiveOwner();

                const result = await app.peerClient().pair({
                    pairingString: body.pairingString,
                    allowTlsTerminatingTunnel: body.allowTlsTerminatingTunnel === true,
                    ...(typeof body.agentsEnabled === "boolean"
                        ? { agentsEnabled: body.agentsEnabled }
                        : {}),
                    signal: ownerScope.signal,
                });

                ownerScope.assertLiveOwner();

                app.refreshPeerWorkerViews();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 201, result);
            });

            return;
        }

        // GET /api/peers/outgoing/:linkId
        if (section === "outgoing" && parts.length === 2 && method === "GET") {
            const linkId = requireHex32(id, "link id");
            const link = service.outgoingLinkView(linkId);

            if (link === undefined) {
                throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
            }

            return json(response, 200, { link });
        }

        // POST /api/peers/outgoing/:linkId/endpoint/review — review downgrade/tunnel consent without mutating
        if (
            section === "outgoing" &&
            action === "endpoint" &&
            subAction === "review" &&
            parts.length === 4 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, OUTGOING_ENDPOINT_KEYS, "Endpoint review request");

                if (
                    body.allowTlsTerminatingTunnel !== undefined &&
                    typeof body.allowTlsTerminatingTunnel !== "boolean"
                ) {
                    throw new HttpError(400, "allowTlsTerminatingTunnel must be a boolean.");
                }

                if (
                    body.transportMode !== undefined &&
                    body.transportMode !== "https" &&
                    body.transportMode !== "tailnet-pin"
                ) {
                    throw new HttpError(400, "transportMode must be 'https' or 'tailnet-pin'.");
                }

                ownerScope.assertLiveOwner();

                const review = service.reviewOutgoingEndpoint(linkId, body.endpoint, {
                    ...(typeof body.allowTlsTerminatingTunnel === "boolean"
                        ? { allowTlsTerminatingTunnel: body.allowTlsTerminatingTunnel }
                        : {}),
                    ...(body.transportMode !== undefined
                        ? { transportMode: body.transportMode as PeerEndpointTransport }
                        : {}),
                });

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { review });
            });

            return;
        }

        // POST /api/peers/outgoing/:linkId/endpoint — change outgoing endpoint (cancels work, requires fresh probe)
        if (
            section === "outgoing" &&
            action === "endpoint" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, OUTGOING_ENDPOINT_KEYS, "Endpoint update request");

                if (
                    body.allowTlsTerminatingTunnel !== undefined &&
                    typeof body.allowTlsTerminatingTunnel !== "boolean"
                ) {
                    throw new HttpError(400, "allowTlsTerminatingTunnel must be a boolean.");
                }

                if (
                    body.transportMode !== undefined &&
                    body.transportMode !== "https" &&
                    body.transportMode !== "tailnet-pin"
                ) {
                    throw new HttpError(400, "transportMode must be 'https' or 'tailnet-pin'.");
                }

                ownerScope.assertLiveOwner();

                const updated = service.updateOutgoingEndpoint(linkId, body.endpoint, {
                    ...(typeof body.allowTlsTerminatingTunnel === "boolean"
                        ? { allowTlsTerminatingTunnel: body.allowTlsTerminatingTunnel }
                        : {}),
                    ...(body.transportMode !== undefined
                        ? { transportMode: body.transportMode as PeerEndpointTransport }
                        : {}),
                });

                app.refreshPeerWorkerViews();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, {
                    link: service.outgoingLinkView(updated.linkId) ?? updated,
                    requiresProbe: true,
                });
            });

            return;
        }

        // POST /api/peers/outgoing/:linkId/agents — owner-only per-link agent switch on A
        if (
            section === "outgoing" &&
            action === "agents" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, OUTGOING_AGENTS_KEYS, "Agent switch request");

                if (typeof body.agentsEnabled !== "boolean") {
                    throw new HttpError(400, "agentsEnabled must be a boolean.");
                }

                ownerScope.assertLiveOwner();

                const link = service.setOutgoingAgentsEnabled(linkId, body.agentsEnabled);

                app.refreshPeerWorkerViews();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { link });
            });

            return;
        }

        // GET /api/peers/outgoing/:linkId/reports — A-side owner read of received reports (never dials B)
        if (
            section === "outgoing" &&
            action === "reports" &&
            parts.length === 3 &&
            method === "GET"
        ) {
            const linkId = requireHex32(id, "link id");
            const link = service.getOutgoingLink(linkId);

            if (link === undefined) {
                throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
            }

            const inbox = app.peerReportsInbox();

            if (inbox === undefined) {
                throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
            }

            return json(response, 200, {
                linkId,
                receive: inbox.getLinkView(linkId, { peerId: link.peerId }),
            });
        }

        // POST /api/peers/outgoing/:linkId/reports — A-side local opt-in/off to receive reports (never dials B)
        if (
            section === "outgoing" &&
            action === "reports" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const link = service.getOutgoingLink(linkId);

                if (link === undefined) {
                    throw new PeerProtocolError(
                        "LINK_NOT_FOUND",
                        404,
                        "Outgoing peer link not found.",
                    );
                }

                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, OUTGOING_REPORTS_KEYS, "Outgoing peer reports request");

                if (typeof body.enabled !== "boolean") {
                    throw new HttpError(400, "enabled must be a boolean.");
                }

                const inbox = app.peerReportsInbox();

                if (inbox === undefined) {
                    throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
                }

                const liveLink = service.getOutgoingLink(linkId);

                if (liveLink === undefined) {
                    throw new PeerProtocolError(
                        "LINK_NOT_FOUND",
                        404,
                        "Outgoing peer link not found.",
                    );
                }

                ownerScope.assertLiveOwner();

                const receive = inbox.setReceiveEnabled({
                    linkId,
                    peerId: liveLink.peerId,
                    enabled: body.enabled,
                });

                service.recordReportAudit({
                    event: "reports.config_updated",
                    direction: "outgoing",
                    linkId: liveLink.linkId,
                    peerId: liveLink.peerId,
                    peerName: liveLink.peerName,
                    reason: body.enabled ? "receive_enabled" : "receive_disabled",
                });
                app.refreshPeerWorkerViews();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, { linkId, receive });
            });

            return;
        }

        // POST /api/peers/outgoing/:linkId/probe — signed empty probe to verify reachability & confirmation
        if (
            section === "outgoing" &&
            action === "probe" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, new Set(), "Probe request");

                ownerScope.assertLiveOwner();

                let result;

                try {
                    result = await app.peerClient().probe(linkId, { signal: ownerScope.signal });
                } finally {
                    app.refreshPeerWorkerViews();
                }

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, result);
            });

            return;
        }

        // POST /api/peers/outgoing/:linkId/unlink — delete A locally FIRST, then signed best-effort unlink on B
        if (
            section === "outgoing" &&
            action === "unlink" &&
            parts.length === 3 &&
            method === "POST"
        ) {
            const linkId = requireHex32(id, "link id");

            await withOwnerRequestScope(route, admittedOwner, async (ownerScope) => {
                const body = await readJson<Record<string, unknown>>(request);

                ownerScope.assertLiveOwner();

                requireOnlyKeys(body, new Set(), "Unlink request");

                ownerScope.assertLiveOwner();

                let result;

                try {
                    result = await app.peerClient().unlink(linkId, { signal: ownerScope.signal });
                } finally {
                    app.refreshPeerWorkerViews();
                }

                ownerScope.assertLiveOwner();

                if (ownerScope.isClientGone()) {
                    return;
                }

                json(response, 200, result);
            });

            return;
        }

        throw new HttpError(404, "Unknown peer management route");
    } catch (error) {
        sendProtocolError(route, error);
    }
}
