// Unified owner-only Machines sheet:
// - Paired Pi Pockets (P1 Peers, core — always accessible independently of the SSH module)
// - SSH machines and Other Pi Pockets bookmarks (when the optional Remote machines extension is on)
// Keeps the normal pairing and daily-use view minimal and plain-spoken, with optional policy and
// diagnostic controls tucked cleanly under Details / Tools & advanced.
import { useEffect, useRef, useState } from "preact/hooks";
import { useBack } from "../back.js";
import { ExtensionSheetBody, hasExtensionSheet } from "../extension-ui.js";
import { onPageVisibility, pageVisible } from "../host.js";
import {
    classifyAutoProbeError,
    classifyAutoProbeResult,
    detectTunnelLabel,
    formatPeerGrantCardLine,
    formatPeerGrantSummary,
    formatReportStatusLabel,
    formatTunnelWarning,
    formatUsd,
    isOwner,
    PEER_AUTO_PROBE_DEADLINE_MS,
    PEER_AUTO_PROBE_MAX_ATTEMPTS,
    PEER_AUTO_PROBE_MAX_TRANSIENT_ERRORS,
    PEER_AUTO_PROBE_PENDING_DELAYS_MS,
    PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS,
    peersApi,
    peerStateLabel,
    refreshPeerSessions,
    safePeerHref,
    setPeerGroupReportReceive,
} from "../peers-store.js";
import { closeSheet, notify, openSheet, store } from "../store.js";
import { copyText, formatWhen, html, Icon, Loader, Sheet, timeAgo } from "../ui.js";
import {
    PeerAuditView,
    PeerConnectView,
    PeerEndpointView,
    PeerFoldersView,
    PeerLimitsView,
    PeerNarrowView,
    PeerOfferView,
} from "./peers-forms.js";

function scopeSummary(ceiling) {
    if (!ceiling) {
        return "none";
    }

    const scopes = Array.isArray(ceiling.scopes) ? ceiling.scopes : [];
    const reach = ceiling.reach === "all" ? "all ordinary sessions" : "own sessions only";
    const agents = ceiling.allowAgents === true ? "agents allowed" : "people only";
    const mode = ceiling.sandboxOnly === true ? " · sandbox only" : "";
    const transfer =
        ceiling.sandboxOnly !== true && ceiling.allowTransfer === true
            ? ceiling.allowWorktree === true
                ? " · Session move + Git"
                : " · Session move"
            : "";

    return `${scopes.join(", ") || "none"} · ${reach} · ${agents}${mode}${transfer}`;
}

function describeAgentScopes(ceiling) {
    const scopes = Array.isArray(ceiling?.scopes) ? ceiling.scopes : [];
    const workerOps = [];

    if (scopes.includes("start")) {
        workerOps.push("started");
    }

    if (scopes.includes("message")) {
        workerOps.push("messaged");
    }

    if (scopes.includes("stop")) {
        workerOps.push("stopped", "archived");
    }

    if (workerOps.length > 0) {
        return `own workers can be ${workerOps.join(", ")} as scoped`;
    }

    return "list/read only as scoped (no worker mutations granted)";
}

function capSummary(ceiling) {
    if (!ceiling) {
        return "";
    }

    const parts = [];

    if (ceiling.maxSpendUsd !== null && ceiling.maxSpendUsd !== undefined) {
        parts.push(`cap ${formatUsd(ceiling.maxSpendUsd)}`);
    }

    if (ceiling.maxRunningSessions !== null && ceiling.maxRunningSessions !== undefined) {
        parts.push(`max ${ceiling.maxRunningSessions} running`);
    }

    if (ceiling.maxStartsPerHour !== null && ceiling.maxStartsPerHour !== undefined) {
        parts.push(`${ceiling.maxStartsPerHour} starts/hr`);
    }

    if (ceiling.maxMessagesPerHour !== null && ceiling.maxMessagesPerHour !== undefined) {
        parts.push(`${ceiling.maxMessagesPerHour} msgs/hr`);
    }

    return parts.length > 0 ? parts.join(" · ") : "No limit";
}

function formatRunningUsage(spend) {
    return spend.maxRunningSessions === null || spend.maxRunningSessions === undefined
        ? `${spend.runningSessions} running`
        : `${spend.runningSessions}/${spend.maxRunningSessions} running`;
}

