// Owner-only P1 Peers management subviews inside the Machines sheet:
// B offer creation, A connect + pinned fingerprint comparison, B folder bindings,
// B ceiling narrowing, A endpoint update/review/recovery, and peer audit activity.
// Never persists or logs pairing strings, proofs, or secrets client-side.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    detectTunnelLabel,
    formatTunnelWarning,
    formatUsd,
    PEER_SHELL_WARNING,
    peersApi,
    previewPairingString,
} from "../peers-store.js";
import { notify, store } from "../store.js";
import { copyText, formatWhen, html, Icon, Loader, timeAgo } from "../ui.js";

const PRESETS = [
    {
        id: "drive",
        name: "Drive",
        badge: "Suggested",
        summary:
            "List, read, start, message, stop · all ordinary sessions · agents allowed by default (approvals & worktrees off)",
        scopes: ["list", "read", "start", "message", "stop"],
        reach: "all",
        allowAgents: true,
    },
    {
        id: "orchestrate",
        name: "Orchestrate",
        badge: null,
        summary:
            "List, read, start, message, stop · only sessions this link starts · agents allowed by default (approvals & worktrees off)",
        scopes: ["list", "read", "start", "message", "stop"],
        reach: "own",
        allowAgents: true,
    },
    {
        id: "watch",
        name: "Watch",
        badge: "Read-only",
        summary: "List and read all ordinary sessions · changes nothing · people only by default",
        scopes: ["list", "read"],
        reach: "all",
        allowAgents: false,
    },
];

function describeAgentScopes(scopes) {
    const list = Array.isArray(scopes) ? scopes : [];
    const workerOps = [];

    if (list.includes("start")) {
        workerOps.push("started");
    }

    if (list.includes("message")) {
        workerOps.push("messaged");
    }

    if (list.includes("stop")) {
        workerOps.push("stopped", "archived");
    }

    if (workerOps.length > 0) {
        return `own workers can be ${workerOps.join(", ")} as scoped`;
    }

    return "no worker mutations granted by current scopes (list/read only as scoped)";
}

const ALL_SCOPES = [
    ["list", "List sessions"],
    ["read", "Read transcripts"],
    ["start", "Start sessions"],
    ["message", "Send messages"],
    ["stop", "Stop & archive"],
];

function SubviewHeader({ title, onBack }) {
    return html`<div class="peer-subhead">
        <button type="button" class="button small ghost" onClick=${onBack}>
            <${Icon} name="back" size=${15} /> Back
        </button>
        <h3 class="peer-subhead-title">${title}</h3>
    </div>`;
}

function defaultServerOrigin() {
    if (typeof location !== "object" || location === null || typeof location.origin !== "string") {
        return "";
    }

    return location.origin.startsWith("https://") || location.origin.startsWith("http://")
        ? location.origin
        : "";
}

function modelCatalogList(defaultModels) {
    const seen = new Set();
    const out = [];

    for (const model of store.state.models ?? []) {
        const id = `${model.provider}/${model.id}`;

        if (!seen.has(id)) {
            seen.add(id);
            out.push({ id, name: model.name || id });
        }
    }

    for (const id of defaultModels ?? []) {
        if (!seen.has(id)) {
            seen.add(id);
            out.push({ id, name: id });
        }
    }

    return out;
}

// ─── 1. Server B: Create one-time pairing offer ──────────────────────────────────

