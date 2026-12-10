// Never persist/log pairing secrets client-side or fetch remote peer origins directly; all peer traffic goes through local /api/peers/* routes.
import { api } from "./api-client.js";
import { onPageVisibility, pageVisible } from "./host.js";
export {
    classifyAutoProbeError,
    classifyAutoProbeResult,
    describeAgentScopes,
    formatPeerGrantCardLine,
    formatPeerGrantSummary,
    formatUsd,
    PEER_AUTO_PROBE_DEADLINE_MS,
    PEER_AUTO_PROBE_MAX_ATTEMPTS,
    PEER_AUTO_PROBE_MAX_TRANSIENT_ERRORS,
    PEER_AUTO_PROBE_PENDING_DELAYS_MS,
    PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS,
} from "./peers-summary.js";
import { clearWorkspaceReadCaches, store, uid } from "./store-state.js";
import { serverClockOffset } from "./store.js";

export const PEER_SHELL_WARNING =
    "Sessions on a paired machine can run shell commands and tools as that machine's user account (not a filesystem sandbox) and use its model sign-ins.";

const IPV4_LOOPBACK_RE =
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export function isLoopbackUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
        return false;
    }

    try {
        const parsed = new URL(rawUrl.trim());
        const host = parsed.hostname.toLowerCase().replace(/\.$/, "");

        return (
            host === "localhost" ||
            host === "[::1]" ||
            host === "::1" ||
            IPV4_LOOPBACK_RE.test(host)
        );
    } catch {
        return false;
    }
}

// Exclude loopback origins so a local tab URL is never offered as a remote peer address.
export function detectBrowserHttpsOrigin() {
    if (typeof location !== "object" || location === null || typeof location.origin !== "string") {
        return "";
    }

    const origin = location.origin.trim();

    if (!origin.startsWith("https://") || isLoopbackUrl(origin)) {
        return "";
    }

    return origin;
}

export function formatTunnelWarning(label) {
    return `${label} terminates TLS at a third party: signatures stop forgery and replay, but the tunnel provider can read traffic.`;
}

const TLS_TUNNELS = [
    { pattern: /^[a-z0-9-]+\.trycloudflare\.com$/, label: "Cloudflare quick tunnel" },
    { pattern: /^[a-z0-9-]+\.ngrok(?:-free)?\.(?:app|dev|io)$/, label: "ngrok tunnel" },
    { pattern: /^[a-z0-9-]+\.loca\.lt$/, label: "localtunnel" },
];

export function detectTunnelLabel(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
        return null;
    }

    try {
        const parsed = new URL(rawUrl.trim());
        const host = parsed.hostname.toLowerCase().replace(/\.$/, "");

        for (const entry of TLS_TUNNELS) {
            if (entry.pattern.test(host)) {
                return entry.label;
            }
        }
    } catch {
        return null;
    }

    return null;
}

// Never retain or return the pairing secret (`s`); decode only display fields for pre-submit comparison.
export function previewPairingString(raw) {
    if (typeof raw !== "string") {
        return null;
    }

    const trimmed = raw.trim();

    if (!trimmed.startsWith("pocket-pair-v1:")) {
        return null;
    }

    const encoded = trimmed.slice("pocket-pair-v1:".length);

    if (encoded.length === 0 || encoded.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
        return null;
    }

    try {
        const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
        const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
        const decoded = atob(padded + pad);
        const parsed = JSON.parse(decoded);

        if (
            parsed === null ||
            typeof parsed !== "object" ||
            typeof parsed.u !== "string" ||
            typeof parsed.fp !== "string"
        ) {
            return null;
        }

        if (parsed.t !== undefined && parsed.t !== "tailnet-pin") {
            return null;
        }

        const transportMode = parsed.t === "tailnet-pin" ? "tailnet-pin" : "https";
        const endpoint = parsed.u;
        const fingerprint = parsed.fp;
        const tunnelLabel = transportMode === "tailnet-pin" ? null : detectTunnelLabel(endpoint);

        return { endpoint, fingerprint, tunnelLabel, transportMode };
    } catch {
        return null;
    }
}

