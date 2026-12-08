// Relayed peer session sections for the session list, Priority tab, and Peek tiles (owner-only).
// Strictly plain-text escaped rendering; never stalls local sessions when a peer is offline or slow.
import { useState } from "preact/hooks";
import {
    allRelayedSessions,
    formatReportStatusLabel,
    openPeerSession,
    peersApi,
    peersRelayActive,
    peerStateLabel,
    refreshPeerSessions,
    safePeerHref,
} from "./peers-store.js";
import { notify, openSheet, store } from "./store.js";
import { html, Icon, timeAgo } from "./ui.js";

function matchesNeedle(session, peerName, needle) {
    if (!needle) {
        return true;
    }

    const hay =
        `${session.title ?? ""} ${peerName ?? ""} ${session.model ?? ""} ${session.step ?? ""}`.toLowerCase();

    return hay.includes(needle);
}

function peerMarkShape(session) {
    if (session.waitingApprovalOnMachine || session.waiting || session.status === "waiting") {
        return { shape: "waiting", label: "Waiting for approval" };
    }

    if (session.status === "failed" || session.failure) {
        return { shape: "failed", label: "Run failed" };
    }

    if (session.busy || session.status === "working") {
        return { shape: "working", label: "Working" };
    }

    if (session.priority === "ready_to_read") {
        return { shape: "fresh", label: "Ready to read" };
    }

    return { shape: "seen", label: "Idle" };
}

/** Count of relayed peer sessions currently in `needs_you` (owner + Peers enabled only). */
export function peerNeedsYouCount(state = store.state) {
    if (!peersRelayActive(state)) {
        return 0;
    }

    let count = 0;

    for (const session of allRelayedSessions(state)) {
        if (!session.archived && session.priority === "needs_you") {
            count += 1;
        }
    }

    return count;
}