function OutgoingPeerCard({
    link,
    status,
    observedSpend,
    spendState,
    reportReceive,
    onRefreshSpend,
    onProbe,
    onUpdateAddress,
    onToggleAgents,
    onToggleReceiveReports,
    onUnlink,
    onStartSession,
    busyKey,
}) {
    const [confirmUnlink, setConfirmUnlink] = useState(false);
    const [showDetails, setShowDetails] = useState(false);

    const state =
        status?.state ??
        (link.confirmation === "confirmed" ? "probe_required" : "awaiting_peer_owner");
    const isPairingDeclined =
        state === "rejected" && status?.lastError?.code === "PAIRING_REJECTED";
    const stateText = isPairingDeclined ? "Declined" : peerStateLabel(state);
    const isDirectTailnet = link.transportMode === "tailnet-pin";
    const openHref =
        isDirectTailnet || status?.openOnMachine?.available === false
            ? null
            : safePeerHref(status?.openOnMachine?.url ?? link.endpoint);
    const isBusy = busyKey !== null;
    const canStart = state === "ready" && status?.actions?.canStart === true;
    const ceiling = link.ceiling;
    const spend = observedSpend ?? status?.observedSpend ?? null;
    const isSandboxOnly = status?.actions?.sandboxOnly === true || ceiling?.sandboxOnly === true;
    const sandboxReady = status?.actions?.sandboxOnlyReady === true;
    const sandboxDenialReason =
        status?.actions?.sandboxDenialReason ||
        "Sandbox-only execution is unavailable on this peer.";
    const receiveEnabled = reportReceive?.enabled === true;
    const latestReport = reportReceive?.latest ?? null;
    const reportedSessions = Array.isArray(reportReceive?.sessions) ? reportReceive.sessions : [];

    return html`<li class="peer-card setting" data-peer-link=${link.linkId}>
        <div class="peer-card-head">
            <div class="peer-card-title">
                <span class="peer-name">${link.peerName}</span>
                <span class="peer-pill kind-peer">Paired peer</span>
                <span class=${`peer-pill state-${state}`}>${stateText}</span>
                ${
                    isDirectTailnet &&
                    html`<span
                        class="peer-pill"
                        data-peer-direct-tailnet="true"
                        title="Peer-only encrypted Tailscale connection (does not expose the web app)"
                    >
                        Direct Tailscale
                    </span>`
                }
                ${
                    isSandboxOnly &&
                    html`<span
                        class=${`peer-pill ${sandboxReady ? "state-ready" : "warn"}`}
                        data-peer-sandbox-only="true"
                    >
                        Sandbox only
                    </span>`
                }
                ${
                    link.tlsTerminatingTunnel &&
                    html`<span class="peer-pill warn" title=${status?.tunnelWarning ?? ""}>
                        TLS tunnel: ${link.tlsTerminatingTunnel}
                    </span>`
                }
            </div>
            <div class="mono muted small peer-endpoint">${link.endpoint}</div>
        </div>
        <div class="peer-meta-grid small">
            <div>
                ${formatPeerGrantCardLine(ceiling, { agentsEnabled: link.agentsEnabled === true })}
            </div>
            ${
                isDirectTailnet &&
                html`<div class="muted" data-peer-direct-tailnet-note="true">
                    Peer-only encrypted Tailscale connection (web app not exposed at this address).
                </div>`
            }
            ${
                isSandboxOnly &&
                !sandboxReady &&
                html`<div class="peer-error-inline small" data-peer-sandbox-unavailable="true">
                    Sandbox-only unavailable: ${sandboxDenialReason}
                </div>`
            }
            ${
                !isSandboxOnly &&
                ceiling.allowWorktree === true &&
                html`<div>
                    <span class="muted">Git worktrees: </span>
                    <span>
                        ${
                            status?.actions?.canWorktree === true
                                ? "Allowed for pinned git repository roots"
                                : "Granted by ceiling (unavailable or not verified)"
                        }
                    </span>
                </div>`
            }
            ${
                !isSandboxOnly &&
                ceiling.allowTransfer === true &&
                html`<div>
                    <span class="muted">Session move: </span>
                    <span
                        data-peer-transfer-status=${
                            status?.actions?.canTransferGit === true
                                ? "git"
                                : status?.actions?.canTransfer === true
                                  ? "enabled"
                                  : "granted"
                        }
                    >
                        ${
                            status?.actions?.canTransferGit === true
                                ? "Session move + Git (owner-only; worktree-isolated)"
                                : status?.actions?.canTransfer === true
                                  ? "Session move (owner-only; conversation only)"
                                  : "Granted by ceiling (unavailable or not verified)"
                        }
                    </span>
                </div>`
            }
            ${
                ceiling.scopes?.includes("approve") &&
                html`<div>
                    <span class="muted">Remote approvals: </span>
                    <span>Owner relay enabled (own peer-started sessions only)</span>
                </div>`
            }
            ${
                (state === "ready" || spend !== null) &&
                html`<div class="peer-spend-line">
                    <span class="muted">Observed spend: </span>
                    ${
                        spend !== null
                            ? html`<strong>${formatUsd(spend.observedSpendUsd)}</strong>
                                  <span class="muted">
                                      ${` · ${formatRunningUsage(spend)}`}
                                  </span>`
                            : spendState === "loading"
                              ? html`<span class="muted">Checking…</span>`
                              : spendState === "unsupported"
                                ? html`<span class="muted">Unavailable</span>`
                                : html`<span class="muted">Not verified yet</span>`
                    }
                </div>`
            }
            ${
                isPairingDeclined
                    ? html`<div
                          class="peer-error-inline small"
                          role="alert"
                          data-peer-pairing-declined=${link.linkId}
                      >
                          ${status.lastError.message} No sessions can be started.
                      </div>`
                    : status?.lastError &&
                      html`<div class="peer-error-inline small">
                          Last error (${status.lastError.code}): ${status.lastError.message}
                      </div>`
            }
            ${
                status?.tunnelWarning &&
                html`<div class="peer-warn-inline small">${status.tunnelWarning}</div>`
            }
        </div>
        ${
            receiveEnabled &&
            html`<div class="peer-details-box small" data-peer-reported-status=${link.linkId}>
                <div class="peer-card-title">
                    <strong>Reported status (not live control)</strong>
                </div>
                ${
                    latestReport === null
                        ? html`<div class="muted">
                              Waiting for reports (status unknown until peer reports)
                          </div>`
                        : html`<div>
                              <span>
                                  ${`Session #${latestReport.sessionId} · ${formatReportStatusLabel(latestReport.status, latestReport.outcome, latestReport.stopBy)}`}
                              </span>
                              ${
                                  typeof latestReport.activeRuns === "number" &&
                                  html`<span class="muted">
                                      ${` · ${latestReport.activeRuns} active ${latestReport.activeRuns === 1 ? "run" : "runs"}`}
                                  </span>`
                              }
                              <span class="muted" title=${formatWhen(latestReport.receivedAt)}>
                                  ${` · received ${timeAgo(latestReport.receivedAt)}`}
                              </span>
                          </div>`
                }
                ${
                    reportedSessions.length > 0 &&
                    html`<ul class="peer-mini-list">
                        ${reportedSessions.map(
                            (item) => html`<li
                                key=${`${item.sessionId}:${item.reportId}`}
                                class="peer-mini-row"
                                data-peer-reported-session=${item.sessionId}
                            >
                                <span>
                                    ${`Session #${item.sessionId} · ${formatReportStatusLabel(item.status, item.outcome, item.stopBy)}`}
                                </span>
                                <span class="muted" title=${formatWhen(item.receivedAt)}>
                                    ${timeAgo(item.receivedAt)}
                                </span>
                            </li>`,
                        )}
                    </ul>`
                }
            </div>`
        }
        ${
            showDetails &&
            html`<div class="peer-details-box small" data-peer-card-details=${link.linkId}>
                ${
                    isDirectTailnet &&
                    html`<div>
                        <span class="muted">Connection: </span>
                        <span>Direct Tailscale (peer-only TLS; web app not exposed)</span>
                    </div>`
                }
                <div>
                    <span class="muted">Permissions: </span>
                    <span>${scopeSummary(ceiling)}</span>
                </div>
                <div>
                    <span class="muted">Limits: </span>
                    <span>${capSummary(ceiling)}</span>
                </div>
                <div>
                    <span class="muted">Folders: </span>
                    <span>
                        ${
                            isSandboxOnly
                                ? "None (sandbox-only)"
                                : ceiling.folders.length > 0
                                  ? ceiling.folders.join(", ")
                                  : "none"
                        }
                    </span>
                </div>
                <div>
                    <span class="muted">Allowed models: </span>
                    <span class="mono">
                        ${ceiling.models.length > 0 ? ceiling.models.join(", ") : "none"}
                    </span>
                </div>
                <div>
                    <span class="muted">Pinned fingerprint: </span>
                    <span class="mono peer-fp-inline">${link.fingerprint}</span>
                </div>
                <div>
                    <span class="muted">Last used: </span>
                    <span title=${formatWhen(link.lastUsedAt)}>${timeAgo(link.lastUsedAt)}</span>
                    ${
                        status?.lastReachableAt &&
                        html`<span class="muted"> · Last reachable: </span>
                            <span title=${formatWhen(status.lastReachableAt)}>
                                ${timeAgo(status.lastReachableAt)}
                            </span>`
                    }
                </div>
                <div class="peer-agent-switch">
                    <label class="peer-check-row">
                        <input
                            type="checkbox"
                            checked=${ceiling.allowAgents === true && link.agentsEnabled === true}
                            disabled=${isBusy || ceiling.allowAgents !== true}
                            onChange=${(event) =>
                                onToggleAgents(link.linkId, event.currentTarget.checked)}
                        />
                        <span class="small">
                            Agents may use ${link.peerName}
                            ${
                                busyKey === `agents:${link.linkId}`
                                    ? " (saving…)"
                                    : ceiling.allowAgents !== true
                                      ? " (disabled by peer)"
                                      : ""
                            }
                        </span>
                    </label>
                    <div class="muted small">
                        ${
                            ceiling.allowAgents === true
                                ? `Your PiP and local Team leads may use ${link.peerName} (${describeAgentScopes(ceiling)}); ordinary in-reach reads require an eligible owner-only source (shared leads cannot read unrelated sessions), and agents never approve Lancet Guard requests.`
                                : `${link.peerName} only permits people on this link.`
                        }
                    </div>
                </div>
                <div class="peer-agent-switch">
                    <label class="peer-check-row">
                        <input
                            type="checkbox"
                            data-peer-receive-reports-toggle=${link.linkId}
                            checked=${receiveEnabled}
                            disabled=${isBusy}
                            onChange=${(event) =>
                                onToggleReceiveReports(link.linkId, event.currentTarget.checked)}
                        />
                        <span class="small">
                            ${`Receive status reports${busyKey === `receiveReports:${link.linkId}` ? " (saving…)" : ""}`}
                        </span>
                    </label>
                    <div class="muted small">
                        ${`Local opt-in (off by default; does not dial ${link.peerName}). Accepts signed enum-only status reports if ${link.peerName}'s owner also enables sending.`}
                    </div>
                </div>
                <div class="peer-actions-row">
                    ${
                        state === "ready" &&
                        html`<button
                            type="button"
                            class="button small"
                            disabled=${isBusy || spendState === "loading"}
                            onClick=${() => onRefreshSpend(link.linkId)}
                        >
                            Refresh spend
                        </button>`
                    }
                    <button
                        type="button"
                        class="button small"
                        disabled=${isBusy}
                        onClick=${() => onProbe(link.linkId)}
                    >
                        ${busyKey === `probe:${link.linkId}` ? "Checking…" : "Check connection"}
                    </button>
                    <button
                        type="button"
                        class="button small"
                        disabled=${isBusy}
                        onClick=${() => onUpdateAddress(link)}
                    >
                        Update address
                    </button>
                    ${
                        confirmUnlink
                            ? html`<button
                                      type="button"
                                      class="button small danger"
                                      disabled=${isBusy}
                                      onClick=${() => onUnlink(link.linkId)}
                                  >
                                      ${
                                          busyKey === `unlink:${link.linkId}`
                                              ? "Unlinking…"
                                              : "Confirm unlink"
                                      }
                                  </button>
                                  <button
                                      type="button"
                                      class="button small"
                                      disabled=${isBusy}
                                      onClick=${() => setConfirmUnlink(false)}
                                  >
                                      Cancel
                                  </button>`
                            : html`<button
                                  type="button"
                                  class="button small danger ghost"
                                  disabled=${isBusy}
                                  onClick=${() => setConfirmUnlink(true)}
                              >
                                  Unlink
                              </button>`
                    }
                </div>
            </div>`
        }
        <div class="peer-actions-row">
            ${
                canStart &&
                html`<button
                    type="button"
                    class="button primary"
                    disabled=${isBusy}
                    onClick=${() => onStartSession(link.linkId)}
                >
                    Start session
                </button>`
            }
            ${
                isPairingDeclined &&
                html`<button
                    type="button"
                    class="button danger"
                    disabled=${isBusy}
                    onClick=${() => onUnlink(link.linkId)}
                >
                    ${busyKey === `unlink:${link.linkId}` ? "Removing…" : "Remove link"}
                </button>`
            }
            ${
                state !== "ready" &&
                !isPairingDeclined &&
                html`<button
                    type="button"
                    class="button primary"
                    disabled=${isBusy}
                    onClick=${() => onProbe(link.linkId)}
                >
                    ${busyKey === `probe:${link.linkId}` ? "Checking…" : "Check connection"}
                </button>`
            }
            ${
                openHref !== null &&
                html`<a
                    class="button"
                    href=${openHref}
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    Open on ${link.peerName}
                </a>`
            }
            <button
                type="button"
                class="button ghost"
                data-peer-details-toggle=${link.linkId}
                onClick=${() => setShowDetails((prev) => !prev)}
            >
                ${showDetails ? "Hide details" : "Details"}
            </button>
        </div>
    </li>`;
}

function IncomingPeerCard({
    link,
    reportSend,
    onSaveSendReports,
    onEditLimits,
    onNarrow,
    onRevoke,
    busyKey,
}) {
    const [confirmRevoke, setConfirmRevoke] = useState(false);
    const [stopRuns, setStopRuns] = useState(true);
    const [showDetails, setShowDetails] = useState(false);
    const [reportEndpoint, setReportEndpoint] = useState(reportSend?.endpoint ?? "");
    const [allowReportTunnel, setAllowReportTunnel] = useState(
        Boolean(reportSend?.allowTlsTerminatingTunnel),
    );

    useEffect(() => {
        if (typeof reportSend?.endpoint === "string" && reportSend.endpoint !== "") {
            setReportEndpoint(reportSend.endpoint);
        }

        setAllowReportTunnel(Boolean(reportSend?.allowTlsTerminatingTunnel));
    }, [reportSend?.endpoint, reportSend?.allowTlsTerminatingTunnel]);

    const isBusy = busyKey !== null;
    const ceiling = link.ceiling;
    const isSandboxOnly = ceiling?.sandboxOnly === true;
    const canEditLimits =
        Array.isArray(ceiling?.scopes) &&
        (ceiling.scopes.includes("start") || ceiling.scopes.includes("message"));
    const spend = link.observedSpend ?? null;
    const folderBindings = link.folderBindings ?? {};
    const worktreeRoots = link.worktreeRepoRoots ?? {};
    const sendReportsEnabled = reportSend?.enabled === true;
    const reportTunnelLabel = detectTunnelLabel(reportEndpoint);

    return html`<li class="peer-card setting" data-incoming-link=${link.linkId}>
        <div class="peer-card-head">
            <div class="peer-card-title">
                <span class="peer-name">${link.peerName}</span>
                <span class="peer-pill kind-incoming">Incoming peer</span>
                ${
                    isSandboxOnly &&
                    html`<span class="peer-pill state-ready" data-peer-sandbox-only="true">
                        Sandbox only
                    </span>`
                }
            </div>
        </div>
        <div class="peer-meta-grid small">
            <div>${formatPeerGrantCardLine(ceiling)}</div>
            ${
                !isSandboxOnly &&
                ceiling.allowWorktree === true &&
                html`<div>
                    <span class="muted">Git worktrees: </span>
                    <span>
                        Allowed (${Object.keys(worktreeRoots).length} pinned; use Narrow permissions
                        to turn off)
                    </span>
                </div>`
            }
            ${
                !isSandboxOnly &&
                ceiling.allowTransfer === true &&
                html`<div>
                    <span class="muted">Session move: </span>
                    <span
                        data-peer-transfer-status=${ceiling.allowWorktree === true ? "git" : "enabled"}
                    >
                        ${
                            ceiling.allowWorktree === true
                                ? "Session move + Git (owner-only; use Narrow permissions to turn off)"
                                : "Session move (owner-only; conversation only; use Narrow permissions to turn off)"
                        }
                    </span>
                </div>`
            }
            ${
                spend !== null &&
                html`<div>
                    <span class="muted">Observed spend here: </span>
                    <strong>${formatUsd(spend.observedSpendUsd)}</strong>
                    <span class="muted">
                        ${` · ${formatRunningUsage(spend)}`}
                    </span>
                </div>`
            }
        </div>
        ${
            (showDetails || sendReportsEnabled) &&
            html`<div class="peer-details-box small" data-peer-send-reports=${link.linkId}>
                <div class="peer-card-title">
                    <strong>Send status reports</strong>
                    <span class=${`peer-pill ${sendReportsEnabled ? "state-ready" : ""}`}>
                        ${sendReportsEnabled ? "On" : "Off"}
                    </span>
                    ${
                        sendReportsEnabled &&
                        (reportSend?.verifiedAt
                            ? html`<span
                                  class="peer-pill state-ready"
                                  title=${formatWhen(reportSend.verifiedAt)}
                              >
                                  Identity verified
                              </span>`
                            : html`<span class="peer-pill warn">Pending verification</span>`)
                    }
                    ${
                        sendReportsEnabled &&
                        reportSend?.tlsTerminatingTunnel &&
                        html`<span class="peer-pill warn">
                            ${`TLS tunnel: ${reportSend.tlsTerminatingTunnel}`}
                        </span>`
                    }
                </div>
                ${
                    sendReportsEnabled
                        ? html`<div>
                              <span class="muted">Target endpoint: </span>
                              <span class="mono">${reportSend?.endpoint ?? "—"}</span>
                          </div>
                          <div class="muted">
                              ${`Delivered: ${reportSend?.deliveredCount ?? 0} · Pending: ${reportSend?.pendingCount ?? 0}${reportSend?.lastDeliveredAt ? ` · Last delivered ${timeAgo(reportSend.lastDeliveredAt)}` : ""}`}
                          </div>
                          ${
                              reportSend?.lastErrorCode &&
                              html`<div class="peer-error-inline small">
                                  ${`Last error (${reportSend.lastErrorCode})${reportSend.lastErrorAt ? ` · ${timeAgo(reportSend.lastErrorAt)}` : ""}`}
                              </div>`
                          }
                          <div class="peer-actions-row">
                              <button
                                  type="button"
                                  class="button small danger ghost"
                                  data-peer-send-reports-disable=${link.linkId}
                                  disabled=${isBusy}
                                  onClick=${() =>
                                      onSaveSendReports(link.linkId, { enabled: false })}
                              >
                                  ${
                                      busyKey === `sendReports:${link.linkId}`
                                          ? "Disabling…"
                                          : "Disable status reports"
                                  }
                              </button>
                          </div>`
                        : html`<div class="muted">
                              ${`Off by default. Enter ${link.peerName}'s address to send signed enum-only status reports for this link's peer-started runs.`}
                          </div>
                          <div class="peer-field">
                              <input
                                  type="url"
                                  inputmode="url"
                                  class="peer-input"
                                  placeholder="https://home-pocket.example.ts.net"
                                  data-peer-send-reports-endpoint=${link.linkId}
                                  value=${reportEndpoint}
                                  disabled=${isBusy}
                                  onInput=${(event) => {
                                      setReportEndpoint(event.currentTarget.value);
                                      setAllowReportTunnel(false);
                                  }}
                              />
                          </div>
                          ${
                              reportTunnelLabel !== null &&
                              html`<div class="peer-tunnel-box small">
                                  <p class="small">${formatTunnelWarning(reportTunnelLabel)}</p>
                                  <label class="peer-check-row">
                                      <input
                                          type="checkbox"
                                          checked=${allowReportTunnel}
                                          disabled=${isBusy}
                                          onChange=${(event) =>
                                              setAllowReportTunnel(event.currentTarget.checked)}
                                      />
                                      <span class="small">
                                          ${`I understand ${reportTunnelLabel} can read traffic and want to send reports to this address`}
                                      </span>
                                  </label>
                              </div>`
                          }
                          <div class="peer-actions-row">
                              <button
                                  type="button"
                                  class="button small"
                                  data-peer-send-reports-enable=${link.linkId}
                                  disabled=${
                                      isBusy ||
                                      reportEndpoint.trim() === "" ||
                                      (reportTunnelLabel !== null && !allowReportTunnel)
                                  }
                                  onClick=${() =>
                                      onSaveSendReports(link.linkId, {
                                          enabled: true,
                                          endpoint: reportEndpoint.trim(),
                                          allowTlsTerminatingTunnel:
                                              reportTunnelLabel !== null && allowReportTunnel,
                                      })}
                              >
                                  ${
                                      busyKey === `sendReports:${link.linkId}`
                                          ? "Enabling…"
                                          : "Enable status reports"
                                  }
                              </button>
                          </div>`
                }
            </div>`
        }
        ${
            showDetails &&
            html`<div class="peer-details-box small" data-incoming-details=${link.linkId}>
                <div>
                    <span class="muted">Fingerprint: </span>
                    <span class="mono peer-fp-inline">${link.fingerprint}</span>
                </div>
                <div>
                    <span class="muted">Permissions: </span>
                    <span>${scopeSummary(ceiling)}</span>
                </div>
                <div>
                    <span class="muted">Limits: </span>
                    <span>${capSummary(ceiling)}</span>
                </div>
                <div>
                    <span class="muted">Folders: </span>
                    <span>
                        ${
                            isSandboxOnly
                                ? "None (sandbox-only)"
                                : ceiling.folders.length > 0
                                  ? ceiling.folders
                                        .map((label) => {
                                            const base = folderBindings[label]
                                                ? `${label} (${folderBindings[label]})`
                                                : label;

                                            return worktreeRoots[label]
                                                ? `${base} [worktree root]`
                                                : base;
                                        })
                                        .join(", ")
                                  : "none"
                        }
                    </span>
                </div>
                <div>
                    <span class="muted">Allowed models: </span>
                    <span class="mono">
                        ${ceiling.models.length > 0 ? ceiling.models.join(", ") : "none"}
                    </span>
                </div>
                <div>
                    <span class="muted">Confirmed: </span>
                    <span title=${formatWhen(link.confirmedAt)}>${timeAgo(link.confirmedAt)}</span>
                    <span class="muted"> · Last used: </span>
                    <span title=${formatWhen(link.lastUsedAt)}>${timeAgo(link.lastUsedAt)}</span>
                </div>
            </div>`
        }
        ${
            confirmRevoke
                ? html`<div class="peer-revoke-confirm">
                      <label class="peer-check-row">
                          <input
                              type="checkbox"
                              checked=${stopRuns}
                              onChange=${(event) => setStopRuns(event.currentTarget.checked)}
                          />
                          <span class="small">
                              Also stop active runs started by this peer (recommended)
                          </span>
                      </label>
                      <div class="peer-actions-row">
                          <button
                              type="button"
                              class="button danger"
                              disabled=${isBusy}
                              onClick=${() => onRevoke(link.linkId, stopRuns)}
                          >
                              ${busyKey === `revoke:${link.linkId}` ? "Revoking…" : "Confirm revoke"}
                          </button>
                          <button
                              type="button"
                              class="button"
                              disabled=${isBusy}
                              onClick=${() => setConfirmRevoke(false)}
                          >
                              Cancel
                          </button>
                      </div>
                  </div>`
                : html`<div class="peer-actions-row">
                      ${
                          canEditLimits &&
                          html`<button
                              type="button"
                              class="button"
                              data-incoming-edit-limits=${link.linkId}
                              disabled=${isBusy}
                              onClick=${() => onEditLimits(link)}
                          >
                              Edit limits
                          </button>`
                      }
                      <button
                          type="button"
                          class="button"
                          disabled=${isBusy}
                          onClick=${() => onNarrow(link)}
                      >
                          Narrow permissions
                      </button>
                      <button
                          type="button"
                          class="button ghost"
                          data-incoming-details-toggle=${link.linkId}
                          onClick=${() => setShowDetails((prev) => !prev)}
                      >
                          ${showDetails ? "Hide details" : "Details"}
                      </button>
                      <button
                          type="button"
                          class="button danger ghost"
                          disabled=${isBusy}
                          onClick=${() => setConfirmRevoke(true)}
                      >
                          Revoke
                      </button>
                  </div>`
        }
    </li>`;
}

function PendingConfirmationCard({ item, machineName, onConfirm, onReject, busyKey }) {
    const isBusy = busyKey !== null;

    return html`<li class="peer-card peer-pending-card setting" data-pending-link=${item.linkId}>
        <div class="peer-card-head">
            <div class="peer-card-title">
                <span class="peer-name">${item.callerName}</span>
                <span class="peer-pill warn">Confirm fingerprint</span>
                ${
                    item.ceiling?.sandboxOnly === true &&
                    html`<span class="peer-pill state-ready" data-peer-sandbox-only="true">
                        Sandbox only
                    </span>`
                }
            </div>
            <div class="small muted">
                Compare this fingerprint with ${item.callerName} before confirming. Expires
                ${" "}${formatWhen(item.expiresAt)}.
            </div>
        </div>
        <div class="peer-kv-box">
            <div class="peer-kv-label small muted">${item.callerName}'s fingerprint</div>
            <div class="peer-fp mono">${item.callerFingerprint}</div>
        </div>
        <div class="small muted">${formatPeerGrantSummary(item.ceiling, machineName)}</div>
        <div class="peer-actions-row">
            <button
                type="button"
                class="button primary"
                disabled=${isBusy}
                onClick=${() => onConfirm(item.linkId, item.callerFingerprint)}
            >
                ${busyKey === `confirm:${item.linkId}` ? "Confirming…" : "Confirm fingerprint"}
            </button>
            <button
                type="button"
                class="button danger"
                disabled=${isBusy}
                onClick=${() => onReject(item.linkId)}
            >
                Reject
            </button>
        </div>
    </li>`;
}

/** Core Peers management section rendered inside the unified Machines sheet. */
export function PeersSection({ onSubviewChange }) {
    const [loading, setLoading] = useState(true);
    const [overview, setOverview] = useState(null);
    const [error, setError] = useState("");
    const [actionError, setActionError] = useState("");
    const [busyKey, setBusyKey] = useState(null);
    const [confirmDisable, setConfirmDisable] = useState(false);
    const [subview, setSubview] = useState(null);
    const [spendByLink, setSpendByLink] = useState({});
    const [spendStatusByLink, setSpendStatusByLink] = useState({});
    const loadSeqRef = useRef(0);
    const spendInFlightRef = useRef(new Set());

    function openSubview(next) {
        setActionError("");
        setSubview(next);
        onSubviewChange?.(next !== null);
    }

    function closeSubview() {
        setSubview(null);
        onSubviewChange?.(false);
        void loadOverview();
    }

    useBack(subview !== null, closeSubview);

    useEffect(() => {
        if (subview === null) {
            return undefined;
        }

        const onKey = (event) => {
            if (event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                closeSubview();
            }
        };

        addEventListener("keydown", onKey, true);

        return () => removeEventListener("keydown", onKey, true);
    }, [subview]);

    async function loadOverview(options = {}) {
        const seq = ++loadSeqRef.current;

        setError("");

        try {
            const data = await peersApi.overview(options);

            if (seq !== loadSeqRef.current) {
                return;
            }

            setOverview(data);
        } catch (err) {
            if (seq !== loadSeqRef.current) {
                return;
            }

            setError(err instanceof Error ? err.message : String(err));
        } finally {
            if (seq === loadSeqRef.current) {
                setLoading(false);
            }
        }
    }

    const localModelConfigKey = `${JSON.stringify(store.state.server?.subagentModels ?? [])}|${JSON.stringify(store.state.server?.defaultModel ?? null)}`;

    useEffect(() => {
        void loadOverview();
    }, [localModelConfigKey]);

    // While B has open offers on the main Machines sheet, poll calmly so Pending confirmations appear automatically.
    const openOffersCount = overview?.offers?.length ?? 0;

    useEffect(() => {
        if (!overview?.enabled || subview !== null || openOffersCount === 0) {
            return undefined;
        }

        let cancelled = false;
        let timer = null;

        async function tick() {
            if (cancelled) {
                return;
            }

            if (typeof document === "undefined" || !document.hidden) {
                await loadOverview();
            }

            if (!cancelled) {
                timer = setTimeout(() => void tick(), 2000);
            }
        }

        timer = setTimeout(() => void tick(), 2000);

        return () => {
            cancelled = true;

            if (timer !== null) {
                clearTimeout(timer);
            }
        };
    }, [overview?.enabled, subview === null, openOffersCount > 0]);

    // If any outgoing link on Machines is waiting for B's owner confirmation, auto-check calmly
    // with bounded backoff (NEVER running while a subview such as PeerConnectView is active).
    const awaitingLinkIdsKey = (overview?.outgoingStatuses ?? [])
        .filter((status) => status.state === "awaiting_peer_owner")
        .map((status) => status.linkId)
        .join(",");

    useEffect(() => {
        if (!overview?.enabled || subview !== null || awaitingLinkIdsKey === "") {
            return undefined;
        }

        const activeLinkIds = new Set(awaitingLinkIdsKey.split(",").filter(Boolean));
        const nameById = new Map(
            (overview?.outgoingLinks ?? []).map((link) => [link.linkId, link.peerName]),
        );
        const transientCounts = new Map();
        const deadlineAt = Date.now() + PEER_AUTO_PROBE_DEADLINE_MS;
        let cancelled = false;
        let timer = null;
        let inFlight = null;
        let attempt = 0;
        let waitingForVisible = false;

        function clearTimer() {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
        }

        function scheduleNext(delayMs) {
            clearTimer();

            if (cancelled || activeLinkIds.size === 0) {
                return;
            }

            const remaining = deadlineAt - Date.now();

            if (remaining <= 0) {
                return;
            }

            timer = setTimeout(
                () => {
                    timer = null;
                    void pollAwaiting();
                },
                Math.min(delayMs, remaining),
            );
        }

        async function pollAwaiting() {
            if (cancelled || activeLinkIds.size === 0 || Date.now() >= deadlineAt) {
                return;
            }

            if (typeof document !== "undefined" && !pageVisible()) {
                waitingForVisible = true;

                return;
            }

            waitingForVisible = false;

            let anyStateChanged = false;
            let anyVerified = false;
            let retryAfterHintMs = 0;

            for (const linkId of [...activeLinkIds]) {
                if (cancelled) {
                    return;
                }

                const peerName = nameById.get(linkId) ?? "Peer";
                const controller = new AbortController();

                inFlight = controller;

                let classified;

                try {
                    const res = await peersApi.probeOutgoing(linkId, {
                        signal: controller.signal,
                    });

                    if (cancelled) {
                        return;
                    }

                    classified = classifyAutoProbeResult(res, peerName);
                } catch (err) {
                    if (cancelled) {
                        return;
                    }

                    classified = classifyAutoProbeError(err, peerName);
                } finally {
                    if (inFlight === controller) {
                        inFlight = null;
                    }
                }

                if (cancelled || classified.kind === "aborted") {
                    return;
                }

                if (classified.kind === "ready") {
                    activeLinkIds.delete(linkId);
                    anyVerified = true;
                    anyStateChanged = true;
                    notify("info", `${peerName} is ready.`);
                } else if (classified.kind === "pending") {
                    transientCounts.set(linkId, 0);
                } else if (classified.kind === "transient") {
                    const nextCount = (transientCounts.get(linkId) ?? 0) + 1;

                    transientCounts.set(linkId, nextCount);

                    if (typeof classified.retryAfterMs === "number") {
                        retryAfterHintMs = Math.max(retryAfterHintMs, classified.retryAfterMs);
                    }

                    if (nextCount >= PEER_AUTO_PROBE_MAX_TRANSIENT_ERRORS) {
                        activeLinkIds.delete(linkId);
                        anyStateChanged = true;
                    }
                } else {
                    // Terminal: declined, trust error, or non-transient rejection/error -> stop probing this link.
                    activeLinkIds.delete(linkId);
                    anyStateChanged = true;
                }
            }

            if (cancelled) {
                return;
            }

            if (anyStateChanged) {
                await loadOverview();

                if (anyVerified) {
                    void refreshPeerSessions({ force: true });
                }
            }

            if (cancelled || activeLinkIds.size === 0) {
                return;
            }

            attempt += 1;

            if (attempt < PEER_AUTO_PROBE_MAX_ATTEMPTS && Date.now() < deadlineAt) {
                const maxTransient = Math.max(0, ...transientCounts.values());
                const delay =
                    retryAfterHintMs > 0
                        ? Math.max(2000, Math.min(retryAfterHintMs, 15_000))
                        : maxTransient > 0
                          ? PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS[
                                Math.min(
                                    maxTransient - 1,
                                    PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS.length - 1,
                                )
                            ]
                          : PEER_AUTO_PROBE_PENDING_DELAYS_MS[
                                Math.min(attempt, PEER_AUTO_PROBE_PENDING_DELAYS_MS.length - 1)
                            ];

                scheduleNext(delay);
            }
        }

        const stopVisibility =
            typeof document === "undefined"
                ? () => {}
                : onPageVisibility(() => {
                      if (!cancelled && waitingForVisible && pageVisible()) {
                          waitingForVisible = false;
                          void pollAwaiting();
                      }
                  });

        scheduleNext(2000);

        return () => {
            cancelled = true;
            clearTimer();
            stopVisibility();
            inFlight?.abort();
            inFlight = null;
        };
    }, [overview?.enabled, subview === null, awaitingLinkIdsKey]);

    // Refresh actual B-observed per-link spend whenever an outgoing link becomes ready.
    const readyLinkKey = (overview?.outgoingStatuses ?? [])
        .filter((status) => status.state === "ready")
        .map((status) => status.linkId)
        .join(",");

    useEffect(() => {
        if (!overview?.enabled || !Array.isArray(overview.outgoingStatuses)) {
            return undefined;
        }

        let cancelled = false;
        const targets = overview.outgoingStatuses
            .filter(
                (status) =>
                    status.state === "ready" &&
                    spendStatusByLink[status.linkId] === undefined &&
                    !spendInFlightRef.current.has(status.linkId),
            )
            .map((status) => status.linkId);

        if (targets.length === 0) {
            return undefined;
        }

        void (async () => {
            for (const linkId of targets) {
                if (cancelled) {
                    return;
                }

                await handleRefreshSpend(linkId, false);
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [overview?.enabled, readyLinkKey]);

    async function handleRefreshSpend(linkId, forceRefresh = true) {
        if (spendInFlightRef.current.has(linkId)) {
            return;
        }

        spendInFlightRef.current.add(linkId);
        setSpendStatusByLink((prev) => ({ ...prev, [linkId]: "loading" }));

        try {
            const res = await peersApi.linkSpend(linkId, forceRefresh);

            setSpendByLink((prev) => ({ ...prev, [linkId]: res.spend }));
            setSpendStatusByLink((prev) => ({ ...prev, [linkId]: "ok" }));
        } catch (err) {
            setSpendStatusByLink((prev) => ({
                ...prev,
                [linkId]: err?.code === "CAPABILITY_REQUIRED" ? "unsupported" : "error",
            }));
        } finally {
            spendInFlightRef.current.delete(linkId);
        }
    }

    async function handleEnable() {
        setBusyKey("enable");
        setActionError("");

        try {
            await peersApi.enable();
            notify("info", "Peers enabled.");
            await loadOverview();
            void refreshPeerSessions({ force: true });
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleDisable() {
        setBusyKey("disable");
        setActionError("");

        try {
            await peersApi.disable();
            setConfirmDisable(false);
            setSpendByLink({});
            setSpendStatusByLink({});
            notify("info", "Peers disabled.");
            await loadOverview();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleConfirmPending(linkId, fingerprint) {
        setBusyKey(`confirm:${linkId}`);
        setActionError("");

        try {
            await peersApi.confirmPending(linkId, fingerprint);
            notify("info", "Peer confirmed and link activated.");
            await loadOverview();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleRejectPending(linkId) {
        setBusyKey(`reject:${linkId}`);
        setActionError("");

        try {
            await peersApi.rejectPending(linkId);
            notify("info", "Pending peer pairing rejected.");
            await loadOverview();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleRevokeOffer(offerId) {
        setBusyKey(`offer:${offerId}`);
        setActionError("");

        try {
            await peersApi.revokeOffer(offerId);
            notify("info", "Pairing code revoked.");
            await loadOverview();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleProbe(linkId) {
        setBusyKey(`probe:${linkId}`);
        setActionError("");

        try {
            const res = await peersApi.probeOutgoing(linkId);

            if (res.ok) {
                notify("info", `${res.link.peerName} is ready.`);
                await handleRefreshSpend(linkId, true);
                await loadOverview();
                void refreshPeerSessions({ force: true });
            } else {
                setActionError(res.message || "Could not verify peer connection yet.");
                await loadOverview();
            }
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleToggleAgents(linkId, enabled) {
        setBusyKey(`agents:${linkId}`);
        setActionError("");

        try {
            const res = await peersApi.setOutgoingAgents(linkId, enabled);

            notify(
                "info",
                enabled
                    ? `Enabled agent access for ${res?.link?.peerName ?? "peer"}.`
                    : `Turned off agent access for ${res?.link?.peerName ?? "peer"}.`,
            );
            await loadOverview();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleToggleReceiveReports(linkId, enabled) {
        setBusyKey(`receiveReports:${linkId}`);
        setActionError("");

        try {
            const res = await peersApi.setOutgoingReports(linkId, enabled);
            const receive = res?.receive ?? null;

            setOverview((prev) =>
                prev
                    ? {
                          ...prev,
                          reportReceive: {
                              ...(prev.reportReceive ?? {}),
                              [linkId]: receive,
                          },
                      }
                    : prev,
            );
            setPeerGroupReportReceive(linkId, receive);
            notify(
                "info",
                enabled
                    ? "Enabled receiving status reports for this peer."
                    : "Disabled receiving status reports for this peer.",
            );
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleSaveSendReports(linkId, payload) {
        setBusyKey(`sendReports:${linkId}`);
        setActionError("");

        try {
            const res = await peersApi.setIncomingReports(linkId, payload);
            const send = res?.send ?? null;

            setOverview((prev) =>
                prev
                    ? {
                          ...prev,
                          reportSend: {
                              ...(prev.reportSend ?? {}),
                              [linkId]: send,
                          },
                      }
                    : prev,
            );
            notify(
                "info",
                payload.enabled
                    ? "Enabled sending status reports to peer."
                    : "Disabled sending status reports.",
            );
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleUnlink(linkId) {
        setBusyKey(`unlink:${linkId}`);
        setActionError("");

        try {
            const res = await peersApi.unlinkOutgoing(linkId);

            if (res?.remoteUnlink?.status === "confirmed") {
                notify("info", `Unlinked ${res.peerName} on both machines.`);
            } else {
                notify(
                    "warning",
                    res?.remoteUnlink?.message ||
                        `Removed ${res?.peerName ?? "peer"} locally; revoke on the peer too if needed.`,
                );
            }

            await loadOverview();
            void refreshPeerSessions({ force: true });
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    async function handleRevokeIncoming(linkId, stopPeerOriginRuns) {
        setBusyKey(`revoke:${linkId}`);
        setActionError("");

        try {
            const res = await peersApi.revokeIncoming(linkId, stopPeerOriginRuns);
            const stopped = res?.stoppedRuns ?? 0;

            notify(
                res?.cleanupComplete === false ? "warning" : "info",
                stopPeerOriginRuns
                    ? `Link revoked (${stopped} active peer ${stopped === 1 ? "run" : "runs"} stopped).`
                    : "Link revoked (active runs left running).",
            );
            await loadOverview();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyKey(null);
        }
    }

    if (subview?.type === "offer") {
        return html`<section class="peers-section">
            <${PeerOfferView}
                overview=${overview}
                onBack=${closeSubview}
                onChanged=${() => void loadOverview()}
            />
        </section>`;
    }

    if (subview?.type === "connect") {
        return html`<section class="peers-section">
            <${PeerConnectView}
                overview=${overview}
                onBack=${closeSubview}
                onChanged=${() => {
                    void loadOverview();
                    void refreshPeerSessions({ force: true });
                }}
            />
        </section>`;
    }

    if (subview?.type === "folders") {
        return html`<section class="peers-section">
            <${PeerFoldersView}
                overview=${overview}
                onBack=${closeSubview}
                onChanged=${() => void loadOverview()}
            />
        </section>`;
    }

    if (subview?.type === "limits") {
        return html`<section class="peers-section">
            <${PeerLimitsView}
                link=${subview.link}
                onBack=${closeSubview}
                onChanged=${() => void loadOverview()}
            />
        </section>`;
    }

    if (subview?.type === "narrow") {
        return html`<section class="peers-section">
            <${PeerNarrowView}
                link=${subview.link}
                sandboxAvailability=${overview?.sandboxAvailability ?? null}
                onBack=${closeSubview}
                onChanged=${() => void loadOverview()}
            />
        </section>`;
    }

    if (subview?.type === "endpoint") {
        return html`<section class="peers-section">
            <${PeerEndpointView}
                link=${subview.link}
                onBack=${closeSubview}
                onChanged=${() => {
                    void loadOverview();
                    void refreshPeerSessions({ force: true });
                }}
            />
        </section>`;
    }

    if (subview?.type === "audit") {
        return html`<section class="peers-section">
            <${PeerAuditView} onBack=${closeSubview} />
        </section>`;
    }

    const statusByLink = new Map(
        (overview?.outgoingStatuses ?? []).map((status) => [status.linkId, status]),
    );
    const outgoingLinks = overview?.outgoingLinks ?? [];
    const incomingLinks = overview?.incomingLinks ?? [];
    const pending = overview?.pendingConfirmations ?? [];
    const offers = overview?.offers ?? [];
    const folderCount = Object.keys(overview?.configuredFolders ?? {}).length;
    const machineName = overview?.pairingDefaults?.machineName ?? "This Pi Pocket";
    const sandboxAvailable = overview?.sandboxAvailability?.available === true;
    const sandboxReason =
        overview?.sandboxAvailability?.reason ||
        "Gondolin sandboxes are unavailable on this server.";

    return html`<section class="peers-section" data-part="peers-section">
        <div class="peer-section-head">
            <div class="peer-section-title-block">
                <div class="peer-card-title">
                    <h3 class="peer-heading">Paired Pi Pockets</h3>
                    ${
                        !loading &&
                        overview &&
                        html`<span class=${`peer-pill ${overview.enabled ? "state-ready" : "muted"}`}>
                            ${overview.enabled ? "Peers on" : "Peers off"}
                        </span>`
                    }
                </div>
                <p class="muted small peer-section-sub">
                    Pair your own Pi Pocket machines to view and run sessions across them.
                </p>
            </div>
        </div>
        ${
            loading
                ? html`<${Loader} label="Loading peers" />`
                : error !== ""
                  ? html`<div class="peer-inline-error">
                        <div class="error-box">${error}</div>
                        <button type="button" class="button" onClick=${() => void loadOverview()}>
                            Retry
                        </button>
                    </div>`
                  : html`${
                        overview?.storageFaulted &&
                        html`<div class="error-box" role="alert">
                            Peer storage is damaged or inaccessible. Links are fail-closed until
                            storage under <code>x.pocket-peers/</code> is repaired.
                        </div>`
                    }
                    ${
                        !overview?.enabled
                            ? html`<div class="peer-disabled-box">
                                  <p class="small">
                                      Turn on Peers to connect <strong>${machineName}</strong> with
                                      your other Pi Pockets.
                                  </p>
                                  ${
                                      overview?.error &&
                                      html`<div class="error-box">${overview.error}</div>`
                                  }
                                  <div class="peer-actions-row">
                                      <button
                                          type="button"
                                          class="button primary"
                                          disabled=${busyKey !== null}
                                          onClick=${() => void handleEnable()}
                                      >
                                          ${busyKey === "enable" ? "Enabling…" : "Turn Peers on"}
                                      </button>
                                      <button
                                          type="button"
                                          class="button ghost"
                                          onClick=${() => openSubview({ type: "audit" })}
                                      >
                                          Activity log
                                      </button>
                                  </div>
                              </div>`
                            : html`<div class="peer-enabled-body">
                                  ${
                                      overview.identity &&
                                      html`<div class="peer-identity-box">
                                          <div class="peer-identity-head">
                                              <span class="small">
                                                  <strong>${machineName}</strong>
                                                  <span class="muted"> · fingerprint</span>
                                              </span>
                                              <button
                                                  type="button"
                                                  class="button small ghost"
                                                  onClick=${() =>
                                                      copyText(overview.identity.fingerprint).then(
                                                          () =>
                                                              notify("info", "Fingerprint copied."),
                                                          () => notify("error", "Could not copy."),
                                                      )}
                                              >
                                                  Copy
                                              </button>
                                          </div>
                                          <div class="peer-fp mono">
                                              ${overview.identity.fingerprint}
                                          </div>
                                      </div>`
                                  }
                                  <div class="peer-actions-row">
                                      <button
                                          type="button"
                                          class="button primary"
                                          disabled=${busyKey !== null || overview.storageFaulted}
                                          onClick=${() => openSubview({ type: "connect" })}
                                      >
                                          Connect to a Pi Pocket
                                      </button>
                                      <button
                                          type="button"
                                          class="button"
                                          disabled=${busyKey !== null || overview.storageFaulted}
                                          onClick=${() => openSubview({ type: "offer" })}
                                      >
                                          Let another Pi Pocket connect
                                      </button>
                                  </div>
                                  ${actionError !== "" && html`<div class="error-box">${actionError}</div>`}
                                  ${
                                      pending.length > 0 &&
                                      html`<div class="peer-group">
                                          <h4 class="peer-subheading">
                                              Pending confirmations (${pending.length})
                                          </h4>
                                          <ul class="peer-list">
                                              ${pending.map(
                                                  (item) => html`<${PendingConfirmationCard}
                                                      key=${item.linkId}
                                                      item=${item}
                                                      machineName=${machineName}
                                                      busyKey=${busyKey}
                                                      onConfirm=${(id, fp) =>
                                                          void handleConfirmPending(id, fp)}
                                                      onReject=${(id) =>
                                                          void handleRejectPending(id)}
                                                  />`,
                                              )}
                                          </ul>
                                      </div>`
                                  }
                                  ${
                                      offers.length > 0 &&
                                      html`<div class="peer-group">
                                          <h4 class="peer-subheading">
                                              Active pairing codes (${offers.length})
                                          </h4>
                                          <ul class="peer-mini-list">
                                              ${offers.map(
                                                  (offer) => html`<li
                                                      key=${offer.offerId}
                                                      class="peer-mini-row"
                                                  >
                                                      <div class="small">
                                                          ${
                                                              offer.transportMode ===
                                                                  "tailnet-pin" &&
                                                              html`<span class="peer-pill">
                                                                  Direct Tailscale
                                                              </span>${" "}`
                                                          }
                                                          <span class="mono">
                                                              ${offer.endpoint}
                                                          </span>
                                                          <span class="muted">
                                                              ${" "}· expires
                                                              ${" "}${formatWhen(offer.expiresAt)}
                                                          </span>
                                                      </div>
                                                      <button
                                                          type="button"
                                                          class="button small danger"
                                                          disabled=${busyKey !== null}
                                                          onClick=${() =>
                                                              void handleRevokeOffer(offer.offerId)}
                                                      >
                                                          Revoke
                                                      </button>
                                                  </li>`,
                                              )}
                                          </ul>
                                      </div>`
                                  }
                                  ${
                                      outgoingLinks.length > 0 &&
                                      html`<div class="peer-group">
                                          <h4 class="peer-subheading">
                                              Connected machines (${outgoingLinks.length})
                                          </h4>
                                          <ul class="peer-list">
                                              ${outgoingLinks.map(
                                                  (link) => html`<${OutgoingPeerCard}
                                                      key=${link.linkId}
                                                      link=${link}
                                                      status=${statusByLink.get(link.linkId)}
                                                      observedSpend=${
                                                          spendByLink[link.linkId] ?? null
                                                      }
                                                      spendState=${
                                                          spendStatusByLink[link.linkId] ?? "idle"
                                                      }
                                                      reportReceive=${
                                                          overview?.reportReceive?.[link.linkId] ??
                                                          null
                                                      }
                                                      busyKey=${busyKey}
                                                      onRefreshSpend=${(id) =>
                                                          void handleRefreshSpend(id, true)}
                                                      onProbe=${(id) => void handleProbe(id)}
                                                      onUpdateAddress=${(target) =>
                                                          openSubview({
                                                              type: "endpoint",
                                                              link: target,
                                                          })}
                                                      onToggleAgents=${(id, enabled) =>
                                                          void handleToggleAgents(id, enabled)}
                                                      onToggleReceiveReports=${(id, enabled) =>
                                                          void handleToggleReceiveReports(
                                                              id,
                                                              enabled,
                                                          )}
                                                      onUnlink=${(id) => void handleUnlink(id)}
                                                      onStartSession=${(id) =>
                                                          openSheet({
                                                              type: "peer-start",
                                                              linkId: id,
                                                          })}
                                                  />`,
                                              )}
                                          </ul>
                                      </div>`
                                  }
                                  ${
                                      incomingLinks.length > 0 &&
                                      html`<div class="peer-group">
                                          <h4 class="peer-subheading">
                                              Machines connected here (${incomingLinks.length})
                                          </h4>
                                          <ul class="peer-list">
                                              ${incomingLinks.map(
                                                  (link) => html`<${IncomingPeerCard}
                                                      key=${link.linkId}
                                                      link=${link}
                                                      reportSend=${
                                                          overview?.reportSend?.[link.linkId] ??
                                                          null
                                                      }
                                                      busyKey=${busyKey}
                                                      onSaveSendReports=${(id, payload) =>
                                                          void handleSaveSendReports(id, payload)}
                                                      onEditLimits=${(target) =>
                                                          openSubview({
                                                              type: "limits",
                                                              link: target,
                                                          })}
                                                      onNarrow=${(target) =>
                                                          openSubview({
                                                              type: "narrow",
                                                              link: target,
                                                          })}
                                                      onRevoke=${(id, stopRuns) =>
                                                          void handleRevokeIncoming(id, stopRuns)}
                                                  />`,
                                              )}
                                          </ul>
                                      </div>`
                                  }
                                  ${
                                      outgoingLinks.length === 0 &&
                                      incomingLinks.length === 0 &&
                                      pending.length === 0 &&
                                      html`<p class="muted small">
                                          No machines paired yet. Create a pairing code on the
                                          machine you want to reach, then paste it here.
                                      </p>`
                                  }
                                  <details
                                      class="peer-advanced"
                                      data-peer-machines-advanced="true"
                                  >
                                      <summary class="peer-advanced-summary small">
                                          Tools & advanced
                                      </summary>
                                      <div class="peer-advanced-body">
                                          <div class="peer-actions-row">
                                              <button
                                                  type="button"
                                                  class="button small"
                                                  disabled=${
                                                      busyKey !== null || overview.storageFaulted
                                                  }
                                                  onClick=${() => openSubview({ type: "folders" })}
                                              >
                                                  Custom folders (${folderCount})
                                              </button>
                                              <button
                                                  type="button"
                                                  class="button small"
                                                  onClick=${() => openSubview({ type: "audit" })}
                                              >
                                                  Activity
                                              </button>
                                              <button
                                                  type="button"
                                                  class="button small ghost"
                                                  disabled=${busyKey !== null}
                                                  onClick=${() =>
                                                      void loadOverview({ refresh: true })}
                                              >
                                                  Refresh
                                              </button>
                                          </div>
                                          <div
                                              class="small muted"
                                              data-peer-sandbox-availability=${
                                                  sandboxAvailable ? "available" : "unavailable"
                                              }
                                          >
                                              <strong>Sandbox-only mode: </strong>
                                              ${
                                                  sandboxAvailable
                                                      ? "Available (Gondolin)"
                                                      : sandboxReason
                                              }
                                          </div>
                                          ${
                                              overview.worktreeSafety?.safe === false &&
                                              html`<div class="peer-warn-box small" role="note">
                                                  <strong>Peer git worktrees unavailable:</strong>
                                                  ${" "}${overview.worktreeSafety.reason}
                                              </div>`
                                          }
                                          <div class="peer-disable-footer">
                                              ${
                                                  confirmDisable
                                                      ? html`<div class="peer-revoke-confirm">
                                                            <p class="small">
                                                                Turning Peers off immediately stops
                                                                incoming peer access and outgoing
                                                                relays without deleting saved links.
                                                            </p>
                                                            <div class="peer-actions-row">
                                                                <button
                                                                    type="button"
                                                                    class="button danger"
                                                                    disabled=${busyKey !== null}
                                                                    onClick=${() =>
                                                                        void handleDisable()}
                                                                >
                                                                    ${
                                                                        busyKey === "disable"
                                                                            ? "Disabling…"
                                                                            : "Confirm turn Peers off"
                                                                    }
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    class="button"
                                                                    disabled=${busyKey !== null}
                                                                    onClick=${() =>
                                                                        setConfirmDisable(false)}
                                                                >
                                                                    Cancel
                                                                </button>
                                                            </div>
                                                        </div>`
                                                      : html`<button
                                                            type="button"
                                                            class="button small danger ghost"
                                                            disabled=${busyKey !== null}
                                                            onClick=${() => setConfirmDisable(true)}
                                                        >
                                                            Turn Peers off
                                                        </button>`
                                              }
                                          </div>
                                      </div>
                                  </details>
                              </div>`
                    }`
        }
    </section>`;
}

/**
 * Unified owner-only Machines sheet.
 * Always shows core P1 Peers independently of whether the Remote machines (SSH) module is on;
 * when Remote machines is on, composes its SSH machines and Other Pi Pockets bookmarks beside Peers.
 */
export function MachinesSheet({ extSheet = null } = {}) {
    const [peersSubview, setPeersSubview] = useState(false);

    if (!isOwner(store.state)) {
        return null;
    }

    const sshLoaded = hasExtensionSheet("remote-machines", "machines");

    return html`<${Sheet} title="Machines" wide=${true} onClose=${closeSheet}>
        <div class="machines-sheet">
            ${
                sshLoaded &&
                !peersSubview &&
                html`<div class="machines-ssh-host">
                    <${ExtensionSheetBody}
                        module="remote-machines"
                        sheetId="machines"
                        props=${extSheet?.props ?? {}}
                    />
                </div>`
            }
            <${PeersSection} onSubviewChange=${setPeersSubview} />
            ${
                !sshLoaded &&
                !peersSubview &&
                html`<section class="machines-ssh-note">
                    <h4 class="peer-subheading">SSH machines & address bookmarks</h4>
                    <p class="muted small">
                        SSH workspaces (<code>ssh://</code>) and unlinked Other Pi Pockets bookmarks
                        are optional and live in the <strong>Remote machines</strong> extension.
                        Paired Peers above work independently without enabling SSH.
                    </p>
                    <button
                        type="button"
                        class="button"
                        onClick=${() => openSheet({ type: "extensions" })}
                    >
                        Open Extensions
                    </button>
                </section>`
            }
        </div>
    <//>`;
}