export function safePeerHref(url) {
    if (typeof url !== "string") {
        return null;
    }

    try {
        const parsed = new URL(url);

        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return null;
        }

        if (
            parsed.username !== "" ||
            parsed.password !== "" ||
            parsed.search !== "" ||
            parsed.hash !== ""
        ) {
            return null;
        }

        return parsed.href;
    } catch {
        return null;
    }
}

export function makeOperationKey() {
    return `${Date.now()}.${uid()}`;
}

export function isAmbiguousPeerMutationError(error) {
    if (!error) {
        return false;
    }

    const code = error.code;
    const status = error.status;

    return (
        code === "TRANSPORT_TIMEOUT" ||
        code === "TRANSPORT_ERROR" ||
        code === "TRANSPORT_ABORTED" ||
        code === "OPERATION_PENDING" ||
        status === 0 ||
        status === 502 ||
        status === 503 ||
        status === 504
    );
}

export function peerStateLabel(state) {
    switch (state) {
        case "ready":
            return "Ready";
        case "awaiting_peer_owner":
            return "Confirm on peer";
        case "probe_required":
            return "Probe required";
        case "offline":
            return "Offline";
        case "rejected":
            return "Rejected";
        case "degraded":
            return "Degraded";
        default:
            return "Unknown";
    }
}

export function formatReportStatusLabel(status, outcome = null, stopBy = null) {
    if (
        (status === null || status === undefined || status === "") &&
        (outcome === null || outcome === undefined || outcome === "")
    ) {
        return "No reports yet";
    }

    const effective = status || outcome;

    switch (effective) {
        case "working":
            return "Working";
        case "waiting":
            return "Waiting for approval";
        case "done":
            return "Done";
        case "failed":
            return "Failed";
        case "aborted":
            return typeof stopBy === "string" && stopBy !== "" && stopBy !== "unknown"
                ? `Stopped (${stopBy})`
                : "Stopped";
        default:
            return "Unknown";
    }
}

export function isOwner(state = store.state) {
    return state.me?.role === "owner";
}

export function peersRelayActive(state = store.state) {
    return state.me?.role === "owner" && state.server?.peersEnabled === true;
}