/** Relayed peer sessions eligible for Peek tiles (needs_you, working, ready_to_read). */
export function peerPeekSessions(state = store.state) {
    if (!peersRelayActive(state)) {
        return [];
    }

    const rank = { needs_you: 0, working: 1, ready_to_read: 2 };

    return allRelayedSessions(state)
        .filter((session) => !session.archived && session.priority in rank)
        .sort(
            (a, b) =>
                rank[a.priority] - rank[b.priority] || (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
        );
}

function PeerSessionRow({ session, showPeerBadge = true }) {
    const active =
        store.state.peerSession?.linkId === session.linkId &&
        store.state.peerSession?.sessionId === session.id;
    const mark = peerMarkShape(session);
    const openHref = safePeerHref(session.openOnMachine?.url ?? null);
    const title = session.title || `Session #${session.id}`;
    const waiting =
        session.waitingApprovalOnMachine || session.waiting || session.status === "waiting";
    const subParts = [
        waiting
            ? `Waiting for approval on ${session.peerName}`
            : session.failure
              ? session.failure
              : session.step || (session.busy ? "Working" : null),
        session.model,
    ].filter(Boolean);

    return html`<div
        class=${`session-row peer-session-row ${active ? "active" : ""}`}
        data-peer-link=${session.linkId}
        data-peer-session=${session.id}
    >
        <button
            type="button"
            class="peer-row-btn"
            onClick=${() => openPeerSession(session.linkId, session.id)}
        >
            <span class=${`state-mark ${mark.shape}`} title=${mark.label} aria-hidden="true"></span>
            <span class="peer-row-main">
                <span class="peer-row-top">
                    <span class="session-title peer-row-title">${title}</span>
                    ${
                        session.sandboxed === true &&
                        html`<span class="peer-pill state-ready" data-peer-sandboxed="true">
                            Sandbox
                        </span>`
                    }
                    ${
                        showPeerBadge &&
                        html`<span class="peer-pill kind-peer">${session.peerName}</span>`
                    }
                </span>
                ${
                    subParts.length > 0 &&
                    html`<span class=${`peer-row-sub small ${waiting ? "peer-warn-text" : "muted"}`}>
                        ${subParts.join(" · ")}
                    </span>`
                }
            </span>
            <span class="peer-row-time small muted">
                ${session.updatedAt ? timeAgo(session.updatedAt) : ""}
            </span>
        </button>
        ${
            waiting &&
            openHref !== null &&
            html`<a
                class="button small peer-row-open"
                href=${openHref}
                target="_blank"
                rel="noopener noreferrer"
                title=${`Open on ${session.peerName} to answer approval`}
            >
                Open
            </a>`
        }
    </div>`;
}

function ReportedStatusStrip({ linkId, reportReceive }) {
    if (reportReceive?.enabled !== true) {
        return null;
    }

    const latest = reportReceive.latest ?? null;

    return html`<div class="peer-details-box small" data-peer-list-reported=${linkId}>
        <div>
            <strong>Reported status (not live control)</strong>
        </div>
        ${
            latest !== null
                ? html`<div>
                      <span>
                          ${`Session #${latest.sessionId} · ${formatReportStatusLabel(latest.status, latest.outcome, latest.stopBy)}`}
                      </span>
                      <span class="muted">${` · ${timeAgo(latest.receivedAt)}`}</span>
                  </div>`
                : html`<div class="muted">No reports received yet (status unknown)</div>`
        }
    </div>`;
}

/** Per-peer sections shown in Recent / Folders / Archived / Search views of SessionList. */
export function PeerSessionSections({ tab, needle = "", archived = false }) {
    const [probingId, setProbingId] = useState(null);
    const [collapsed, setCollapsed] = useState({});

    if (!peersRelayActive(store.state)) {
        return null;
    }

    const groups = store.state.peersData?.groups ?? [];

    if (groups.length === 0) {
        return null;
    }

    async function handleProbe(linkId) {
        setProbingId(linkId);

        try {
            const res = await peersApi.probeOutgoing(linkId);

            if (res.ok) {
                notify("info", `Verified ${res.link.peerName}.`);
            } else {
                notify("warning", res.message || "Peer probe did not succeed.");
            }

            void refreshPeerSessions({ force: true });
        } catch (err) {
            notify("error", err instanceof Error ? err.message : String(err));
        } finally {
            setProbingId(null);
        }
    }

    if (tab === "priority") {
        const buckets = [
            ["needs_you", "Needs you · Peers"],
            ["working", "Working · Peers"],
            ["ready_to_read", "Ready to read · Peers"],
        ];
        const renderedBuckets = buckets
            .map(([bucket, label]) => {
                const items = [];

                for (const group of groups) {
                    for (const session of group.sessions ?? []) {
                        if (
                            !session.archived &&
                            session.priority === bucket &&
                            matchesNeedle(session, group.peerName, needle)
                        ) {
                            items.push(session);
                        }
                    }
                }

                if (items.length === 0) {
                    return null;
                }

                return html`<section
                    key=${`peer-priority:${bucket}`}
                    class="session-group peer-session-group"
                    data-peer-priority=${bucket}
                >
                    <div class="group-head peer-group-head">
                        <span class="group-label">${label}</span>
                        <span class="group-count muted small">${items.length}</span>
                    </div>
                    <div class="peer-group-rows">
                        ${items.map(
                            (session) => html`<${PeerSessionRow}
                                key=${`${session.linkId}:${session.id}`}
                                session=${session}
                                showPeerBadge=${true}
                            />`,
                        )}
                    </div>
                </section>`;
            })
            .filter(Boolean);

        // Also surface offline / probe-needed peers calmly in Priority without blocking local items.
        const troubledPeers = groups.filter(
            (group) => !group.ok && group.status?.state !== "ready",
        );

        return html`${renderedBuckets}${
            troubledPeers.length > 0 &&
            needle === "" &&
            html`<section class="session-group peer-session-group peer-status-strip">
                <div class="group-head peer-group-head">
                    <span class="group-label">Peers needing attention</span>
                    <button
                        type="button"
                        class="button small ghost"
                        onClick=${() => openSheet({ type: "machines" })}
                    >
                        Machines
                    </button>
                </div>
                ${troubledPeers.map(
                    (group) => html`<div key=${group.linkId}>
                        <div class="peer-offline-row small">
                            <span>
                                <strong>${group.peerName}</strong>
                                <span class=${`peer-pill state-${group.status?.state ?? "offline"}`}>
                                    ${peerStateLabel(group.status?.state)}
                                </span>
                            </span>
                            <button
                                type="button"
                                class="button small"
                                disabled=${probingId === group.linkId}
                                onClick=${() => void handleProbe(group.linkId)}
                            >
                                ${probingId === group.linkId ? "Probing…" : "Probe"}
                            </button>
                        </div>
                        ${
                            group.reportReceive?.enabled === true &&
                            html`<${ReportedStatusStrip}
                                linkId=${group.linkId}
                                reportReceive=${group.reportReceive}
                            />`
                        }
                    </div>`,
                )}
            </section>`
        }`;
    }

    return html`${groups.map((group) => {
        const items = (group.sessions ?? []).filter(
            (session) =>
                Boolean(session.archived) === Boolean(archived) &&
                matchesNeedle(session, group.peerName, needle),
        );

        if (needle !== "" && items.length === 0) {
            return null;
        }

        const state = group.status?.state ?? (group.ok ? "ready" : "offline");
        const isCollapsed = collapsed[group.linkId] === true;
        const canStart = group.ok && group.status?.actions?.canStart === true;
        const isSandboxOnly =
            group.status?.actions?.sandboxOnly === true || group.ceiling?.sandboxOnly === true;
        const sandboxUnavailable =
            isSandboxOnly && group.status?.actions?.sandboxOnlyReady !== true;
        const sandboxDenialReason =
            group.status?.actions?.sandboxDenialReason ||
            "Sandbox-only execution is unavailable on this peer.";

        return html`<section
            key=${`peer:${group.linkId}`}
            class="session-group peer-session-group"
            data-peer-group=${group.linkId}
        >
            <div class="group-head peer-group-head">
                <button
                    type="button"
                    class="peer-group-toggle"
                    aria-expanded=${!isCollapsed}
                    onClick=${() =>
                        setCollapsed((prev) => ({ ...prev, [group.linkId]: !prev[group.linkId] }))}
                >
                    <span class="group-label">${group.peerName}</span>
                    <span class="peer-pill kind-peer">Peer</span>
                    <span class=${`peer-pill state-${state}`}>${peerStateLabel(state)}</span>
                    ${
                        isSandboxOnly &&
                        html`<span
                            class=${`peer-pill ${sandboxUnavailable ? "warn" : "state-ready"}`}
                            data-peer-sandbox-only="true"
                        >
                            Sandbox only
                        </span>`
                    }
                    ${group.ok && html`<span class="group-count muted small">${items.length}</span>`}
                </button>
                <div class="peer-group-actions">
                    ${
                        canStart &&
                        html`<button
                            type="button"
                            class="icon-button peer-mini-btn"
                            title=${`New session on ${group.peerName}`}
                            aria-label=${`New session on ${group.peerName}`}
                            onClick=${() => openSheet({ type: "peer-start", linkId: group.linkId })}
                        >
                            <${Icon} name="plus" size=${15} />
                        </button>`
                    }
                    ${
                        !group.ok &&
                        html`<button
                            type="button"
                            class="button small ghost"
                            disabled=${probingId === group.linkId}
                            onClick=${() => void handleProbe(group.linkId)}
                        >
                            ${probingId === group.linkId ? "Probing…" : "Probe"}
                        </button>`
                    }
                </div>
            </div>
            ${
                !isCollapsed &&
                html`<div class="peer-group-body">
                    ${
                        sandboxUnavailable &&
                        html`<div
                            class="peer-error-inline small"
                            data-peer-sandbox-unavailable="true"
                        >
                            ${sandboxDenialReason}
                        </div>`
                    }
                    ${
                        (!group.ok || state !== "ready") &&
                        group.reportReceive?.enabled === true &&
                        html`<${ReportedStatusStrip}
                            linkId=${group.linkId}
                            reportReceive=${group.reportReceive}
                        />`
                    }
                    ${
                        !group.ok
                            ? html`<div class="peer-offline-note small muted">
                                  <span>
                                      ${
                                          group.error?.message ||
                                          (state === "probe_required"
                                              ? "Probe required before loading sessions."
                                              : state === "awaiting_peer_owner"
                                                ? "Waiting for owner confirmation on peer."
                                                : "Peer is offline or unreachable.")
                                      }
                                  </span>
                              </div>`
                            : items.length === 0
                              ? html`<div class="peer-offline-note small muted">
                                    ${archived ? "No archived sessions." : "No sessions visible."}
                                </div>`
                              : html`<div class="peer-group-rows">
                                    ${items.map(
                                        (session) => html`<${PeerSessionRow}
                                            key=${`${session.linkId}:${session.id}`}
                                            session=${session}
                                            showPeerBadge=${false}
                                        />`,
                                    )}
                                </div>`
                    }
                </div>`
            }
        </section>`;
    })}`;
}

/** Relayed peer peek tiles rendered beside local peek tiles in PeekColumn and PeekStrip. */
export function PeerPeekTiles({ compact = false }) {
    const items = peerPeekSessions(store.state);

    if (items.length === 0) {
        return null;
    }

    return html`${items.map((session) => {
        const waiting =
            session.waitingApprovalOnMachine || session.waiting || session.status === "waiting";
        const status = waiting
            ? "waiting"
            : session.busy || session.status === "working"
              ? "working"
              : session.priority === "ready_to_read"
                ? "done"
                : "idle";
        const shape = waiting
            ? "waiting"
            : status === "working"
              ? "working"
              : status === "done"
                ? "fresh"
                : "seen";
        const openHref = safePeerHref(session.openOnMachine?.url ?? null);
        const title = session.title || `Session #${session.id}`;
        const label = waiting
            ? `waiting on ${session.peerName}`
            : session.failure
              ? "failed"
              : status === "working"
                ? "working"
                : "ready";

        return html`<div
            key=${`peer-peek:${session.linkId}:${session.id}`}
            class=${`peek peer-peek ${status}`}
            data-part="peek-tile"
            data-peer-peek=${`${session.linkId}:${session.id}`}
            data-state=${status}
        >
            <button
                type="button"
                class="peek-head"
                title=${`Open ${title} on ${session.peerName}`}
                onClick=${() => openPeerSession(session.linkId, session.id)}
            >
                <span class="peek-name">
                    <span class=${`state-mark ${shape}`} aria-hidden="true"></span>
                    <span class="peek-title">${title}</span>
                    ${
                        session.sandboxed === true &&
                        html`<span class="peer-pill state-ready" data-peer-sandboxed="true">
                            Sandbox
                        </span>`
                    }
                </span>
                <span class="peek-cwd">
                    <span class="peer-pill kind-peer">${session.peerName}</span>
                </span>
            </button>
            <div
                class="peek-lines"
                onClick=${() => openPeerSession(session.linkId, session.id)}
            >
                <div class=${`peek-line ${waiting ? "err" : "faint"}`}>
                    <span class="peek-mark">${waiting ? "!" : "›"}</span>
                    <span class="peek-text">
                        ${
                            waiting
                                ? `Waiting for approval on ${session.peerName}`
                                : session.failure
                                  ? session.failure
                                  : session.step ||
                                    (compact ? label : `Relayed from ${session.peerName}`)
                        }
                    </span>
                </div>
            </div>
            <div class="peek-foot">
                <span class="peek-status">${label}</span>
                ${
                    waiting &&
                    openHref !== null &&
                    html`<a
                        class="button small"
                        href=${openHref}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        Open
                    </a>`
                }
            </div>
        </div>`;
    })}`;
}