export function PeerOfferView({ overview, onBack, onChanged }) {
    const initialPreset = PRESETS[0];
    const configuredFolders = overview?.configuredFolders ?? {};
    const defaultModels = Array.isArray(overview?.defaultModels) ? overview.defaultModels : [];
    const allModels = modelCatalogList(defaultModels);
    const sandboxAvailability = overview?.sandboxAvailability ?? {
        available: false,
        reason: "Gondolin sandboxes are unavailable on this server.",
    };
    const sandboxAvailable = sandboxAvailability.available === true;
    const sandboxUnavailableReason =
        sandboxAvailability.reason || "Gondolin sandboxes are unavailable on this server.";

    const [endpoint, setEndpoint] = useState(defaultServerOrigin());
    const [allowTunnel, setAllowTunnel] = useState(false);
    const [preset, setPreset] = useState(initialPreset.id);
    const [scopes, setScopes] = useState([...initialPreset.scopes]);
    const [allowApprove, setAllowApprove] = useState(false);
    const [allowWorktree, setAllowWorktree] = useState(false);
    const [allowTransfer, setAllowTransfer] = useState(false);
    const [sandboxOnly, setSandboxOnly] = useState(false);
    const [reach, setReach] = useState(initialPreset.reach);
    const [allowAgents, setAllowAgents] = useState(initialPreset.allowAgents === true);
    const [folderRows, setFolderRows] = useState(() =>
        Object.entries(configuredFolders).map(([label, path]) => ({
            label,
            path,
            selected: true,
        })),
    );
    const [newFolderLabel, setNewFolderLabel] = useState("");
    const [newFolderPath, setNewFolderPath] = useState("");
    const [selectedModels, setSelectedModels] = useState(() =>
        defaultModels.length > 0 ? [...defaultModels] : allModels.map((item) => item.id),
    );
    const [maxSpendUsd, setMaxSpendUsd] = useState("");
    const [maxRunning, setMaxRunning] = useState("4");
    const [maxStarts, setMaxStarts] = useState("20");
    const [maxMessages, setMaxMessages] = useState("120");
    const [ttlMinutes, setTtlMinutes] = useState("10");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState("");
    // Ephemeral one-time offer kept strictly in component memory; cleared on unmount / revoke.
    const [createdOffer, setCreatedOffer] = useState(null);

    const tunnelLabel = detectTunnelLabel(endpoint);
    const allowsDrive = scopes.includes("start") || scopes.includes("message");
    const sandboxEligible =
        sandboxAvailable && preset === "orchestrate" && scopes.includes("start") && reach === "own";
    const effectiveSandboxOnly = sandboxOnly && sandboxEligible;
    const transferEligible =
        preset !== "watch" && !effectiveSandboxOnly && scopes.includes("start");
    const effectiveAllowTransfer = allowTransfer && transferEligible;

    function selectPreset(id) {
        const chosen = PRESETS.find((item) => item.id === id);

        if (!chosen) {
            return;
        }

        setPreset(chosen.id);
        setScopes([...chosen.scopes]);
        setAllowApprove(false);
        setAllowWorktree(false);
        setAllowTransfer(false);
        setSandboxOnly(false);
        setReach(chosen.reach);
        setAllowAgents(chosen.allowAgents === true);
    }

    function toggleScope(scope) {
        if (scope === "start" && scopes.includes("start")) {
            setSandboxOnly(false);
            setAllowTransfer(false);
        }

        setScopes((prev) =>
            prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
        );
    }

    function toggleModel(id) {
        setSelectedModels((prev) =>
            prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
        );
    }

    function addInlineFolder() {
        const label = newFolderLabel.trim();
        const path = newFolderPath.trim();

        if (label === "" || path === "") {
            setError("Enter both a folder label and an absolute local path on this server.");

            return;
        }

        if (folderRows.some((row) => row.label === label)) {
            setError(`Folder label "${label}" is already listed.`);

            return;
        }

        setError("");
        setFolderRows((prev) => [...prev, { label, path, selected: true }]);
        setNewFolderLabel("");
        setNewFolderPath("");
    }

    async function handleCreate(event) {
        event.preventDefault();

        if (submitting) {
            return;
        }

        if (scopes.length === 0) {
            setError("Choose at least one permission scope.");

            return;
        }

        if (tunnelLabel !== null && !allowTunnel) {
            setError(`Confirm the ${tunnelLabel} TLS warning before creating this offer.`);

            return;
        }

        const spendTrimmed = maxSpendUsd.trim();
        let parsedSpend = null;

        if (spendTrimmed !== "") {
            const num = Number(spendTrimmed);

            if (!Number.isFinite(num) || num < 0) {
                setError("Spend limit must be a non-negative USD number, or blank for no cap.");

                return;
            }

            parsedSpend = num;
        }

        const parsedRunning = Number(maxRunning);
        const parsedStarts = Number(maxStarts);
        const parsedMessages = Number(maxMessages);
        const parsedTtl = Number(ttlMinutes);

        if (!Number.isInteger(parsedRunning) || parsedRunning < 1) {
            setError("Max running sessions must be an integer of at least 1.");

            return;
        }

        if (!Number.isInteger(parsedStarts) || parsedStarts < 0) {
            setError("Max starts per hour must be a non-negative integer.");

            return;
        }

        if (!Number.isInteger(parsedMessages) || parsedMessages < 0) {
            setError("Max messages per hour must be a non-negative integer.");

            return;
        }

        if (!Number.isFinite(parsedTtl) || parsedTtl <= 0 || parsedTtl > 15) {
            setError("Offer lifetime must be between 1 and 15 minutes.");

            return;
        }

        const folderBindings = {};
        const selectedFolderLabels = [];

        for (const row of folderRows) {
            if (row.selected) {
                folderBindings[row.label] = row.path;
                selectedFolderLabels.push(row.label);
            }
        }

        setSubmitting(true);
        setError("");

        const effectiveScopes = allowApprove
            ? [...scopes.filter((item) => item !== "approve"), "approve"]
            : scopes.filter((item) => item !== "approve");

        try {
            const reply = await peersApi.createOffer({
                endpoint: endpoint.trim(),
                allowTlsTerminatingTunnel: tunnelLabel !== null && allowTunnel,
                ceiling: effectiveSandboxOnly
                    ? {
                          scopes: effectiveScopes,
                          reach: "own",
                          folders: [],
                          models: selectedModels,
                          maxSpendUsd: parsedSpend,
                          maxRunningSessions: parsedRunning,
                          maxStartsPerHour: parsedStarts,
                          maxMessagesPerHour: parsedMessages,
                          allowAgents,
                          allowWorktree: false,
                          allowTransfer: false,
                          sandboxOnly: true,
                      }
                    : {
                          scopes: effectiveScopes,
                          reach,
                          folders: selectedFolderLabels,
                          models: selectedModels,
                          maxSpendUsd: parsedSpend,
                          maxRunningSessions: parsedRunning,
                          maxStartsPerHour: parsedStarts,
                          maxMessagesPerHour: parsedMessages,
                          allowAgents,
                          ...(allowWorktree && effectiveScopes.includes("start")
                              ? { allowWorktree: true }
                              : {}),
                          ...(effectiveAllowTransfer ? { allowTransfer: true } : {}),
                      },
                ...(!effectiveSandboxOnly && selectedFolderLabels.length > 0
                    ? { folderBindings }
                    : {}),
                ttlMs: Math.round(parsedTtl * 60_000),
            });

            setCreatedOffer(reply);
            onChanged?.();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    }

    async function handleRevokeCreated() {
        if (!createdOffer?.offerId) {
            return;
        }

        setSubmitting(true);

        try {
            await peersApi.revokeOffer(createdOffer.offerId);
            setCreatedOffer(null);
            notify("info", "Pairing offer revoked.");
            onChanged?.();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    }

    if (createdOffer !== null) {
        return html`<div class="peer-subview">
            <${SubviewHeader} title="One-time pairing string" onBack=${onBack} />
            <div class="peer-warn-box" role="note">
                <strong>Keep this string private and memory-only.</strong> It expires at
                ${" "}${formatWhen(createdOffer.expiresAt)}, works once, and disappears if this
                server restarts. After your other Pi Pocket redeems it, come back here to compare
                its fingerprint and confirm.
            </div>
            <div class="peer-kv-box">
                <div class="peer-kv-label small muted">This machine's pinned fingerprint</div>
                <div class="peer-fp mono">${overview?.identity?.fingerprint ?? ""}</div>
            </div>
            <div class="peer-kv-box">
                <div class="peer-kv-label small muted">
                    One-time pairing string (paste on the connecting Pi Pocket)
                </div>
                <textarea
                    class="peer-textarea mono peer-pairing-output"
                    rows="4"
                    readonly
                    aria-label="One-time pairing string"
                    value=${createdOffer.pairingString}
                ></textarea>
            </div>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button
                    type="button"
                    class="button primary"
                    onClick=${() =>
                        copyText(createdOffer.pairingString).then(
                            () => notify("info", "Pairing string copied."),
                            () => notify("error", "Could not copy pairing string."),
                        )}
                >
                    Copy pairing string
                </button>
                <button
                    type="button"
                    class="button danger"
                    disabled=${submitting}
                    onClick=${() => void handleRevokeCreated()}
                >
                    Revoke offer
                </button>
                <button type="button" class="button" onClick=${onBack}>Done</button>
            </div>
        </div>`;
    }

    return html`<div class="peer-subview">
        <${SubviewHeader} title="Let another Pi Pocket connect" onBack=${onBack} />
        <div class="peer-warn-box" role="note">
            <strong>Shell-equivalent access:</strong> ${PEER_SHELL_WARNING}
        </div>
        <form class="peer-form" onSubmit=${handleCreate} novalidate>
            <label class="peer-field">
                <span class="small">This Pi Pocket's reachable address</span>
                <input
                    class="peer-input mono"
                    type="text"
                    inputmode="url"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck=${false}
                    placeholder="https://workstation.tailnet.ts.net"
                    value=${endpoint}
                    onInput=${(event) => {
                        setEndpoint(event.currentTarget.value);
                        setAllowTunnel(false);
                    }}
                />
                <span class="muted small">
                    HTTPS is required (Tailscale Serve recommended). Plain HTTP is allowed on
                    loopback only.
                </span>
            </label>
            ${
                tunnelLabel !== null &&
                html`<div class="peer-tunnel-box" role="alert">
                    <p class="small">${formatTunnelWarning(tunnelLabel)}</p>
                    <label class="peer-check-row">
                        <input
                            type="checkbox"
                            checked=${allowTunnel}
                            onChange=${(event) => setAllowTunnel(event.currentTarget.checked)}
                        />
                        <span class="small">
                            I understand ${tunnelLabel} terminates TLS and want to allow this link
                        </span>
                    </label>
                </div>`
            }
            <fieldset class="peer-fieldset">
                <legend class="small">Permission preset</legend>
                <div class="peer-preset-grid">
                    ${PRESETS.map(
                        (item) => html`<button
                            key=${item.id}
                            type="button"
                            class=${`peer-preset-card ${preset === item.id ? "selected" : ""}`}
                            aria-pressed=${preset === item.id}
                            onClick=${() => selectPreset(item.id)}
                        >
                            <span class="peer-preset-top">
                                <strong>${item.name}</strong>
                                ${
                                    item.badge &&
                                    html`<span class="peer-pill muted">${item.badge}</span>`
                                }
                            </span>
                            <span class="small muted">${item.summary}</span>
                        </button>`,
                    )}
                </div>
            </fieldset>
            <fieldset class="peer-fieldset">
                <legend class="small">Scopes (can narrow later, never widen)</legend>
                <div class="peer-check-grid">
                    ${ALL_SCOPES.map(
                        ([scope, label]) => html`<label key=${scope} class="peer-check-row">
                            <input
                                type="checkbox"
                                checked=${scopes.includes(scope)}
                                onChange=${() => toggleScope(scope)}
                            />
                            <span class="small">${label}</span>
                        </label>`,
                    )}
                </div>
            </fieldset>
            <fieldset class="peer-fieldset">
                <legend class="small">Remote Lancet Guard approvals (opt-in only)</legend>
                <label class="peer-check-row">
                    <input
                        type="checkbox"
                        data-peer-approve-opt-in="true"
                        checked=${allowApprove}
                        onChange=${(event) => setAllowApprove(event.currentTarget.checked)}
                    />
                    <span class="small">
                        Allow the paired server's human owner to answer Lancet Guard approvals
                        (<code>approve</code>)
                    </span>
                </label>
                <p class="muted small">
                    Off in every preset by default. Grants only the paired server's authenticated
                    human owner (never agents or guests) the ability to Allow or Deny Lancet Guard
                    requests in sessions started by this link when the exact command and reason can
                    be displayed safely. Existing links never gain this; you can turn it off
                    immediately via Narrow permissions.
                </p>
            </fieldset>
            <fieldset class="peer-fieldset" data-peer-sandbox-only-control="true">
                <legend class="small">Sandbox-only isolation (opt-in only)</legend>
                <label class="peer-check-row">
                    <input
                        type="checkbox"
                        data-peer-offer-sandbox-only="true"
                        checked=${effectiveSandboxOnly}
                        disabled=${!sandboxEligible}
                        onChange=${(event) => {
                            const checked = event.currentTarget.checked;

                            setSandboxOnly(checked);

                            if (checked) {
                                setReach("own");
                                setAllowWorktree(false);
                                setAllowTransfer(false);
                            }
                        }}
                    />
                    <span class="small">
                        Restrict started sessions to empty offline Gondolin sandboxes on this server
                    </span>
                </label>
                ${
                    !sandboxAvailable
                        ? html`<p class="error-box small">
                              Sandbox-only execution is unavailable on this server:
                              ${" "}${sandboxUnavailableReason}
                          </p>`
                        : !sandboxEligible
                          ? html`<p class="muted small">
                                Sandbox-only execution requires the <strong>Orchestrate</strong>
                                ${" "}preset (<code>own</code> session reach and
                                ${" "}<code>start</code> scope). Select Orchestrate above to opt in.
                            </p>`
                          : effectiveSandboxOnly
                            ? html`<p class="peer-info-box small" role="note">
                                  No host folders or git worktrees are shared. Each session started
                                  by this link runs in an empty offline Gondolin sandbox with an
                                  automatic server-assigned sandbox, and cannot be widened back to
                                  host folders later.
                              </p>`
                            : html`<p class="muted small">
                                  Off by default. Opt in to confine every session started by this
                                  link to an empty offline Gondolin sandbox on this server (no host
                                  folders or git worktrees; automatic server-assigned sandbox).
                              </p>`
                }
            </fieldset>
            <fieldset class="peer-fieldset">
                <legend class="small">Git worktree starts (opt-in only)</legend>
                <label class="peer-check-row">
                    <input
                        type="checkbox"
                        data-peer-worktree-opt-in="true"
                        checked=${!effectiveSandboxOnly && allowWorktree && scopes.includes("start")}
                        disabled=${
                            effectiveSandboxOnly ||
                            !scopes.includes("start") ||
                            overview?.worktreeSafety?.safe === false
                        }
                        onChange=${(event) => setAllowWorktree(event.currentTarget.checked)}
                    />
                    <span class="small">
                        Allow isolated B-managed git worktree starts in pinned git repository roots
                    </span>
                </label>
                ${
                    effectiveSandboxOnly
                        ? html`<p class="muted small">
                              Disabled in sandbox-only mode (no host folders or git worktrees are
                              shared).
                          </p>`
                        : overview?.worktreeSafety?.safe === false
                          ? html`<p class="error-box small">
                                Worktree capability is currently off on this server:
                                ${" "}${overview.worktreeSafety.reason}
                            </p>`
                          : html`<p class="muted small">
                                Off in every preset by default. Only selected folders that are
                                actual local git repository roots are eligible (subfolders never
                                expose parent repositories or siblings). Existing links never gain
                                this; you can turn it off immediately via Narrow permissions.
                            </p>`
                }
            </fieldset>
            <fieldset class="peer-fieldset" data-peer-offer-transfer-control="true">
                <legend class="small">Session move (opt-in only)</legend>
                <label class="peer-check-row">
                    <input
                        type="checkbox"
                        data-peer-offer-allow-transfer="true"
                        checked=${effectiveAllowTransfer}
                        disabled=${!transferEligible}
                        onChange=${(event) => setAllowTransfer(event.currentTarget.checked)}
                    />
                    <span class="small">Allow session move to this server</span>
                </label>
                ${
                    preset === "watch"
                        ? html`<p class="muted small">
                              Disabled in Watch preset (read-only links cannot receive moved
                              sessions).
                          </p>`
                        : effectiveSandboxOnly
                          ? html`<p class="muted small">
                                Disabled in sandbox-only mode (session moves are not supported for
                                sandbox-only links).
                            </p>`
                          : !scopes.includes("start")
                            ? html`<p class="muted small">
                                  Requires the <code>start</code> scope.
                              </p>`
                            : html`<p class="muted small">
                                  Off in every preset by default. Allows paired owner to move an
                                  idle session here; requires worktree opt-in for Git changes; never
                                  for agents or guests. Existing links never gain this; you can turn
                                  it off immediately via Narrow permissions.
                              </p>`
                }
            </fieldset>
            <fieldset class="peer-fieldset">
                <legend class="small">Session reach</legend>
                <label class="peer-check-row">
                    <input
                        type="radio"
                        name="peer-reach"
                        checked=${!effectiveSandboxOnly && reach === "all"}
                        disabled=${effectiveSandboxOnly}
                        onChange=${() => setReach("all")}
                    />
                    <span class="small">
                        All ordinary sessions on this machine (excludes PiP, workspaces, and other
                        peers' sessions)
                    </span>
                </label>
                <label class="peer-check-row">
                    <input
                        type="radio"
                        name="peer-reach"
                        checked=${effectiveSandboxOnly || reach === "own"}
                        disabled=${effectiveSandboxOnly}
                        onChange=${() => setReach("own")}
                    />
                    <span class="small">Only sessions this peer link starts</span>
                </label>
                ${
                    effectiveSandboxOnly &&
                    html`<p class="muted small">
                        Locked to <code>own</code> sessions while sandbox-only isolation is enabled.
                    </p>`
                }
            </fieldset>
            <fieldset class="peer-fieldset">
                <legend class="small">Agent access ceiling</legend>
                <label class="peer-check-row">
                    <input
                        type="checkbox"
                        checked=${allowAgents}
                        onChange=${(event) => setAllowAgents(event.currentTarget.checked)}
                    />
                    <span class="small">
                        Allow agents on the connecting machine to use this link
                    </span>
                </label>
                <p class="muted small">
                    Selected by default in Drive and Orchestrate, off in Watch. When enabled on both
                    machines (the connecting machine defaults this on only when both
                    <code>allowAgents</code> and <code>start</code> are granted), the owner's PiP
                    and local Team leads can use this link as scoped:
                    ${" "}${describeAgentScopes(scopes)}; ordinary in-reach reads are allowed only
                    from an eligible owner-only source (shared leads cannot read unrelated sessions;
                    excludes PiP, workspaces, and other peers' sessions); and agents never approve
                    Lancet Guard requests. You can turn this off later via Narrow permissions
                    without re-pairing, never back on.
                </p>
            </fieldset>
            ${
                allowsDrive &&
                (effectiveSandboxOnly
                    ? html`<fieldset class="peer-fieldset">
                          <legend class="small">Sandbox-only execution (no host folders)</legend>
                          <div class="peer-info-box small" role="note">
                              No host folders or git worktrees are shared on a sandbox-only grant.
                              Each started session runs in an empty offline Gondolin sandbox on this
                              server with an automatic server-assigned sandbox.
                          </div>
                      </fieldset>`
                    : html`<fieldset class="peer-fieldset">
                          <legend class="small">Canonical folder labels (only labels leave B)</legend>
                          ${
                              folderRows.length === 0
                                  ? html`<p class="muted small">
                                        No shared folders selected yet. Add at least one label if
                                        this peer may start new sessions.
                                    </p>`
                                  : html`<ul class="peer-mini-list">
                                        ${folderRows.map(
                                            (
                                                row,
                                                index,
                                            ) => html`<li key=${row.label} class="peer-mini-row">
                                                <label class="peer-check-row">
                                                    <input
                                                        type="checkbox"
                                                        checked=${row.selected}
                                                        onChange=${() =>
                                                            setFolderRows((prev) =>
                                                                prev.map((each, i) =>
                                                                    i === index
                                                                        ? {
                                                                              ...each,
                                                                              selected:
                                                                                  !each.selected,
                                                                          }
                                                                        : each,
                                                                ),
                                                            )}
                                                    />
                                                    <span class="small">
                                                        <strong>${row.label}</strong>
                                                        <span class="mono muted">
                                                            ${" "}· ${row.path}
                                                        </span>
                                                    </span>
                                                </label>
                                            </li>`,
                                        )}
                                    </ul>`
                          }
                          <div class="peer-inline-add">
                              <input
                                  class="peer-input"
                                  type="text"
                                  maxlength="60"
                                  placeholder="Label (e.g. App)"
                                  value=${newFolderLabel}
                                  onInput=${(event) => setNewFolderLabel(event.currentTarget.value)}
                              />
                              <input
                                  class="peer-input mono"
                                  type="text"
                                  placeholder="/absolute/local/path"
                                  value=${newFolderPath}
                                  onInput=${(event) => setNewFolderPath(event.currentTarget.value)}
                              />
                              <button type="button" class="button" onClick=${addInlineFolder}>
                                  Add folder
                              </button>
                          </div>
                      </fieldset>`)
            }
            <fieldset class="peer-fieldset">
                <legend class="small">Allowed models (${selectedModels.length} selected)</legend>
                ${
                    allModels.length === 0
                        ? html`<p class="muted small">
                              No models configured on this server yet.
                          </p>`
                        : html`<div class="peer-model-list">
                              ${allModels.map(
                                  (model) => html`<label key=${model.id} class="peer-check-row">
                                      <input
                                          type="checkbox"
                                          checked=${selectedModels.includes(model.id)}
                                          onChange=${() => toggleModel(model.id)}
                                      />
                                      <span class="small mono">${model.id}</span>
                                  </label>`,
                              )}
                          </div>`
                }
            </fieldset>
            <div class="peer-limits-grid">
                <label class="peer-field">
                    <span class="small">Spend limit (USD, optional)</span>
                    <input
                        class="peer-input mono"
                        type="text"
                        inputmode="decimal"
                        placeholder="No cap"
                        value=${maxSpendUsd}
                        onInput=${(event) => setMaxSpendUsd(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Max running sessions</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="1"
                        max="50"
                        value=${maxRunning}
                        onInput=${(event) => setMaxRunning(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Starts / hour</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max="1000"
                        value=${maxStarts}
                        onInput=${(event) => setMaxStarts(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Messages / hour</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max="10000"
                        value=${maxMessages}
                        onInput=${(event) => setMaxMessages(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Offer expires (1–15 min)</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="1"
                        max="15"
                        value=${ttlMinutes}
                        onInput=${(event) => setTtlMinutes(event.currentTarget.value)}
                    />
                </label>
            </div>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button type="submit" class="button primary" disabled=${submitting}>
                    ${submitting ? "Creating offer…" : "Create pairing string"}
                </button>
                <button type="button" class="button" disabled=${submitting} onClick=${onBack}>
                    Cancel
                </button>
            </div>
        </form>
    </div>`;
}

// ─── 2. Home A: Connect using a one-time pairing string ─────────────────────────

export function PeerConnectView({ overview, onBack, onChanged }) {
    const [pairingInput, setPairingInput] = useState("");
    const [allowTunnel, setAllowTunnel] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [probing, setProbing] = useState(false);
    const [error, setError] = useState("");
    const [pairedResult, setPairedResult] = useState(null);
    const [probeMessage, setProbeMessage] = useState("");
    const inputRef = useRef(null);

    // Clear any pasted secret from memory immediately on unmount.
    useEffect(
        () => () => {
            if (inputRef.current) {
                inputRef.current.value = "";
            }
        },
        [],
    );

    const preview = previewPairingString(pairingInput);

    async function handleConnect(event) {
        event.preventDefault();

        if (submitting) {
            return;
        }

        const raw = pairingInput.trim();

        if (raw === "") {
            setError("Paste the one-time pairing string from the other Pi Pocket.");

            return;
        }

        if (preview?.tunnelLabel && !allowTunnel) {
            setError(`Confirm the ${preview.tunnelLabel} TLS warning before connecting.`);

            return;
        }

        setSubmitting(true);
        setError("");

        try {
            const result = await peersApi.pairOutgoing(
                raw,
                Boolean(preview?.tunnelLabel && allowTunnel),
            );

            // Immediately wipe the pairing string from state and DOM input.
            setPairingInput("");

            if (inputRef.current) {
                inputRef.current.value = "";
            }

            setPairedResult(result);
            onChanged?.();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    }

    async function handleProbeNow() {
        const linkId = pairedResult?.link?.linkId;

        if (!linkId || probing) {
            return;
        }

        setProbing(true);
        setProbeMessage("");
        setError("");

        try {
            const res = await peersApi.probeOutgoing(linkId);

            if (res.ok) {
                notify("info", `Connected and verified ${pairedResult.link.peerName}.`);
                onChanged?.();
                onBack();
            } else {
                setProbeMessage(res.message || "Still waiting for confirmation on the peer.");
                onChanged?.();
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setProbing(false);
        }
    }

    if (pairedResult !== null) {
        const link = pairedResult.link;

        return html`<div class="peer-subview">
            <${SubviewHeader} title="Confirm fingerprint on peer" onBack=${onBack} />
            <div class="peer-kv-box">
                <div class="peer-kv-label small muted">
                    Step 1 — Compare this machine's fingerprint on ${link.peerName} and click
                    Confirm there:
                </div>
                <div class="peer-fp mono">${overview?.identity?.fingerprint ?? ""}</div>
            </div>
            <div class="peer-kv-box">
                <div class="peer-kv-label small muted">
                    Step 2 — Verified pinned fingerprint of ${link.peerName}
                </div>
                <div class="peer-fp mono">${link.fingerprint}</div>
                <div class="small muted">
                    Granted scopes: ${(link.ceiling?.scopes ?? []).join(", ") || "none"} · Reach:
                    ${" "}${link.ceiling?.reach === "all" ? "all ordinary sessions" : "own sessions"}
                    ${" "}· Agents:
                    ${" "}${
                        link.ceiling?.allowAgents === true
                            ? link.agentsEnabled === true
                                ? "allowed (on)"
                                : "allowed by peer (off here)"
                            : "off (people only)"
                    }${
                        link.ceiling?.sandboxOnly === true
                            ? " · Sandbox only"
                            : link.ceiling?.allowTransfer === true
                              ? link.ceiling?.allowWorktree === true
                                  ? " · Session move + Git"
                                  : " · Session move"
                              : ""
                    }
                </div>
            </div>
            ${probeMessage !== "" && html`<div class="peer-info-box">${probeMessage}</div>`}
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button
                    type="button"
                    class="button primary"
                    disabled=${probing}
                    onClick=${() => void handleProbeNow()}
                >
                    ${probing ? "Probing…" : "Probe peer now"}
                </button>
                <button type="button" class="button" onClick=${onBack}>Done</button>
            </div>
        </div>`;
    }

    return html`<div class="peer-subview">
        <${SubviewHeader} title="Connect to another Pi Pocket" onBack=${onBack} />
        <div class="peer-warn-box" role="note">
            <strong>Shell-equivalent access:</strong> ${PEER_SHELL_WARNING}
        </div>
        <form class="peer-form" onSubmit=${handleConnect} novalidate>
            <label class="peer-field">
                <span class="small">One-time pairing string from the other Pi Pocket</span>
                <textarea
                    ref=${inputRef}
                    class="peer-textarea mono"
                    rows="3"
                    autocomplete="off"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck=${false}
                    placeholder="pocket-pair-v1:..."
                    value=${pairingInput}
                    onInput=${(event) => {
                        setPairingInput(event.currentTarget.value);
                        setAllowTunnel(false);
                    }}
                ></textarea>
                <span class="muted small">
                    The pairing secret is never stored or logged in this browser and is cleared as
                    soon as you connect.
                </span>
            </label>
            ${
                preview !== null &&
                html`<div class="peer-kv-box">
                    <div class="peer-kv-label small muted">
                        Pinned peer preview (verified before proof is sent)
                    </div>
                    <div class="mono small">${preview.endpoint}</div>
                    <div class="peer-fp mono">${preview.fingerprint}</div>
                </div>`
            }
            ${
                preview?.tunnelLabel &&
                html`<div class="peer-tunnel-box" role="alert">
                    <p class="small">${formatTunnelWarning(preview.tunnelLabel)}</p>
                    <label class="peer-check-row">
                        <input
                            type="checkbox"
                            checked=${allowTunnel}
                            onChange=${(event) => setAllowTunnel(event.currentTarget.checked)}
                        />
                        <span class="small">
                            I understand ${preview.tunnelLabel} terminates TLS and want to connect
                        </span>
                    </label>
                </div>`
            }
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button type="submit" class="button primary" disabled=${submitting}>
                    ${submitting ? "Connecting…" : "Pair with peer"}
                </button>
                <button
                    type="button"
                    class="button"
                    disabled=${submitting}
                    onClick=${() => {
                        setPairingInput("");
                        onBack();
                    }}
                >
                    Cancel
                </button>
            </div>
        </form>
    </div>`;
}

// ─── 3. Server B: Configured canonical folder labels ────────────────────────────

export function PeerFoldersView({ overview, onBack, onChanged }) {
    const [rows, setRows] = useState(() =>
        Object.entries(overview?.configuredFolders ?? {}).map(([label, path]) => ({
            label,
            path,
        })),
    );
    const [label, setLabel] = useState("");
    const [path, setPath] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");

    function addRow() {
        const cleanLabel = label.trim();
        const cleanPath = path.trim();

        if (cleanLabel === "" || cleanPath === "") {
            setError("Enter both a folder label and an absolute local path.");

            return;
        }

        if (rows.some((row) => row.label === cleanLabel)) {
            setError(`Folder label "${cleanLabel}" already exists.`);

            return;
        }

        setError("");
        setRows((prev) => [...prev, { label: cleanLabel, path: cleanPath }]);
        setLabel("");
        setPath("");
    }

    async function handleSave(event) {
        event.preventDefault();

        if (saving) {
            return;
        }

        setSaving(true);
        setError("");

        try {
            const folders = Object.fromEntries(rows.map((row) => [row.label, row.path]));

            await peersApi.saveFolders(folders);
            notify("info", "Saved shared folder labels.");
            onChanged?.();
            onBack();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    }

    return html`<div class="peer-subview">
        <${SubviewHeader} title="Shared folder labels on this server" onBack=${onBack} />
        <p class="muted small">
            Peers see only the canonical label (never the local filesystem path). Changing defaults
            here applies to future pairings; existing links keep their pinned folder bindings.
        </p>
        <form class="peer-form" onSubmit=${handleSave} novalidate>
            ${
                rows.length === 0
                    ? html`<p class="muted small">No folder labels configured yet.</p>`
                    : html`<ul class="peer-mini-list">
                          ${rows.map(
                              (row, index) => html`<li key=${row.label} class="peer-mini-row">
                                  <div>
                                      <strong>${row.label}</strong>
                                      <div class="mono muted small">${row.path}</div>
                                  </div>
                                  <button
                                      type="button"
                                      class="button small"
                                      onClick=${() =>
                                          setRows((prev) => prev.filter((_, i) => i !== index))}
                                  >
                                      Remove
                                  </button>
                              </li>`,
                          )}
                      </ul>`
            }
            <div class="peer-inline-add">
                <input
                    class="peer-input"
                    type="text"
                    maxlength="60"
                    placeholder="Label (e.g. Backend)"
                    value=${label}
                    onInput=${(event) => setLabel(event.currentTarget.value)}
                />
                <input
                    class="peer-input mono"
                    type="text"
                    placeholder="/home/user/project"
                    value=${path}
                    onInput=${(event) => setPath(event.currentTarget.value)}
                />
                <button type="button" class="button" onClick=${addRow}>Add</button>
            </div>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button type="submit" class="button primary" disabled=${saving}>
                    ${saving ? "Saving…" : "Save folders"}
                </button>
                <button type="button" class="button" disabled=${saving} onClick=${onBack}>
                    Cancel
                </button>
            </div>
        </form>
    </div>`;
}

// ─── 4. Server B: Narrow an incoming link's ceiling ─────────────────────────────

export function PeerNarrowView({ link, sandboxAvailability, onBack, onChanged }) {
    const c = link.ceiling;
    const alreadySandboxOnly = c.sandboxOnly === true;
    const resolvedSandboxAvailability = sandboxAvailability ?? {
        available: false,
        reason: "Gondolin sandboxes are unavailable on this server.",
    };
    const sandboxAvailable = resolvedSandboxAvailability.available === true;
    const sandboxUnavailableReason =
        resolvedSandboxAvailability.reason || "Gondolin sandboxes are unavailable on this server.";

    const [scopes, setScopes] = useState([...c.scopes]);
    const [reach, setReach] = useState(c.reach);
    const [folders, setFolders] = useState([...c.folders]);
    const [models, setModels] = useState([...c.models]);
    const [maxSpendUsd, setMaxSpendUsd] = useState(
        c.maxSpendUsd === null ? "" : String(c.maxSpendUsd),
    );
    const [maxRunning, setMaxRunning] = useState(String(c.maxRunningSessions));
    const [maxStarts, setMaxStarts] = useState(String(c.maxStartsPerHour));
    const [maxMessages, setMaxMessages] = useState(String(c.maxMessagesPerHour));
    const [allowAgents, setAllowAgents] = useState(c.allowAgents === true);
    const [allowWorktree, setAllowWorktree] = useState(c.allowWorktree === true);
    const [allowTransfer, setAllowTransfer] = useState(c.allowTransfer === true);
    const [sandboxOnly, setSandboxOnly] = useState(alreadySandboxOnly);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");

    const canNarrowToSandbox = !alreadySandboxOnly && sandboxAvailable && scopes.includes("start");
    const effectiveSandboxOnly = alreadySandboxOnly || (sandboxOnly && canNarrowToSandbox);
    const effectiveReach = effectiveSandboxOnly ? "own" : reach;
    const effectiveFolders = effectiveSandboxOnly ? [] : folders;
    const effectiveAllowWorktree =
        !effectiveSandboxOnly &&
        c.allowWorktree === true &&
        allowWorktree &&
        scopes.includes("start");
    const canKeepTransfer =
        c.allowTransfer === true && !effectiveSandboxOnly && scopes.includes("start");
    const effectiveAllowTransfer = canKeepTransfer && allowTransfer;

    async function handleSave(event) {
        event.preventDefault();

        if (saving) {
            return;
        }

        const spendStr = maxSpendUsd.trim();
        let nextSpend = null;

        if (spendStr !== "") {
            const num = Number(spendStr);

            if (!Number.isFinite(num) || num < 0) {
                setError("Spend cap must be a non-negative number.");

                return;
            }

            nextSpend = num;
        }

        setSaving(true);
        setError("");

        const nextCeiling = effectiveSandboxOnly
            ? {
                  scopes,
                  reach: "own",
                  folders: [],
                  models,
                  maxSpendUsd: nextSpend,
                  maxRunningSessions: Number(maxRunning),
                  maxStartsPerHour: Number(maxStarts),
                  maxMessagesPerHour: Number(maxMessages),
                  allowAgents: c.allowAgents === true && allowAgents,
                  allowWorktree: false,
                  allowTransfer: false,
                  sandboxOnly: true,
              }
            : {
                  scopes,
                  reach: effectiveReach,
                  folders: effectiveFolders,
                  models,
                  maxSpendUsd: nextSpend,
                  maxRunningSessions: Number(maxRunning),
                  maxStartsPerHour: Number(maxStarts),
                  maxMessagesPerHour: Number(maxMessages),
                  allowAgents: c.allowAgents === true && allowAgents,
                  ...(effectiveAllowWorktree ? { allowWorktree: true } : {}),
                  ...(effectiveAllowTransfer ? { allowTransfer: true } : {}),
              };

        try {
            const res = await peersApi.narrowIncoming(link.linkId, nextCeiling);

            notify(
                res?.cleanupComplete === false ? "warning" : "info",
                res?.cleanupComplete === false
                    ? `Permissions narrowed for ${link.peerName}, but background queue cleanup reported a warning.`
                    : `Permissions narrowed for ${link.peerName}.`,
            );
            onChanged?.();
            onBack();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    }

    return html`<div class="peer-subview">
        <${SubviewHeader} title=${`Narrow ${link.peerName}`} onBack=${onBack} />
        <p class="muted small">
            Ceilings only narrow without a new pairing; removing a scope, folder, or model or
            lowering a limit takes effect immediately. To widen permissions, revoke and pair again.
        </p>
        <form class="peer-form" onSubmit=${handleSave} novalidate>
            <fieldset class="peer-fieldset">
                <legend class="small">Allowed scopes</legend>
                <div class="peer-check-grid">
                    ${c.scopes.map(
                        (scope) => html`<label key=${scope} class="peer-check-row">
                            <input
                                type="checkbox"
                                data-narrow-scope=${scope}
                                checked=${scopes.includes(scope)}
                                onChange=${() => {
                                    if (
                                        !alreadySandboxOnly &&
                                        scope === "start" &&
                                        scopes.includes("start")
                                    ) {
                                        setSandboxOnly(false);
                                    }

                                    setScopes((prev) =>
                                        prev.includes(scope)
                                            ? prev.filter((item) => item !== scope)
                                            : [...prev, scope],
                                    );
                                }}
                            />
                            <span class="small">
                                ${
                                    scope === "approve"
                                        ? "approve (Lancet Guard approvals — unchecking revokes immediately)"
                                        : scope
                                }
                            </span>
                        </label>`,
                    )}
                </div>
                ${
                    !c.scopes.includes("approve") &&
                    html`<p class="muted small">
                        Remote Lancet Guard approvals are off on this link (cannot be added without
                        a new pairing).
                    </p>`
                }
            </fieldset>
            ${
                alreadySandboxOnly
                    ? html`<fieldset class="peer-fieldset" data-peer-narrow-sandbox-locked="true">
                          <legend class="small">Sandbox-only isolation (locked)</legend>
                          <p class="peer-info-box small" role="note">
                              Sandbox-only isolation is active on this link: started sessions run in
                              empty offline Gondolin sandboxes with no host folders or git
                              worktrees. It cannot be widened back to host folders — to widen
                              permissions, revoke this link and pair again.
                          </p>
                      </fieldset>`
                    : html`<fieldset class="peer-fieldset" data-peer-narrow-sandbox-control="true">
                          <legend class="small">Sandbox-only isolation (monotonic narrowing)</legend>
                          <label class="peer-check-row">
                              <input
                                  type="checkbox"
                                  data-peer-narrow-sandbox-only="true"
                                  checked=${sandboxOnly && canNarrowToSandbox}
                                  disabled=${!canNarrowToSandbox}
                                  onChange=${(event) => {
                                      const checked = event.currentTarget.checked;

                                      setSandboxOnly(checked);

                                      if (checked) {
                                          setReach("own");
                                          setAllowWorktree(false);
                                          setAllowTransfer(false);
                                      }
                                  }}
                              />
                              <span class="small">
                                  Narrow to sandbox-only (empty offline Gondolin sandboxes, no host
                                  folders)
                              </span>
                          </label>
                          ${
                              !sandboxAvailable
                                  ? html`<p class="error-box small">
                                        Sandbox-only execution is unavailable on this server:
                                        ${" "}${sandboxUnavailableReason}
                                    </p>`
                                  : !scopes.includes("start")
                                    ? html`<p class="muted small">
                                          Narrowing to sandbox-only requires keeping the
                                          ${" "}<code>start</code> scope enabled.
                                      </p>`
                                    : effectiveSandboxOnly
                                      ? html`<p class="peer-warn-box small" role="note">
                                            Narrowing to sandbox-only removes host folder and git
                                            worktree access, locks reach to <code>own</code>, blocks
                                            earlier non-sandbox sessions on this link, and cannot be
                                            undone without revoking and re-pairing.
                                        </p>`
                                      : html`<p class="muted small">
                                            Opt in to remove host folder access, block earlier
                                            non-sandbox sessions on this link, and confine future
                                            starts to empty offline Gondolin sandboxes on this
                                            server. Cannot be undone without re-pairing.
                                        </p>`
                          }
                      </fieldset>`
            }
            <fieldset class="peer-fieldset">
                <legend class="small">Reach</legend>
                ${
                    c.reach === "all" &&
                    !alreadySandboxOnly &&
                    html`<label class="peer-check-row">
                        <input
                            type="radio"
                            name="narrow-reach"
                            checked=${effectiveReach === "all"}
                            disabled=${effectiveSandboxOnly}
                            onChange=${() => setReach("all")}
                        />
                        <span class="small">All ordinary sessions</span>
                    </label>`
                }
                <label class="peer-check-row">
                    <input
                        type="radio"
                        name="narrow-reach"
                        checked=${effectiveReach === "own"}
                        disabled=${effectiveSandboxOnly}
                        onChange=${() => setReach("own")}
                    />
                    <span class="small">Own sessions only</span>
                </label>
            </fieldset>
            <fieldset class="peer-fieldset">
                <legend class="small">Git worktree starts</legend>
                ${
                    alreadySandboxOnly
                        ? html`<p class="muted small">
                              Git worktree starts are disabled while sandbox-only isolation is
                              active.
                          </p>`
                        : c.allowWorktree === true
                          ? html`<label class="peer-check-row">
                                    <input
                                        type="checkbox"
                                        data-narrow-worktree="true"
                                        checked=${effectiveAllowWorktree}
                                        disabled=${effectiveSandboxOnly || !scopes.includes("start")}
                                        onChange=${(event) =>
                                            setAllowWorktree(event.currentTarget.checked)}
                                    />
                                    <span class="small">
                                        Allow git worktree starts in pinned git repository roots
                                    </span>
                                </label>
                                <p class="muted small">
                                    ${
                                        effectiveSandboxOnly
                                            ? "Disabled when narrowing to sandbox-only."
                                            : "Unchecking immediately disables worktree starts on this link and cannot be re-enabled without a new pairing."
                                    }
                                </p>`
                          : html`<p class="muted small">
                                Git worktree starts are off on this link (cannot be added without a
                                new pairing).
                            </p>`
                }
            </fieldset>
            <fieldset class="peer-fieldset" data-peer-narrow-transfer-control="true">
                <legend class="small">Session move</legend>
                <label class="peer-check-row">
                    <input
                        type="checkbox"
                        data-peer-narrow-allow-transfer="true"
                        checked=${effectiveAllowTransfer}
                        disabled=${!canKeepTransfer}
                        onChange=${(event) => setAllowTransfer(event.currentTarget.checked)}
                    />
                    <span class="small">Allow session move to this server</span>
                </label>
                <p class="muted small">
                    ${
                        alreadySandboxOnly
                            ? "Session move is disabled while sandbox-only isolation is active."
                            : c.allowTransfer !== true
                              ? "Session move is off on this link (cannot be added without a new pairing)."
                              : effectiveSandboxOnly
                                ? "Disabled when narrowing to sandbox-only."
                                : !scopes.includes("start")
                                  ? "Disabled when the start scope is unchecked."
                                  : "Unchecking immediately disables session moves on this link and cannot be re-enabled without a new pairing."
                    }
                </p>
            </fieldset>
            <fieldset class="peer-fieldset">
                <legend class="small">Agent access ceiling</legend>
                ${
                    c.allowAgents === true
                        ? html`<label class="peer-check-row">
                                  <input
                                      type="checkbox"
                                      checked=${allowAgents}
                                      onChange=${(event) =>
                                          setAllowAgents(event.currentTarget.checked)}
                                  />
                                  <span class="small">
                                      Allow agents on ${link.peerName} to use this link
                                      (${describeAgentScopes(scopes)}; ordinary in-reach reads only
                                      from an eligible owner-only source; shared leads cannot read
                                      unrelated sessions; agents never approve Lancet Guard
                                      requests)
                                  </span>
                              </label>
                              <p class="muted small">
                                  Unchecking immediately blocks all agent calls on this link and
                                  cannot be re-enabled without a new pairing.
                              </p>`
                        : html`<p class="muted small">
                              Agent access is disabled by this link's ceiling (people only; cannot
                              be widened without a new pairing).
                          </p>`
                }
            </fieldset>
            ${
                !alreadySandboxOnly &&
                c.folders.length > 0 &&
                html`<fieldset class="peer-fieldset">
                    <legend class="small">Allowed folder labels</legend>
                    <div class="peer-check-grid">
                        ${c.folders.map(
                            (label) => html`<label key=${label} class="peer-check-row">
                                <input
                                    type="checkbox"
                                    checked=${!effectiveSandboxOnly && folders.includes(label)}
                                    disabled=${effectiveSandboxOnly}
                                    onChange=${() =>
                                        setFolders((prev) =>
                                            prev.includes(label)
                                                ? prev.filter((item) => item !== label)
                                                : [...prev, label],
                                        )}
                                />
                                <span class="small">${label}</span>
                            </label>`,
                        )}
                    </div>
                    ${
                        effectiveSandboxOnly &&
                        html`<p class="muted small">
                            All host folder access is removed when narrowing to sandbox-only.
                        </p>`
                    }
                </fieldset>`
            }
            ${
                c.models.length > 0 &&
                html`<fieldset class="peer-fieldset">
                    <legend class="small">Allowed models</legend>
                    <div class="peer-model-list">
                        ${c.models.map(
                            (id) => html`<label key=${id} class="peer-check-row">
                                <input
                                    type="checkbox"
                                    checked=${models.includes(id)}
                                    onChange=${() =>
                                        setModels((prev) =>
                                            prev.includes(id)
                                                ? prev.filter((item) => item !== id)
                                                : [...prev, id],
                                        )}
                                />
                                <span class="small mono">${id}</span>
                            </label>`,
                        )}
                    </div>
                </fieldset>`
            }
            <div class="peer-limits-grid">
                <label class="peer-field">
                    <span class="small">
                        Spend cap USD (${c.maxSpendUsd === null ? "currently no cap" : `max ${formatUsd(c.maxSpendUsd)}`})
                    </span>
                    <input
                        class="peer-input mono"
                        type="text"
                        inputmode="decimal"
                        placeholder=${c.maxSpendUsd === null ? "No cap" : String(c.maxSpendUsd)}
                        value=${maxSpendUsd}
                        onInput=${(event) => setMaxSpendUsd(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Max running (≤ ${c.maxRunningSessions})</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="1"
                        max=${c.maxRunningSessions}
                        value=${maxRunning}
                        onInput=${(event) => setMaxRunning(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Starts / hr (≤ ${c.maxStartsPerHour})</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${c.maxStartsPerHour}
                        value=${maxStarts}
                        onInput=${(event) => setMaxStarts(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Messages / hr (≤ ${c.maxMessagesPerHour})</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${c.maxMessagesPerHour}
                        value=${maxMessages}
                        onInput=${(event) => setMaxMessages(event.currentTarget.value)}
                    />
                </label>
            </div>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button type="submit" class="button primary" disabled=${saving}>
                    ${saving ? "Saving…" : "Apply narrowed ceiling"}
                </button>
                <button type="button" class="button" disabled=${saving} onClick=${onBack}>
                    Cancel
                </button>
            </div>
        </form>
    </div>`;
}

// ─── 5. Home A: Update outgoing address + review + probe recovery ───────────────

export function PeerEndpointView({ link, onBack, onChanged }) {
    const [endpoint, setEndpoint] = useState(link.endpoint ?? "");
    const [allowTunnel, setAllowTunnel] = useState(link.allowTlsTerminatingTunnel === true);
    const [review, setReview] = useState(null);
    const [busy, setBusy] = useState(false);
    const [updatedNeedsProbe, setUpdatedNeedsProbe] = useState(false);
    const [error, setError] = useState("");

    async function handleReview() {
        if (busy) {
            return;
        }

        setBusy(true);
        setError("");

        try {
            const res = await peersApi.reviewEndpoint(link.linkId, endpoint.trim(), allowTunnel);

            setReview(res.review);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    }

    async function handleSave(event) {
        event.preventDefault();

        if (busy) {
            return;
        }

        setBusy(true);
        setError("");

        try {
            const rev = await peersApi.reviewEndpoint(link.linkId, endpoint.trim(), allowTunnel);

            setReview(rev.review);

            if (!rev.review.allowed) {
                setError(rev.review.message || "Address change is not allowed.");

                return;
            }

            await peersApi.updateEndpoint(link.linkId, endpoint.trim(), allowTunnel);
            setUpdatedNeedsProbe(true);
            notify(
                "info",
                `Address updated for ${link.peerName}. Probe required before sending data.`,
            );
            onChanged?.();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    }

    async function handleProbe() {
        setBusy(true);
        setError("");

        try {
            const res = await peersApi.probeOutgoing(link.linkId);

            if (res.ok) {
                notify("info", `Verified new address for ${link.peerName}.`);
                onChanged?.();
                onBack();
            } else {
                setError(res.message || "Probe did not verify the peer yet.");
                onChanged?.();
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    }

    const detectedTunnel = review?.tlsTerminatingTunnel ?? detectTunnelLabel(endpoint);

    return html`<div class="peer-subview">
        <${SubviewHeader} title=${`Update address · ${link.peerName}`} onBack=${onBack} />
        <p class="muted small">
            An address is only a hint — the pinned key decides identity. Downgrading from
            <code>https</code> to <code>http</code> is refused, and no content is sent until a
            signed empty probe succeeds at the new address.
        </p>
        <div class="peer-kv-box">
            <div class="peer-kv-label small muted">Pinned key fingerprint</div>
            <div class="peer-fp mono">${link.fingerprint}</div>
        </div>
        ${
            updatedNeedsProbe
                ? html`<div class="peer-info-box">
                          Address saved. Run a signed empty probe to verify ${link.peerName} answers
                          with its pinned key before resuming relay traffic.
                      </div>
                      ${error !== "" && html`<div class="error-box">${error}</div>`}
                      <div class="peer-actions-row">
                          <button
                              type="button"
                              class="button primary"
                              disabled=${busy}
                              onClick=${() => void handleProbe()}
                          >
                              ${busy ? "Probing…" : "Probe new address"}
                          </button>
                          <button type="button" class="button" onClick=${onBack}>Done</button>
                      </div>`
                : html`<form class="peer-form" onSubmit=${handleSave} novalidate>
                      <label class="peer-field">
                          <span class="small">Peer address</span>
                          <input
                              class="peer-input mono"
                              type="text"
                              inputmode="url"
                              autocapitalize="none"
                              autocorrect="off"
                              spellcheck=${false}
                              value=${endpoint}
                              onInput=${(event) => {
                                  setEndpoint(event.currentTarget.value);
                                  setReview(null);
                              }}
                          />
                      </label>
                      ${
                          detectedTunnel !== null &&
                          html`<div class="peer-tunnel-box" role="alert">
                              <p class="small">
                                  ${review?.tunnelWarning ?? formatTunnelWarning(detectedTunnel)}
                              </p>
                              <label class="peer-check-row">
                                  <input
                                      type="checkbox"
                                      checked=${allowTunnel}
                                      onChange=${(event) =>
                                          setAllowTunnel(event.currentTarget.checked)}
                                  />
                                  <span class="small">
                                      Allow ${detectedTunnel} (TLS terminates at third party)
                                  </span>
                              </label>
                          </div>`
                      }
                      ${
                          review?.downgrade &&
                          html`<div class="error-box">
                              Downgrading from HTTPS to plain HTTP is forbidden for a paired peer.
                          </div>`
                      }
                      ${error !== "" && html`<div class="error-box">${error}</div>`}
                      <div class="peer-actions-row">
                          <button
                              type="button"
                              class="button"
                              disabled=${busy}
                              onClick=${() => void handleReview()}
                          >
                              Check address
                          </button>
                          <button type="submit" class="button primary" disabled=${busy}>
                              ${busy ? "Updating…" : "Save address"}
                          </button>
                          <button type="button" class="button" disabled=${busy} onClick=${onBack}>
                              Cancel
                          </button>
                      </div>
                  </form>`
        }
    </div>`;
}

// ─── 6. Peer audit / activity view ──────────────────────────────────────────────

export function PeerAuditView({ onBack }) {
    const [loading, setLoading] = useState(true);
    const [records, setRecords] = useState([]);
    const [error, setError] = useState("");

    async function load() {
        setLoading(true);
        setError("");

        try {
            const res = await peersApi.audit(100);

            setRecords(Array.isArray(res?.records) ? [...res.records].reverse() : []);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    }

    useEffect(() => {
        void load();
    }, []);

    return html`<div class="peer-subview">
        <${SubviewHeader} title="Peer activity log" onBack=${onBack} />
        <p class="muted small">
            Redacted events from <code>x.pocket-peers/audit.jsonl</code> (newest first). Secrets and
            pairing strings are never recorded.
        </p>
        ${
            loading
                ? html`<${Loader} label="Loading peer activity" />`
                : error !== ""
                  ? html`<div class="error-box">${error}</div>`
                  : records.length === 0
                    ? html`<p class="muted small">No peer activity recorded yet.</p>`
                    : html`<ul class="peer-audit-list">
                          ${records.map(
                              (entry, index) => html`<li
                                  key=${`${entry.at}:${index}`}
                                  class="peer-audit-row"
                              >
                                  <div class="peer-audit-meta small muted">
                                      <span title=${formatWhen(entry.at)}>${timeAgo(entry.at)}</span>
                                      ${entry.direction && html`<span> · ${entry.direction}</span>`}
                                      ${entry.peerName && html`<span> · ${entry.peerName}</span>`}
                                  </div>
                                  <div class="small">
                                      <strong>${entry.event}</strong>
                                      ${entry.op && html`<span class="mono"> · ${entry.op}</span>`}
                                      ${
                                          entry.code &&
                                          html`<span class="peer-pill warn"> ${entry.code}</span>`
                                      }
                                  </div>
                                  ${
                                      entry.reason &&
                                      html`<div class="muted small">${entry.reason}</div>`
                                  }
                              </li>`,
                          )}
                      </ul>`
        }
        <div class="peer-actions-row">
            <button type="button" class="button" onClick=${() => void load()}>Refresh</button>
            <button type="button" class="button" onClick=${onBack}>Done</button>
        </div>
    </div>`;
}
