// Dedicated relayed peer session read & drive view (owner-only, single-origin A relay).
// Security invariants:
// - Renders ALL peer content strictly as escaped plain text (never HTML, Markdown, scripts,
//   iframes, artifacts, files, changes, uploads, browser, approvals, or agent tooling).
// - All requests stay strictly on A's single origin (`/api/peers/outgoing/:linkId/...`).
// - Safe "Open on <machine>" link uses `target="_blank" rel="noopener noreferrer"` with zero credentials.
// - Approvals: when B explicitly granted `approve` (off in all presets by default) and the session
//   is this link's own peer-started session, displays ONLY exact safe-to-display pending Lancet
//   Guard requests as inert plain text with explicit one-shot Allow / Deny and safe Open-on-peer
//   escape hatch (no always-allow, no auto-retry, no command in logs). Otherwise notice-only.
// - Keyed mutations (message/steer, stop, archive) preserve the exact `{ operationKey, payload }`
//   on ambiguous failures for explicit owner retry/reconciliation (never auto-retried).
import { useEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import {
    closePeerSession,
    findRelayedSession,
    isAmbiguousPeerMutationError,
    makeOperationKey,
    peersApi,
    peersRelayActive,
    peerStateLabel,
    refreshPeerSessions,
    safePeerHref,
} from "./peers-store.js";
import { notify, openSheet, store } from "./store.js";
import { formatWhen, html, Icon, Loader, timeAgo } from "./ui.js";

const PAGE_LIMIT = 50;
const EVENT_WAIT_MS = 25_000;

function mergeEntries(existing, incoming) {
    if (!Array.isArray(incoming) || incoming.length === 0) {
        return existing;
    }

    const byId = new Map(existing.map((entry) => [entry.id, entry]));

    for (const entry of incoming) {
        byId.set(entry.id, entry);
    }

    return [...byId.values()].sort((a, b) => a.id - b.id);
}

function statusBadgeText(session) {
    if (!session) {
        return "Loading";
    }

    if (session.waitingApprovalOnMachine || session.waiting || session.status === "waiting") {
        return "Waiting for approval";
    }

    if (session.busy || session.status === "working") {
        return "Working";
    }

    if (session.status === "failed" || session.failure) {
        return "Failed";
    }

    if (session.status === "stopped") {
        return "Stopped";
    }

    return "Idle";
}

function entryRoleLabel(entry) {
    switch (entry.kind) {
        case "user":
            return "Message";
        case "assistant":
            return "Pi";
        case "tool_summary":
            return "Tool summary";
        case "notice":
            return "Notice";
        default:
            return "Entry";
    }
}

function PlainEntry({ entry }) {
    const tools = Array.isArray(entry.tools) ? entry.tools : [];
    const isToolSummary = entry.kind === "tool_summary";
    const toolIsError = isToolSummary && entry.isError === true;
    const toolName =
        isToolSummary && typeof entry.name === "string" && entry.name !== "" ? entry.name : "tool";
    const toolSummary =
        isToolSummary && typeof entry.summary === "string" && entry.summary !== ""
            ? entry.summary
            : toolIsError
              ? "Tool call failed."
              : "Tool call completed.";

    return html`<article
        class=${`peer-entry peer-entry-${entry.kind ?? "notice"}${toolIsError ? " peer-entry-error" : ""}`}
        data-peer-entry-id=${entry.id}
        data-peer-tool-status=${isToolSummary ? (toolIsError ? "error" : "ok") : undefined}
    >
        <header class="peer-entry-head small muted">
            <span class="peer-entry-role">${entryRoleLabel(entry)}</span>
            ${entry.at ? html`<span title=${formatWhen(entry.at)}>${timeAgo(entry.at)}</span>` : null}
        </header>
        ${
            isToolSummary &&
            html`<div class="peer-tool-summary">
                <span class="peer-tool-name mono">${toolName}</span>
                <span class="peer-tool-summary-text">${toolSummary}</span>
                ${
                    toolIsError
                        ? html`<span class="peer-pill state-failed" aria-label="Tool call failed">
                              Failed
                          </span>`
                        : html`<span class="peer-pill state-ready" aria-label="Tool call completed">
                              Completed
                          </span>`
                }
            </div>`
        }
        ${
            typeof entry.text === "string" &&
            entry.text !== "" &&
            html`<div class="peer-entry-text">${entry.text}</div>`
        }
        ${
            tools.length > 0 &&
            html`<ul class="peer-tool-list small muted">
                ${tools.map(
                    (tool, index) => html`<li key=${index} class="peer-tool-row mono">
                        <span>${tool.name}</span>
                        ${tool.summary ? html`<span>: ${tool.summary}</span>` : null}
                        ${tool.isError ? html`<span class="peer-pill warn"> error</span>` : null}
                    </li>`,
                )}
            </ul>`
        }
    </article>`;
}

function localOnlyReasonText(reason) {
    switch (reason) {
        case "hidden_value":
            return "it references a hidden value";
        case "likely_secret":
            return "it may contain a credential or secret";
        case "ambiguous_text":
            return "it contains control or visually ambiguous characters";
        case "oversize":
            return "it exceeds the exact safe display limit";
        default:
            return "it cannot be verified for exact plain-text display";
    }
}

function PeerApprovalCard({ item, peerName, fallbackHref, deciding, onDecide }) {
    const openHref =
        item.openOnMachine?.available === false
            ? null
            : safePeerHref(item.openOnMachine?.url ?? fallbackHref ?? null);

    if (item.displayable !== true) {
        return html`<div
            class="peer-approval-notice peer-approval-local-only"
            data-part="peer-approval-local-only"
            data-local-only-reason=${item.localOnlyReason ?? "unknown"}
            role="status"
        >
            <div>
                <strong>Approval required on ${peerName}.</strong>
                <span class="small">
                    ${" "}This Lancet Guard ${item.tool} request cannot be displayed safely in full
                    here (${localOnlyReasonText(item.localOnlyReason)}). Review and answer it
                    directly on ${peerName}.
                </span>
            </div>
            ${
                openHref !== null &&
                html`<a
                    class="button small primary"
                    href=${openHref}
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    Open on ${peerName}
                </a>`
            }
        </div>`;
    }

    const busy = deciding !== null;
    const isThis = deciding === item.challenge;

    return html`<div
        class="approval peer-approval-card"
        data-part="peer-approval"
        data-peer-approval-challenge=${item.challenge}
        role="region"
        aria-label=${`Lancet Guard approval on ${peerName}`}
    >
        <div class="approval-head">
            <span class="approval-shield" aria-hidden="true">
                <${Icon} name="shield" size=${16} />
            </span>
            <div class="approval-title">
                <span class="approval-ask">
                    Lancet Guard asks before this ${item.tool} call on ${peerName}
                </span>
                <span class="approval-reason peer-approval-reason">${item.reason}</span>
            </div>
        </div>
        <pre class="cmd peer-approval-cmd">${
            (item.tool === "bash" || item.tool === "background") &&
            html`<span class="cmd-sign">$ </span>`
        }${item.subject}</pre>
        <div class="approval-actions peer-approval-actions">
            <button
                type="button"
                class="button deny"
                data-peer-approval-action="deny"
                disabled=${busy}
                onClick=${() => onDecide(item, "deny")}
            >
                ${isThis ? "Sending…" : "Deny"}
            </button>
            <button
                type="button"
                class="button primary"
                data-peer-approval-action="allow"
                disabled=${busy}
                onClick=${() => onDecide(item, "allow")}
            >
                ${isThis ? "Sending…" : "Allow"}
            </button>
            ${
                openHref !== null &&
                html`<a
                    class="button ghost"
                    href=${openHref}
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    Open on ${peerName}
                </a>`
            }
        </div>
    </div>`;
}

export function PeerSessionView({ linkId, sessionId }) {
    const active = peersRelayActive(store.state);
    const { group, session: storeSession } = findRelayedSession(linkId, sessionId, store.state);

    const [entries, setEntries] = useState([]);
    const [nextAfter, setNextAfter] = useState(0);
    const [hasMore, setHasMore] = useState(false);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [loadErrorCode, setLoadErrorCode] = useState(null);
    const [openMeta, setOpenMeta] = useState(null);
    const [actions, setActions] = useState({
        canMessage: false,
        canStop: false,
        canArchive: false,
        canApprove: false,
    });
    const [liveState, setLiveState] = useState("connecting");
    const [removedNotice, setRemovedNotice] = useState(false);

    // Explicit human-only remote approval state (cleared on switch, stale, revoke, or narrow)
    const [approvals, setApprovals] = useState([]);
    const [approvalsError, setApprovalsError] = useState("");
    const [approvalNotice, setApprovalNotice] = useState("");
    const [decidingChallenge, setDecidingChallenge] = useState(null);

    // Composer & keyed mutation state
    const [draft, setDraft] = useState("");
    const [sendMode, setSendMode] = useState("followUp");
    const [mutating, setMutating] = useState(null);
    const [mutationError, setMutationError] = useState("");
    // Explicit same-operationKey reconciliation state: `{ op, label, payload, errorMessage }`.
    const [pendingReconcile, setPendingReconcile] = useState(null);

    const nextAfterRef = useRef(0);
    const mountedRef = useRef(true);
    const entriesInFlightRef = useRef(null);
    const approvalsInFlightRef = useRef(null);
    const canApproveRef = useRef(false);
    const ownOriginRef = useRef(true);

    useBack(true, closePeerSession);

    useEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;
        };
    }, []);

    async function loadEntries({ after = 0, append = false, signal } = {}) {
        if (!active) {
            return;
        }

        if (append && entriesInFlightRef.current !== null) {
            await entriesInFlightRef.current.catch(() => {});

            if (!mountedRef.current || signal?.aborted) {
                return;
            }
        }

        if (append) {
            setLoadingMore(true);
        } else if (after === 0) {
            setLoading(true);
        }

        setLoadError("");
        setLoadErrorCode(null);

        const effectiveAfter = append ? Math.max(after, nextAfterRef.current) : after;
        const run = (async () => {
            try {
                const res = await peersApi.entries(
                    linkId,
                    sessionId,
                    { after: effectiveAfter, limit: PAGE_LIMIT },
                    signal ? { signal } : undefined,
                );

                if (!mountedRef.current) {
                    return;
                }

                const incoming = Array.isArray(res?.entries) ? res.entries : [];

                setEntries((prev) =>
                    effectiveAfter === 0 && !append ? incoming : mergeEntries(prev, incoming),
                );
                const next = typeof res?.nextAfter === "number" ? res.nextAfter : effectiveAfter;

                nextAfterRef.current = next;
                setNextAfter(next);
                setHasMore(res?.hasMore === true);
                setOpenMeta(res?.openOnMachine ?? null);
                const nextActions = res?.actions ?? {
                    canMessage: false,
                    canStop: false,
                    canArchive: false,
                    canApprove: false,
                };

                setActions(nextActions);
                canApproveRef.current = nextActions.canApprove === true;
                setRemovedNotice(false);

                if (nextActions.canApprove !== true || !ownOriginRef.current) {
                    setApprovals([]);
                }
            } catch (err) {
                if (!mountedRef.current || err?.name === "AbortError") {
                    return;
                }

                setLoadError(err instanceof Error ? err.message : String(err));
                setLoadErrorCode(err?.code ?? null);
            } finally {
                if (mountedRef.current) {
                    setLoading(false);
                    setLoadingMore(false);
                }
            }
        })();

        entriesInFlightRef.current = run;

        try {
            await run;
        } finally {
            if (entriesInFlightRef.current === run) {
                entriesInFlightRef.current = null;
            }
        }
    }

    async function loadApprovals({ allowApprove, signal } = {}) {
        const permitted =
            allowApprove === true || (canApproveRef.current === true && ownOriginRef.current);

        if (!active || !permitted) {
            if (mountedRef.current) {
                setApprovals([]);
            }

            return;
        }

        if (approvalsInFlightRef.current !== null) {
            await approvalsInFlightRef.current.catch(() => {});

            return;
        }

        const run = (async () => {
            try {
                const res = await peersApi.approvals(
                    linkId,
                    { sessionId },
                    signal ? { signal } : undefined,
                );

                if (!mountedRef.current || signal?.aborted) {
                    return;
                }

                const items = Array.isArray(res?.approvals) ? res.approvals : [];

                setApprovals(items);
                setApprovalsError("");
            } catch (err) {
                if (!mountedRef.current || signal?.aborted || err?.name === "AbortError") {
                    return;
                }

                if (
                    err?.code === "SCOPE_FORBIDDEN" ||
                    err?.code === "CAPABILITY_REQUIRED" ||
                    err?.code === "SESSION_FORBIDDEN" ||
                    err?.status === 403
                ) {
                    setApprovals([]);
                    setApprovalsError("");

                    if (err?.code === "SCOPE_FORBIDDEN" || err?.code === "CAPABILITY_REQUIRED") {
                        canApproveRef.current = false;
                        setActions((prev) =>
                            prev.canApprove ? { ...prev, canApprove: false } : prev,
                        );
                    }

                    return;
                }

                if (err?.code === "RATE_LIMITED" || err?.status === 429) {
                    return;
                }

                setApprovals([]);
                setApprovalsError(err instanceof Error ? err.message : String(err));
            }
        })();

        approvalsInFlightRef.current = run;

        try {
            await run;
        } finally {
            if (approvalsInFlightRef.current === run) {
                approvalsInFlightRef.current = null;
            }
        }
    }

    // Coordinated initial transcript load followed by bounded single-origin event long-poll
    // so opening a session paces reads instead of bursting entries + events simultaneously.
    useEffect(() => {
        setEntries([]);
        setNextAfter(0);
        nextAfterRef.current = 0;
        setHasMore(false);
        setActions({
            canMessage: false,
            canStop: false,
            canArchive: false,
            canApprove: false,
        });
        canApproveRef.current = false;
        setPendingReconcile(null);
        setMutationError("");
        setRemovedNotice(false);
        setApprovals([]);
        setApprovalsError("");
        setApprovalNotice("");
        setDecidingChallenge(null);

        if (!active) {
            return undefined;
        }

        const controller = new AbortController();
        let stopped = false;
        let cursor = "";
        let initial = true;
        let backoffMs = 1500;

        async function pause(ms) {
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, ms);

                controller.signal.addEventListener(
                    "abort",
                    () => {
                        clearTimeout(timer);
                        resolve();
                    },
                    { once: true },
                );
            });
        }

        async function loop() {
            // Bootstrap the event cursor BEFORE initial entries/approvals load so we never miss an
            // event arriving mid-load and never fire a redundant double-fetch on session open.
            try {
                const bootstrap = await peersApi.events(
                    linkId,
                    { cursor: "", limit: 50, waitMs: 0 },
                    { signal: controller.signal },
                );

                if (stopped || controller.signal.aborted) {
                    return;
                }

                initial = false;
                setLiveState("live");

                if (typeof bootstrap?.nextCursor === "string") {
                    cursor = bootstrap.nextCursor;
                }
            } catch (err) {
                if (stopped || controller.signal.aborted || err?.name === "AbortError") {
                    return;
                }

                setLiveState("offline");
            }

            await loadEntries({ after: 0, append: false, signal: controller.signal });

            if (
                !stopped &&
                !controller.signal.aborted &&
                canApproveRef.current &&
                ownOriginRef.current
            ) {
                await loadApprovals({ allowApprove: true, signal: controller.signal });
            }

            while (!stopped && !controller.signal.aborted) {
                const startedAt = Date.now();

                try {
                    const wasInitial = initial;
                    const reply = await peersApi.events(
                        linkId,
                        { cursor, limit: 50, waitMs: wasInitial ? 0 : EVENT_WAIT_MS },
                        { signal: controller.signal },
                    );

                    initial = false;

                    if (stopped || controller.signal.aborted) {
                        return;
                    }

                    setLiveState("live");
                    backoffMs = 1500;

                    if (typeof reply?.nextCursor === "string") {
                        cursor = reply.nextCursor;
                    }

                    const events = Array.isArray(reply?.events) ? reply.events : [];
                    const relevant =
                        !wasInitial &&
                        (reply?.reset === true ||
                            events.some((ev) => ev.sessionId === Number(sessionId)));

                    if (
                        events.some(
                            (ev) =>
                                ev.type === "session.removed" && ev.sessionId === Number(sessionId),
                        )
                    ) {
                        setRemovedNotice(true);
                        setApprovals([]);
                    }

                    if (relevant) {
                        await loadEntries({
                            after: nextAfterRef.current,
                            append: true,
                            signal: controller.signal,
                        });

                        if (
                            !stopped &&
                            !controller.signal.aborted &&
                            canApproveRef.current &&
                            ownOriginRef.current
                        ) {
                            await loadApprovals({ allowApprove: true, signal: controller.signal });
                        }

                        if (!stopped && !controller.signal.aborted) {
                            await refreshPeerSessions();
                        }
                    }

                    // Floor pacing so an immediate empty reply can never spin in a tight loop.
                    const elapsed = Date.now() - startedAt;

                    if (!reply?.hasMore && elapsed < 300) {
                        await pause(300 - elapsed);
                    }
                } catch (err) {
                    if (stopped || controller.signal.aborted || err?.name === "AbortError") {
                        return;
                    }

                    setLiveState("offline");

                    if (
                        err?.status === 401 ||
                        err?.status === 403 ||
                        err?.code === "PEERS_DISABLED" ||
                        err?.code === "CAPABILITY_REQUIRED"
                    ) {
                        return;
                    }

                    await pause(backoffMs);
                    backoffMs = Math.min(30_000, backoffMs * 2);
                }
            }
        }

        void loop();

        return () => {
            stopped = true;
            controller.abort();
        };
    }, [linkId, sessionId, active]);

    const peerName = openMeta?.machineName ?? storeSession?.peerName ?? group?.peerName ?? "Peer";
    const title = storeSession?.title ?? `Session #${sessionId}`;
    const openAvailable =
        openMeta !== null
            ? openMeta.available !== false
            : storeSession?.openOnMachine?.available !== false &&
              group?.status?.openOnMachine?.available !== false;
    const openHref = openAvailable
        ? safePeerHref(openMeta?.url ?? storeSession?.openOnMachine?.url ?? null)
        : null;
    const waitingApproval =
        storeSession?.waitingApprovalOnMachine === true ||
        storeSession?.waiting === true ||
        storeSession?.status === "waiting";
    const isArchived = storeSession?.archived === true;
    const isBusy = storeSession?.busy === true || storeSession?.status === "working";
    const statusText = statusBadgeText(storeSession);
    const isOwnOrigin = storeSession === null ? true : storeSession.ownOrigin === true;
    const linkCanApprove =
        actions.canApprove === true ||
        storeSession?.actions?.canApprove === true ||
        group?.status?.actions?.canApprove === true;
    const effectiveCanApprove = linkCanApprove && isOwnOrigin;
    const isSandboxed =
        storeSession?.sandboxed === true ||
        group?.status?.actions?.sandboxOnly === true ||
        group?.ceiling?.sandboxOnly === true;

    canApproveRef.current = linkCanApprove;
    ownOriginRef.current = isOwnOrigin;

    useEffect(() => {
        if (!active || !isOwnOrigin || !effectiveCanApprove) {
            setApprovals([]);
        }
    }, [active, effectiveCanApprove, isOwnOrigin, linkId, sessionId]);

    if (!active) {
        return null;
    }

    async function handleApprovalDecision(item, decision) {
        if (
            decidingChallenge !== null ||
            !effectiveCanApprove ||
            item?.displayable !== true ||
            (decision !== "allow" && decision !== "deny")
        ) {
            return;
        }

        setDecidingChallenge(item.challenge);
        setApprovalsError("");
        setApprovalNotice("");

        try {
            // Single explicit human decision bound to canonical challenge + payloadHash (never auto-retried).
            await peersApi.decideApproval(linkId, item.challenge, {
                sessionId: item.sessionId,
                decision,
                payloadHash: item.payloadHash,
            });

            if (!mountedRef.current) {
                return;
            }

            setApprovals((prev) => prev.filter((each) => each.challenge !== item.challenge));
            notify(
                "info",
                decision === "allow"
                    ? `Allowed ${item.tool} call on ${peerName}.`
                    : `Denied ${item.tool} call on ${peerName}.`,
            );

            if (liveState !== "live") {
                void (async () => {
                    await loadApprovals();
                    await loadEntries({ after: nextAfterRef.current, append: true });

                    if (mountedRef.current) {
                        await refreshPeerSessions({ force: true });
                    }
                })();
            }
        } catch (err) {
            if (!mountedRef.current) {
                return;
            }

            const code = err?.code;
            const status = err?.status;

            if (
                code === "APPROVAL_STALE" ||
                code === "APPROVAL_LOCAL_ONLY" ||
                code === "SCOPE_FORBIDDEN" ||
                code === "SESSION_FORBIDDEN" ||
                code === "GENERATION_MISMATCH" ||
                status === 409 ||
                status === 404 ||
                status === 403
            ) {
                setApprovals((prev) => prev.filter((each) => each.challenge !== item.challenge));

                if (code === "APPROVAL_LOCAL_ONLY") {
                    setApprovalNotice(
                        openHref !== null
                            ? `This approval can no longer be displayed safely in full here. Open on ${peerName} to answer it directly.`
                            : `This approval can no longer be displayed safely in full here. Open Pi Pocket directly on ${peerName} to answer it.`,
                    );
                } else if (
                    code === "SCOPE_FORBIDDEN" ||
                    code === "GENERATION_MISMATCH" ||
                    status === 403
                ) {
                    setApprovalNotice(
                        openHref !== null
                            ? `Remote approval permissions changed on ${peerName}. Open on ${peerName} to handle pending approvals.`
                            : `Remote approval permissions changed on ${peerName}. Open Pi Pocket directly on ${peerName} to handle pending approvals.`,
                    );
                } else {
                    setApprovalNotice(
                        `That approval is no longer pending — it may have been answered on ${peerName}, cancelled, or the peer restarted.`,
                    );
                }

                if (code !== "SCOPE_FORBIDDEN" && status !== 403) {
                    void loadApprovals();
                }

                void refreshPeerSessions({ force: true });
            } else {
                setApprovalsError(err instanceof Error ? err.message : String(err));
            }
        } finally {
            if (mountedRef.current) {
                setDecidingChallenge(null);
            }
        }
    }

    async function executeKeyedMutation(op, label, payload, runner, onSuccess) {
        setMutating(op);
        setMutationError("");

        try {
            const result = await runner(payload);

            if (!mountedRef.current) {
                return;
            }

            setPendingReconcile(null);

            if (result?.status === "replayed" || result?.status === "recovered") {
                notify("info", `${label} reconciled (${result.status}, no duplicate).`);
            }

            onSuccess?.(result);

            void (async () => {
                await loadEntries({ after: nextAfterRef.current, append: true });

                if (mountedRef.current) {
                    await refreshPeerSessions({ force: true });
                }
            })();
        } catch (err) {
            if (!mountedRef.current) {
                return;
            }

            const msg = err instanceof Error ? err.message : String(err);

            if (isAmbiguousPeerMutationError(err)) {
                setPendingReconcile({ op, label, payload, errorMessage: msg });
                setMutationError("");
            } else {
                setPendingReconcile(null);
                setMutationError(msg);
            }
        } finally {
            if (mountedRef.current) {
                setMutating(null);
            }
        }
    }

    function handleSendMessage(event, explicitMode) {
        event?.preventDefault?.();

        if (mutating !== null || pendingReconcile !== null || !actions.canMessage) {
            return;
        }

        const text = draft.trim();

        if (text === "") {
            return;
        }

        const mode = explicitMode ?? sendMode;
        const payload = {
            operationKey: makeOperationKey(),
            text,
            mode,
        };

        void executeKeyedMutation(
            "message",
            mode === "steer" ? "Steer message" : "Message",
            payload,
            (body) => peersApi.sendMessage(linkId, sessionId, body),
            () => {
                setDraft("");
            },
        );
    }

    function handleStop() {
        if (mutating !== null || pendingReconcile !== null || !actions.canStop) {
            return;
        }

        const payload = { operationKey: makeOperationKey() };

        void executeKeyedMutation(
            "stop",
            "Stop request",
            payload,
            (body) => peersApi.stopSession(linkId, sessionId, body),
            (res) => {
                notify(
                    "info",
                    res?.stopped ? `Stopped run on ${peerName}.` : `Stop delivered to ${peerName}.`,
                );
            },
        );
    }

    function handleArchiveToggle() {
        if (mutating !== null || pendingReconcile !== null || !actions.canArchive) {
            return;
        }

        const nextArchived = !isArchived;
        const payload = { operationKey: makeOperationKey(), archived: nextArchived };

        void executeKeyedMutation(
            "archive",
            nextArchived ? "Archive request" : "Unarchive request",
            payload,
            (body) => peersApi.archiveSession(linkId, sessionId, body),
            () => {
                notify(
                    "info",
                    nextArchived
                        ? `Archived session on ${peerName}.`
                        : `Unarchived session on ${peerName}.`,
                );
            },
        );
    }

    function handleRetryPending() {
        if (pendingReconcile === null || mutating !== null) {
            return;
        }

        const { op, label, payload } = pendingReconcile;

        if (op === "message") {
            void executeKeyedMutation(
                op,
                label,
                payload,
                (body) => peersApi.sendMessage(linkId, sessionId, body),
                () => setDraft(""),
            );
        } else if (op === "stop") {
            void executeKeyedMutation(
                op,
                label,
                payload,
                (body) => peersApi.stopSession(linkId, sessionId, body),
                () => notify("info", `Stop reconciled on ${peerName}.`),
            );
        } else if (op === "archive") {
            void executeKeyedMutation(
                op,
                label,
                payload,
                (body) => peersApi.archiveSession(linkId, sessionId, body),
                () => notify("info", `${label} reconciled on ${peerName}.`),
            );
        }
    }

    async function handleProbeRecovery() {
        setMutating("probe");

        try {
            const res = await peersApi.probeOutgoing(linkId);

            if (res.ok) {
                notify("info", `Verified ${peerName}.`);
                void refreshPeerSessions({ force: true });
                void loadEntries({ after: 0, append: false });
            } else {
                setLoadError(res.message || "Peer probe did not succeed.");
            }
        } catch (err) {
            setLoadError(err instanceof Error ? err.message : String(err));
        } finally {
            setMutating(null);
        }
    }

    return html`<section
        class="peer-session-view"
        data-part="peer-session-view"
        aria-label=${`Relayed session on ${peerName}`}
    >
        <header class="topbar peer-topbar">
            <button
                type="button"
                class="icon-button peer-back-btn"
                aria-label="Back to sessions"
                title="Back"
                onClick=${closePeerSession}
            >
                <${Icon} name="back" size=${22} />
            </button>
            <div class="title peer-title-box">
                <span class="title-main peer-title-main">${title}</span>
                <span class="title-sub peer-title-sub">
                    <span class="peer-pill kind-peer">Peer: ${peerName}</span>
                    <span class=${`peer-pill state-${storeSession?.status ?? "idle"}`}>
                        ${statusText}
                    </span>
                    ${
                        isSandboxed &&
                        html`<span class="peer-pill state-ready" data-peer-sandboxed="true">
                            Sandbox only
                        </span>`
                    }
                    ${
                        storeSession?.model &&
                        html`<span class="mono small muted">${storeSession.model}</span>`
                    }
                    ${
                        storeSession?.worktreeBranch &&
                        html`<span
                            class="peer-pill mono small"
                            data-peer-worktree-branch=${storeSession.worktreeBranch}
                        >
                            ⎇ ${storeSession.worktreeBranch}
                        </span>`
                    }
                    <span class="small muted">
                        · ${liveState === "live" ? "Live" : liveState === "offline" ? "Reconnecting" : "Connecting"}
                    </span>
                </span>
            </div>
            <div class="peer-topbar-actions">
                ${
                    openHref !== null &&
                    html`<a
                        class="button small"
                        href=${openHref}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        Open on ${peerName}
                    </a>`
                }
                ${
                    actions.canArchive &&
                    html`<button
                        type="button"
                        class="button small ghost"
                        disabled=${mutating !== null || pendingReconcile !== null}
                        onClick=${handleArchiveToggle}
                    >
                        ${isArchived ? "Unarchive" : "Archive"}
                    </button>`
                }
                <button
                    type="button"
                    class="button small ghost"
                    disabled=${loading}
                    onClick=${() =>
                        void (async () => {
                            await loadEntries({ after: 0, append: false });

                            if (
                                mountedRef.current &&
                                canApproveRef.current &&
                                ownOriginRef.current
                            ) {
                                await loadApprovals({ allowApprove: true });
                            }
                        })()}
                >
                    Refresh
                </button>
            </div>
        </header>
        <div class="peer-session-banner small muted">
            <span>
                ${
                    effectiveCanApprove
                        ? html`Relayed plain-text view from <strong>${peerName}</strong>. Files,
                          Changes, uploads, HTML previews, and artifacts are disabled here.
                          Explicit Lancet Guard approvals for this link's own sessions are enabled`
                        : html`Relayed plain-text view from <strong>${peerName}</strong>. Files,
                          Changes, uploads, HTML previews, artifacts, and approval answering are
                          disabled here`
                }${
                    openHref !== null
                        ? html` — use <strong>Open on ${peerName}</strong> for full local controls.`
                        : html` — open Pi Pocket directly on <strong>${peerName}</strong> for full${" "}
                          local controls.`
                }
            </span>
        </div>
        ${
            approvalNotice !== "" &&
            html`<div
                class="peer-approval-notice peer-approval-status"
                data-part="peer-approval-notice"
                role="status"
            >
                <span class="small">${approvalNotice}</span>
                <button
                    type="button"
                    class="button small ghost"
                    onClick=${() => setApprovalNotice("")}
                >
                    Dismiss
                </button>
            </div>`
        }
        ${
            approvalsError !== "" &&
            html`<div
                class="peer-error-banner small"
                data-part="peer-approval-error"
                role="alert"
            >
                <span>Approval relay error: ${approvalsError}</span>
                <button
                    type="button"
                    class="button small"
                    onClick=${() => void loadApprovals()}
                >
                    Refresh approvals
                </button>
            </div>`
        }
        ${
            effectiveCanApprove &&
            approvals.length > 0 &&
            html`<div class="peer-approval-stack" data-part="peer-approval-stack">
                ${approvals.map(
                    (item, index) => html`<${PeerApprovalCard}
                        key=${item.displayable ? item.challenge : `local:${item.sessionId}:${item.createdAt}:${index}`}
                        item=${item}
                        peerName=${peerName}
                        fallbackHref=${openHref}
                        deciding=${decidingChallenge}
                        onDecide=${handleApprovalDecision}
                    />`,
                )}
            </div>`
        }
        ${
            waitingApproval &&
            (!effectiveCanApprove || approvals.length === 0) &&
            html`<div class="peer-approval-notice" data-part="peer-approval-fallback" role="status">
                <div>
                    <strong>Waiting for approval on ${peerName}.</strong>
                    <span class="small">
                        ${" "}${
                            !linkCanApprove
                                ? openHref !== null
                                    ? `Remote approval is not granted for this peer link. Open on ${peerName} to review and answer it there.`
                                    : `Remote approval is not granted for this peer link. Open Pi Pocket directly on ${peerName} to review and answer it there.`
                                : !isOwnOrigin
                                  ? openHref !== null
                                      ? `Remote approval applies only to sessions started by this peer link. Open on ${peerName} to review and answer it there.`
                                      : `Remote approval applies only to sessions started by this peer link. Open Pi Pocket directly on ${peerName} to review and answer it there.`
                                  : openHref !== null
                                    ? `Open on ${peerName} to review and answer it directly.`
                                    : `Open Pi Pocket directly on ${peerName} to review and answer it.`
                        }
                    </span>
                </div>
                ${
                    openHref !== null &&
                    html`<a
                        class="button small primary"
                        href=${openHref}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        Open on ${peerName}
                    </a>`
                }
            </div>`
        }
        ${
            storeSession?.failure &&
            html`<div class="peer-error-banner small" role="alert">
                <strong>Run failed:</strong> ${storeSession.failure}
            </div>`
        }
        ${
            removedNotice &&
            html`<div class="peer-error-banner small" role="status">
                This session is no longer visible through this peer link.
            </div>`
        }
        ${
            group &&
            !group.ok &&
            group.status &&
            group.status.state !== "ready" &&
            html`<div class="peer-error-banner small" role="status">
                <span>
                    ${peerName} status: <strong>${peerStateLabel(group.status.state)}</strong>
                    ${group.error?.message ? ` — ${group.error.message}` : ""}
                </span>
                <button
                    type="button"
                    class="button small"
                    disabled=${mutating !== null}
                    onClick=${() => void handleProbeRecovery()}
                >
                    Probe
                </button>
                <button
                    type="button"
                    class="button small ghost"
                    onClick=${() => openSheet({ type: "machines" })}
                >
                    Machines
                </button>
            </div>`
        }
        <div class="peer-transcript" role="log" aria-live="polite">
            ${
                loading
                    ? html`<${Loader} label="Loading relayed transcript" />`
                    : loadError !== ""
                      ? html`<div class="peer-load-error">
                            <div class="error-box">${loadError}</div>
                            <div class="peer-actions-row">
                                <button
                                    type="button"
                                    class="button primary"
                                    onClick=${() =>
                                        void (async () => {
                                            await loadEntries({ after: 0, append: false });

                                            if (
                                                mountedRef.current &&
                                                canApproveRef.current &&
                                                ownOriginRef.current
                                            ) {
                                                await loadApprovals({ allowApprove: true });
                                            }
                                        })()}
                                >
                                    Retry
                                </button>
                                ${
                                    (loadErrorCode === "PROBE_REQUIRED" ||
                                        loadErrorCode === "AWAITING_PEER_CONFIRMATION") &&
                                    html`<button
                                        type="button"
                                        class="button"
                                        disabled=${mutating !== null}
                                        onClick=${() => void handleProbeRecovery()}
                                    >
                                        Probe ${peerName}
                                    </button>`
                                }
                            </div>
                        </div>`
                      : entries.length === 0
                        ? html`<p class="muted small peer-empty-note">
                              No relayed transcript entries yet.
                          </p>`
                        : html`<div class="peer-entry-list">
                              ${entries.map(
                                  (entry) => html`<${PlainEntry} key=${entry.id} entry=${entry} />`,
                              )}
                          </div>`
            }
            ${
                hasMore &&
                html`<div class="peer-load-more">
                    <button
                        type="button"
                        class="button"
                        disabled=${loadingMore}
                        onClick=${() => void loadEntries({ after: nextAfter, append: true })}
                    >
                        ${loadingMore ? "Loading more…" : "Load more entries"}
                    </button>
                </div>`
            }
        </div>
        <footer class="peer-drive-bar">
            ${
                pendingReconcile !== null &&
                html`<div class="peer-reconcile-box" role="alert">
                    <div class="peer-reconcile-title">
                        <${Icon} name="shield" size=${15} />
                        <span>${pendingReconcile.label} outcome uncertain</span>
                    </div>
                    <p class="small">
                        ${pendingReconcile.errorMessage} Retry with the exact same operation key so
                        ${" "}${peerName} will not duplicate this action, or discard it.
                    </p>
                    <div class="peer-actions-row">
                        <button
                            type="button"
                            class="button primary"
                            disabled=${mutating !== null}
                            onClick=${handleRetryPending}
                        >
                            ${mutating !== null ? "Retrying…" : "Retry same request"}
                        </button>
                        <button
                            type="button"
                            class="button"
                            disabled=${mutating !== null}
                            onClick=${() => setPendingReconcile(null)}
                        >
                            Discard
                        </button>
                    </div>
                </div>`
            }
            ${mutationError !== "" && html`<div class="error-box">${mutationError}</div>`}
            ${
                actions.canMessage || actions.canStop
                    ? html`<form class="peer-composer" onSubmit=${handleSendMessage} novalidate>
                          ${
                              actions.canMessage &&
                              html`<textarea
                                  class="peer-textarea peer-composer-input"
                                  rows="2"
                                  placeholder=${`Message ${peerName} (plain text only, no uploads)…`}
                                  value=${draft}
                                  disabled=${mutating !== null || pendingReconcile !== null}
                                  onInput=${(event) => setDraft(event.currentTarget.value)}
                                  onKeyDown=${(event) => {
                                      if (
                                          event.key === "Enter" &&
                                          !event.shiftKey &&
                                          !event.isComposing
                                      ) {
                                          event.preventDefault();
                                          handleSendMessage(event);
                                      }
                                  }}
                              ></textarea>`
                          }
                          <div class="peer-composer-controls">
                              ${
                                  actions.canMessage &&
                                  html`<div class="peer-mode-group" role="group" aria-label="Delivery mode">
                                      <button
                                          type="button"
                                          class=${`button small ${sendMode === "followUp" ? "primary" : "ghost"}`}
                                          aria-pressed=${sendMode === "followUp"}
                                          disabled=${mutating !== null || pendingReconcile !== null}
                                          onClick=${() => setSendMode("followUp")}
                                      >
                                          Follow up
                                      </button>
                                      <button
                                          type="button"
                                          class=${`button small ${sendMode === "steer" ? "primary" : "ghost"}`}
                                          aria-pressed=${sendMode === "steer"}
                                          disabled=${mutating !== null || pendingReconcile !== null}
                                          onClick=${() => setSendMode("steer")}
                                      >
                                          Steer
                                      </button>
                                  </div>
                                  <button
                                      type="submit"
                                      class="button primary"
                                      disabled=${
                                          mutating !== null ||
                                          pendingReconcile !== null ||
                                          draft.trim() === ""
                                      }
                                  >
                                      ${
                                          mutating === "message"
                                              ? "Sending…"
                                              : sendMode === "steer"
                                                ? "Steer"
                                                : "Send"
                                      }
                                  </button>`
                              }
                              ${
                                  actions.canStop &&
                                  html`<button
                                      type="button"
                                      class=${`button danger ${isBusy ? "" : "ghost"}`}
                                      title="Stop run on peer (works even past spend or rate caps)"
                                      disabled=${mutating !== null || pendingReconcile !== null}
                                      onClick=${handleStop}
                                  >
                                      ${mutating === "stop" ? "Stopping…" : "Stop"}
                                  </button>`
                              }
                          </div>
                      </form>`
                    : html`<div class="peer-readonly-bar small muted">
                          <span>
                              ${
                                  openHref !== null
                                      ? "Read-only peer access (Watch)."
                                      : `Read-only peer access (Watch). Open Pi Pocket directly on ${peerName} for full controls.`
                              }
                          </span>
                          ${
                              openHref !== null &&
                              html`<a
                                  class="button small"
                                  href=${openHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                              >
                                  Open on ${peerName}
                              </a>`
                          }
                      </div>`
            }
        </footer>
    </section>`;
}