export const peersApi = {
    overview: (options) => {
        const refresh = options?.refresh === true;
        let fetchOptions = options;

        if (options && "refresh" in options) {
            fetchOptions = { ...options };
            delete fetchOptions.refresh;
        }

        return api(refresh ? "peers?refresh=1" : "peers", undefined, fetchOptions);
    },
    enable: () => api("peers/enable", {}),
    disable: () => api("peers/disable", {}),
    audit: (limit = 100, options) => api(`peers/audit?limit=${limit}`, undefined, options),
    saveFolders: (folders) => api("peers/folders", { folders }),
    createOffer: (payload) => api("peers/offers", payload),
    revokeOffer: (offerId) => api(`peers/offers/${encodeURIComponent(offerId)}/revoke`, {}),
    confirmPending: (linkId, fingerprint, folderBindings) =>
        api(`peers/pending/${encodeURIComponent(linkId)}/confirm`, {
            fingerprint,
            ...(folderBindings === undefined ? {} : { folderBindings }),
        }),
    rejectPending: (linkId) => api(`peers/pending/${encodeURIComponent(linkId)}/reject`, {}),
    narrowIncoming: (linkId, ceiling) =>
        api(`peers/links/${encodeURIComponent(linkId)}/narrow`, { ceiling }),
    updateIncomingLimits: (linkId, limits) =>
        api(`peers/links/${encodeURIComponent(linkId)}/limits`, { limits }),
    revokeIncoming: (linkId, stopPeerOriginRuns) =>
        api(`peers/links/${encodeURIComponent(linkId)}/revoke`, { stopPeerOriginRuns }),
    pairOutgoing: (pairingString, allowTlsTerminatingTunnel = false, agentsEnabled) =>
        api("peers/outgoing/pair", {
            pairingString,
            allowTlsTerminatingTunnel,
            ...(typeof agentsEnabled === "boolean" ? { agentsEnabled } : {}),
        }),
    setOutgoingAgents: (linkId, agentsEnabled) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/agents`, { agentsEnabled }),
    reviewEndpoint: (linkId, endpoint, allowTlsTerminatingTunnel = false, transportMode) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/endpoint/review`, {
            endpoint,
            allowTlsTerminatingTunnel,
            ...(transportMode === undefined ? {} : { transportMode }),
        }),
    updateEndpoint: (linkId, endpoint, allowTlsTerminatingTunnel = false, transportMode) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/endpoint`, {
            endpoint,
            allowTlsTerminatingTunnel,
            ...(transportMode === undefined ? {} : { transportMode }),
        }),
    probeOutgoing: (linkId, options) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/probe`, {}, options),
    unlinkOutgoing: (linkId) => api(`peers/outgoing/${encodeURIComponent(linkId)}/unlink`, {}),
    statuses: (options) => api("peers/outgoing/status", undefined, options),
    allSessions: (options) => api("peers/outgoing/sessions", undefined, options),
    linkSessions: (linkId, options) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/sessions`, undefined, options),
    linkSpend: (linkId, refresh = false, options) =>
        api(
            `peers/outgoing/${encodeURIComponent(linkId)}/spend${refresh ? "?refresh=1" : ""}`,
            undefined,
            options,
        ),
    folders: (linkId, refresh = false, options) =>
        api(
            `peers/outgoing/${encodeURIComponent(linkId)}/folders${refresh ? "?refresh=1" : ""}`,
            undefined,
            options,
        ),
    models: (linkId, refresh = false, options) =>
        api(
            `peers/outgoing/${encodeURIComponent(linkId)}/models${refresh ? "?refresh=1" : ""}`,
            undefined,
            options,
        ),
    entries: (linkId, sessionId, { after, limit } = {}, options) => {
        const params = new URLSearchParams();

        if (after !== undefined) {
            params.set("after", String(after));
        }

        if (limit !== undefined) {
            params.set("limit", String(limit));
        }

        const qs = params.toString();

        return api(
            `peers/outgoing/${encodeURIComponent(linkId)}/sessions/${sessionId}/entries${qs ? `?${qs}` : ""}`,
            undefined,
            options,
        );
    },
    events: (linkId, { cursor, limit, waitMs } = {}, options) => {
        const params = new URLSearchParams();

        if (cursor) {
            params.set("cursor", cursor);
        }

        if (limit !== undefined) {
            params.set("limit", String(limit));
        }

        if (waitMs !== undefined) {
            params.set("waitMs", String(waitMs));
        }

        const qs = params.toString();

        return api(
            `peers/outgoing/${encodeURIComponent(linkId)}/events${qs ? `?${qs}` : ""}`,
            undefined,
            options,
        );
    },
    startSession: (linkId, payload) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/sessions`, payload),
    sendMessage: (linkId, sessionId, payload) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/sessions/${sessionId}/messages`, payload),
    stopSession: (linkId, sessionId, payload) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/sessions/${sessionId}/stop`, payload),
    archiveSession: (linkId, sessionId, payload) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/sessions/${sessionId}/archive`, payload),
    approvals: (linkId, { sessionId } = {}, options) => {
        const qs =
            sessionId !== undefined && sessionId !== null
                ? `?sessionId=${encodeURIComponent(String(sessionId))}`
                : "";

        return api(
            `peers/outgoing/${encodeURIComponent(linkId)}/approvals${qs}`,
            undefined,
            options,
        );
    },
    decideApproval: (linkId, challenge, payload) =>
        api(
            `peers/outgoing/${encodeURIComponent(linkId)}/approvals/${encodeURIComponent(challenge)}`,
            payload,
        ),
    transferPreview: (linkId, payload) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/transfer/preview`, payload),
    transferConfirm: (linkId, payload) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/transfer/confirm`, payload),
    transferReconcile: (linkId, payload) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/transfer/reconcile`, payload),
    getOutgoingReports: (linkId, options) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/reports`, undefined, options),
    setOutgoingReports: (linkId, enabled) =>
        api(`peers/outgoing/${encodeURIComponent(linkId)}/reports`, { enabled }),
    getIncomingReports: (linkId, options) =>
        api(`peers/links/${encodeURIComponent(linkId)}/reports`, undefined, options),
    setIncomingReports: (linkId, payload) =>
        api(`peers/links/${encodeURIComponent(linkId)}/reports`, payload),
};

export const PENDING_TRANSFER_STORAGE_PREFIX = "pocket.peerTransfer.pending.v1.";

export function clearPendingPeerTransfers() {
    try {
        if (typeof sessionStorage === "undefined") {
            return;
        }

        const keys = [];

        for (let index = 0; index < sessionStorage.length; index += 1) {
            const key = sessionStorage.key(index);

            if (key !== null && key.startsWith(PENDING_TRANSFER_STORAGE_PREFIX)) {
                keys.push(key);
            }
        }

        for (const key of keys) {
            sessionStorage.removeItem(key);
        }
    } catch {
        // Storage may be unavailable or blocked; nothing to clear.
    }
}

const REFRESH_INTERVAL_MS = 20_000;

const emptyPeersData = () => ({
    loading: false,
    loaded: false,
    groups: [],
    fetchedAt: null,
    error: null,
});

store.note({
    peersData: emptyPeersData(),
    peerSession: null,
});

let pollTimer = null;
let inFlightController = null;
let refreshSeq = 0;
let activeOwnerId = null;
let activeEnabled = false;

export function clearPeersState({ closeSheets = true } = {}) {
    refreshSeq += 1;

    if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }

    if (inFlightController !== null) {
        inFlightController.abort();
        inFlightController = null;
    }

    if (closeSheets) {
        clearPendingPeerTransfers();
    }

    const state = store.state;
    const sheetType = state.sheet?.type;
    const isPeerSheet =
        sheetType === "machines" ||
        sheetType === "peer-start" ||
        sheetType === "peer-transfer" ||
        (sheetType === "ext" &&
            state.sheet?.module === "remote-machines" &&
            state.sheet?.sheetId === "machines");
    const shouldCloseSheet = closeSheets && isPeerSheet;
    const hasData =
        state.peersData?.groups?.length > 0 ||
        state.peersData?.loaded ||
        state.peersData?.loading ||
        state.peersData?.error !== null ||
        state.peerSession !== null ||
        shouldCloseSheet;

    if (hasData) {
        store.set({
            peersData: emptyPeersData(),
            peerSession: null,
            ...(shouldCloseSheet ? { sheet: null } : {}),
        });
    }
}

function scheduleNextRefresh() {
    if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }

    if (!peersRelayActive() || !pageVisible()) {
        return;
    }

    pollTimer = setTimeout(() => {
        pollTimer = null;
        void refreshPeerSessions();
    }, REFRESH_INTERVAL_MS);
}

// Check local /status first (zero wire I/O) before fanning out to remote /sessions.
export async function refreshPeerSessions({ force = false } = {}) {
    if (!peersRelayActive()) {
        clearPeersState({ closeSheets: !isOwner() });

        return;
    }

    if (inFlightController !== null) {
        if (!force) {
            return;
        }

        inFlightController.abort();
    }

    const seq = ++refreshSeq;
    const controller = new AbortController();

    inFlightController = controller;

    if (!store.state.peersData.loaded) {
        store.set({
            peersData: {
                ...store.state.peersData,
                loading: true,
                error: null,
            },
        });
    }

    try {
        const statusReply = await peersApi.statuses({ signal: controller.signal });

        if (seq !== refreshSeq || !peersRelayActive()) {
            return;
        }

        const statuses = Array.isArray(statusReply?.peers) ? statusReply.peers : [];

        if (statuses.length === 0) {
            store.set({
                peersData: {
                    loading: false,
                    loaded: true,
                    groups: [],
                    fetchedAt: Date.now() + serverClockOffset(),
                    error: null,
                },
            });
            scheduleNextRefresh();

            return;
        }

        // Seed immediate status groups before remote list calls finish so local UI never stalls.
        const existingByLink = new Map(
            (store.state.peersData.groups ?? []).map((group) => [group.linkId, group]),
        );
        const seeded = statuses.map((status) => {
            const prev = existingByLink.get(status.linkId);
            const reportReceive =
                status.reportReceive !== undefined
                    ? status.reportReceive
                    : (prev?.reportReceive ?? null);

            return prev
                ? { ...prev, peerName: status.peerName, status, reportReceive }
                : {
                      linkId: status.linkId,
                      peerId: status.peerId,
                      peerName: status.peerName,
                      status,
                      ok: false,
                      sessions: [],
                      truncated: false,
                      error: null,
                      reportReceive,
                  };
        });

        store.set({
            peersData: {
                loading: true,
                loaded: true,
                groups: seeded,
                fetchedAt: store.state.peersData.fetchedAt,
                error: null,
            },
        });

        const reply = await peersApi.allSessions({ signal: controller.signal });

        if (seq !== refreshSeq || !peersRelayActive()) {
            return;
        }

        const groups = Array.isArray(reply?.peers) ? reply.peers : [];

        store.set({
            peersData: {
                loading: false,
                loaded: true,
                groups,
                fetchedAt: reply?.fetchedAt ?? Date.now() + serverClockOffset(),
                error: null,
            },
        });
    } catch (error) {
        if (seq !== refreshSeq || error?.name === "AbortError") {
            return;
        }

        if (error?.status === 401 || error?.status === 403 || error?.code === "PEERS_DISABLED") {
            clearPeersState({ closeSheets: error?.status === 401 || error?.status === 403 });

            return;
        }

        store.set({
            peersData: {
                ...store.state.peersData,
                loading: false,
                loaded: true,
                error: error instanceof Error ? error.message : String(error),
            },
        });
    } finally {
        if (inFlightController === controller) {
            inFlightController = null;
        }

        if (seq === refreshSeq) {
            scheduleNextRefresh();
        }
    }
}

export function setPeerGroupReportReceive(linkId, reportReceive) {
    const groups = store.state.peersData?.groups;

    if (!Array.isArray(groups) || groups.length === 0) {
        return;
    }

    let changed = false;
    const nextGroups = groups.map((group) => {
        if (group.linkId !== linkId) {
            return group;
        }

        changed = true;

        return {
            ...group,
            reportReceive: reportReceive?.enabled === true ? reportReceive : null,
        };
    });

    if (changed) {
        store.set({
            peersData: {
                ...store.state.peersData,
                groups: nextGroups,
            },
        });
    }
}

export function openPeerSession(linkId, sessionId) {
    if (!peersRelayActive()) {
        return;
    }

    clearWorkspaceReadCaches();
    store.set({
        peerSession: { linkId, sessionId: Number(sessionId) },
        board: false,
        page: null,
        family: null,
        filesOpen: false,
        filesTarget: null,
        drawer: false,
        sheet: null,
    });
}

export function closePeerSession() {
    if (store.state.peerSession !== null) {
        clearWorkspaceReadCaches();
        store.set({ peerSession: null });
    }
}

export function findRelayedSession(linkId, sessionId, state = store.state) {
    const group = (state.peersData?.groups ?? []).find((item) => item.linkId === linkId);

    if (!group) {
        return { group: null, session: null };
    }

    const session = (group.sessions ?? []).find((item) => item.id === Number(sessionId)) ?? null;

    return { group, session };
}

export function allRelayedSessions(state = store.state) {
    if (!peersRelayActive(state)) {
        return [];
    }

    const out = [];

    for (const group of state.peersData?.groups ?? []) {
        if (!Array.isArray(group.sessions)) {
            continue;
        }

        for (const session of group.sessions) {
            out.push(session);
        }
    }

    return out;
}

store.subscribe((state) => {
    const ownerId = state.me?.role === "owner" ? state.me.id : null;
    const enabled = peersRelayActive(state);

    if (ownerId === null) {
        if (activeOwnerId !== null || activeEnabled) {
            activeOwnerId = null;
            activeEnabled = false;
            clearPeersState({ closeSheets: true });
        }

        return;
    }

    if (!enabled) {
        if (activeEnabled || activeOwnerId !== ownerId) {
            activeOwnerId = ownerId;
            activeEnabled = false;
            clearPeersState({ closeSheets: false });
        }

        return;
    }

    if (!activeEnabled || activeOwnerId !== ownerId) {
        activeOwnerId = ownerId;
        activeEnabled = true;
        void refreshPeerSessions({ force: true });
    }
});

if (typeof addEventListener === "function") {
    addEventListener("pocket:signedOut", () => {
        activeOwnerId = null;
        activeEnabled = false;
        clearPeersState({ closeSheets: true });
    });
}

onPageVisibility(() => {
    if (!peersRelayActive()) {
        return;
    }

    if (pageVisible()) {
        void refreshPeerSessions();
    } else if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
});
