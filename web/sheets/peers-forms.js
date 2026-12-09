// Owner-only P1 Peers management subviews inside the Machines sheet:
// B offer creation (minimal default flow + collapsible Advanced), A connect + auto-ready
// verification, B folder bindings, B ceiling narrowing, A endpoint update, and peer audit activity.
// Never persists or logs pairing strings, proofs, or secrets client-side.
import { useEffect, useRef, useState } from "preact/hooks";
import { onPageVisibility, pageVisible } from "../host.js";
import {
    classifyAutoProbeError,
    classifyAutoProbeResult,
    detectBrowserHttpsOrigin,
    detectTunnelLabel,
    formatPeerGrantSummary,
    formatTunnelWarning,
    formatUsd,
    isLoopbackUrl,
    PEER_AUTO_PROBE_DEADLINE_MS,
    PEER_AUTO_PROBE_MAX_ATTEMPTS,
    PEER_AUTO_PROBE_MAX_TRANSIENT_ERRORS,
    PEER_AUTO_PROBE_PENDING_DELAYS_MS,
    PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS,
    PEER_SHELL_WARNING,
    peersApi,
    previewPairingString,
} from "../peers-store.js";
import { notify, store } from "../store.js";
import { copyText, formatWhen, html, Icon, Loader, timeAgo } from "../ui.js";

const MAX_OPTIONAL_LIMIT = 1_000_000;

function parseOptionalSpendInput(raw) {
    const trimmed = String(raw ?? "").trim();

    if (trimmed === "") {
        return { ok: true, value: null };
    }

    const num = Number(trimmed);

    if (!Number.isFinite(num) || num < 0 || num > MAX_OPTIONAL_LIMIT) {
        return {
            ok: false,
            error: `Spend limit must be blank (no limit) or a non-negative USD number up to ${MAX_OPTIONAL_LIMIT}.`,
        };
    }

    return { ok: true, value: num };
}

function parseOptionalIntLimitInput(raw, label) {
    const trimmed = String(raw ?? "").trim();

    if (trimmed === "") {
        return { ok: true, value: null };
    }

    const num = Number(trimmed);

    if (!Number.isSafeInteger(num) || num < 0 || num > MAX_OPTIONAL_LIMIT) {
        return {
            ok: false,
            error: `${label} must be blank (no limit) or an integer between 0 and ${MAX_OPTIONAL_LIMIT}.`,
        };
    }

    return { ok: true, value: num };
}

const PRESETS = [
    {
        id: "drive",
        name: "Drive",
        badge: "Suggested",
        summary:
            "View, start, and steer ordinary sessions · agents allowed by default (approvals & worktrees off)",
        scopes: ["list", "read", "start", "message", "stop"],
        reach: "all",
        allowAgents: true,
    },
    {
        id: "orchestrate",
        name: "Orchestrate",
        badge: null,
        summary:
            "Start and drive only sessions this link creates · agents allowed by default (approvals & worktrees off)",
        scopes: ["list", "read", "start", "message", "stop"],
        reach: "own",
        allowAgents: true,
    },
    {
        id: "watch",
        name: "Watch",
        badge: "Read-only",
        summary: "View ordinary sessions only · changes nothing · people only by default",
        scopes: ["list", "read"],
        reach: "all",
        allowAgents: false,
    },
];

const ALL_SCOPES = [
    ["list", "List sessions"],
    ["read", "Read transcripts"],
    ["start", "Start sessions"],
    ["message", "Send messages"],
    ["stop", "Stop & archive"],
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

function SubviewHeader({ title, onBack }) {
    return html`<div class="peer-subhead">
        <button type="button" class="button small ghost" onClick=${onBack}>
            <${Icon} name="back" size=${15} /> Back
        </button>
        <h3 class="peer-subhead-title">${title}</h3>
    </div>`;
}

function modelCatalogList(extraIds) {
    const seen = new Set();
    const out = [];

    for (const model of store.state.models ?? []) {
        const id = `${model.provider}/${model.id}`;

        if (!seen.has(id)) {
            seen.add(id);
            out.push({ id, name: model.name || id });
        }
    }

    for (const id of extraIds ?? []) {
        if (typeof id === "string" && id !== "" && !seen.has(id)) {
            seen.add(id);
            out.push({ id, name: id });
        }
    }

    return out;
}

function modelDisplayName(id, allModels) {
    return allModels.find((item) => item.id === id)?.name || id;
}

function resolveAutoOfferEndpoint(serverEndpoint, browserHttpsOrigin) {
    const hasServerUrl =
        typeof serverEndpoint?.url === "string" && serverEndpoint.url.trim() !== "";
    const isDirectTailnet =
        hasServerUrl &&
        (serverEndpoint.source === "direct-tailnet" ||
            serverEndpoint.transportMode === "tailnet-pin");

    if (hasServerUrl && !isDirectTailnet) {
        return {
            url: serverEndpoint.url.trim(),
            source: serverEndpoint.source ?? "configured",
            transportMode: "https",
        };
    }

    if (browserHttpsOrigin !== "" && detectTunnelLabel(browserHttpsOrigin) === null) {
        return {
            url: browserHttpsOrigin,
            source: "browser",
            transportMode: "https",
        };
    }

    if (isDirectTailnet) {
        return {
            url: serverEndpoint.url.trim(),
            source: "direct-tailnet",
            transportMode: "tailnet-pin",
        };
    }

    if (browserHttpsOrigin !== "") {
        return {
            url: browserHttpsOrigin,
            source: "browser",
            transportMode: "https",
        };
    }

    return null;
}

// ─── 1. Server B: Create one-time pairing code & confirm in place ───────────────

export function PeerOfferView({ overview, onBack, onChanged }) {
    const initialPreset = PRESETS[0];
    const pairingDefaults = overview?.pairingDefaults ?? null;
    const machineName = pairingDefaults?.machineName ?? "this Pi Pocket";
    const serverEndpoint = pairingDefaults?.endpoint ?? null;
    const browserHttpsOrigin = detectBrowserHttpsOrigin();
    const autoEndpoint = resolveAutoOfferEndpoint(serverEndpoint, browserHttpsOrigin);
    const autoEndpointUrl = autoEndpoint?.url ?? "";
    const hasKnownEndpoint = autoEndpointUrl !== "";

    const configuredFolders = overview?.configuredFolders ?? {};
    const configuredFolderEntries = Object.entries(configuredFolders);
    const defaultFolder = pairingDefaults?.folder ?? null;
    const defaultModels = Array.isArray(overview?.defaultModels) ? overview.defaultModels : [];
    const modelPolicy = pairingDefaults?.modelPolicy ?? null;
    const policySource =
        modelPolicy?.source ?? (defaultModels.length > 0 ? "subagent_models" : "unset");
    const policyModels = Array.isArray(modelPolicy?.models) ? modelPolicy.models : defaultModels;
    const allModels = modelCatalogList([...policyModels, ...defaultModels]);

    const sandboxAvailability = overview?.sandboxAvailability ?? {
        available: false,
        reason: "Gondolin sandboxes are unavailable on this server.",
    };
    const sandboxAvailable = sandboxAvailability.available === true;
    const sandboxUnavailableReason =
        sandboxAvailability.reason || "Gondolin sandboxes are unavailable on this server.";

    const [endpoint, setEndpoint] = useState(autoEndpointUrl);
    const [endpointEdited, setEndpointEdited] = useState(false);
    const [allowTunnel, setAllowTunnel] = useState(false);
    const [preset, setPreset] = useState(initialPreset.id);
    const [scopes, setScopes] = useState([...initialPreset.scopes]);
    const [allowApprove, setAllowApprove] = useState(false);
    const [allowWorktree, setAllowWorktree] = useState(false);
    const [allowTransfer, setAllowTransfer] = useState(false);
    const [sandboxOnly, setSandboxOnly] = useState(false);
    const [reach, setReach] = useState(initialPreset.reach);
    const [allowAgents, setAllowAgents] = useState(initialPreset.allowAgents === true);
    const [folderRows, setFolderRows] = useState(() => {
        if (configuredFolderEntries.length > 0) {
            return configuredFolderEntries.map(([label, path]) => ({
                label,
                path,
                selected: true,
                isDefaultWorkspace: false,
            }));
        }

        if (defaultFolder?.available === true) {
            return [
                {
                    label: defaultFolder.label,
                    path: defaultFolder.path,
                    selected: true,
                    isDefaultWorkspace: true,
                },
            ];
        }

        return [];
    });
    const [newFolderLabel, setNewFolderLabel] = useState("");
    const [newFolderPath, setNewFolderPath] = useState("");
    // Strictly bounded: never silently defaults a clean multi-model profile to all catalog models.
    const [selectedModels, setSelectedModels] = useState(() => [...policyModels]);
    const [modelsCustomized, setModelsCustomized] = useState(false);
    const [maxSpendUsd, setMaxSpendUsd] = useState("");
    const [maxRunning, setMaxRunning] = useState("");
    const [maxStarts, setMaxStarts] = useState("");
    const [maxMessages, setMaxMessages] = useState("");
    const [ttlMinutes, setTtlMinutes] = useState("10");
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState("");
    // Ephemeral one-time offer kept strictly in component memory; cleared on unmount / revoke.
    const [createdOffer, setCreatedOffer] = useState(null);
    const [pendingMatch, setPendingMatch] = useState(null);
    const [confirmBusy, setConfirmBusy] = useState(null);

    const trimmedEndpoint = endpoint.trim();
    const isDirectTailnetOffer =
        autoEndpoint?.source === "direct-tailnet" &&
        (!endpointEdited || trimmedEndpoint === autoEndpointUrl);
    const tunnelLabel = isDirectTailnetOffer ? null : detectTunnelLabel(endpoint);
    const endpointIsLoopback = isLoopbackUrl(endpoint);
    const allowsDrive = scopes.includes("start") || scopes.includes("message");
    const sandboxEligible =
        sandboxAvailable && preset === "orchestrate" && scopes.includes("start") && reach === "own";
    const effectiveSandboxOnly = sandboxOnly && sandboxEligible;
    const transferEligible =
        preset !== "watch" && !effectiveSandboxOnly && scopes.includes("start");
    const effectiveAllowTransfer = allowTransfer && transferEligible;
    const selectedFolderRows = folderRows.filter((row) => row.selected);
    const showCleanModelPicker =
        allowsDrive && policySource === "unset" && !modelsCustomized && allModels.length > 0;

    useEffect(() => {
        if (!endpointEdited && autoEndpointUrl !== "") {
            setEndpoint(autoEndpointUrl);
        }
    }, [autoEndpointUrl, endpointEdited]);

    // While an offer is active on screen, watch for redemption so B's owner can confirm in place.
    useEffect(() => {
        if (createdOffer === null || pendingMatch !== null) {
            return undefined;
        }

        let cancelled = false;
        let timer = null;
        let attempt = 0;

        async function checkRedeemed() {
            if (cancelled) {
                return;
            }

            if (typeof document !== "undefined" && document.hidden) {
                timer = setTimeout(() => void checkRedeemed(), 2500);

                return;
            }

            try {
                const data = await peersApi.overview();

                if (cancelled) {
                    return;
                }

                const match = (data?.pendingConfirmations ?? []).find(
                    (item) => item.offerId === createdOffer.offerId,
                );

                if (match) {
                    setPendingMatch(match);
                    onChanged?.();

                    return;
                }

                const stillOpen = (data?.offers ?? []).some(
                    (item) => item.offerId === createdOffer.offerId,
                );

                if (!stillOpen) {
                    onChanged?.();

                    return;
                }
            } catch {
                // Keep polling calmly on transient local fetch errors.
            }

            attempt += 1;
            const delay = attempt < 6 ? 1200 : 2500;

            timer = setTimeout(() => void checkRedeemed(), delay);
        }

        timer = setTimeout(() => void checkRedeemed(), 1200);

        return () => {
            cancelled = true;

            if (timer !== null) {
                clearTimeout(timer);
            }
        };
    }, [createdOffer?.offerId, pendingMatch === null]);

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

        if (chosen.id === "watch") {
            setMaxRunning("0");
            setMaxStarts("0");
            setMaxMessages("0");
        } else if (preset === "watch") {
            setMaxRunning((prev) => (prev.trim() === "0" ? "" : prev));
            setMaxStarts((prev) => (prev.trim() === "0" ? "" : prev));
            setMaxMessages((prev) => (prev.trim() === "0" ? "" : prev));
        }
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
        setModelsCustomized(true);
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
        setFolderRows((prev) => [
            ...prev,
            { label, path, selected: true, isDefaultWorkspace: false },
        ]);
        setNewFolderLabel("");
        setNewFolderPath("");
    }

    async function handleCreate(event) {
        event.preventDefault();

        if (submitting) {
            return;
        }

        if (endpoint.trim() === "") {
            setError("Enter this Pi Pocket's private HTTPS address first.");

            return;
        }

        if (scopes.length === 0) {
            setError("Choose at least one permission scope.");

            return;
        }

        if (tunnelLabel !== null && !allowTunnel) {
            setError(`Confirm the ${tunnelLabel} TLS warning before creating this pairing code.`);

            return;
        }

        if (allowsDrive && selectedModels.length === 0 && showCleanModelPicker) {
            setError("Choose a model for this link, or switch to Watch (read-only) in Advanced.");

            return;
        }

        const parsedSpendResult = parseOptionalSpendInput(maxSpendUsd);

        if (!parsedSpendResult.ok) {
            setError(parsedSpendResult.error);

            return;
        }

        const parsedRunningResult = parseOptionalIntLimitInput(maxRunning, "Max running sessions");

        if (!parsedRunningResult.ok) {
            setError(parsedRunningResult.error);

            return;
        }

        const parsedStartsResult = parseOptionalIntLimitInput(maxStarts, "Max starts per hour");

        if (!parsedStartsResult.ok) {
            setError(parsedStartsResult.error);

            return;
        }

        const parsedMessagesResult = parseOptionalIntLimitInput(
            maxMessages,
            "Max messages per hour",
        );

        if (!parsedMessagesResult.ok) {
            setError(parsedMessagesResult.error);

            return;
        }

        const parsedSpend = parsedSpendResult.value;
        const parsedRunning = parsedRunningResult.value;
        const parsedStarts = parsedStartsResult.value;
        const parsedMessages = parsedMessagesResult.value;
        const parsedTtl = Number(ttlMinutes);

        if (!Number.isFinite(parsedTtl) || parsedTtl <= 0 || parsedTtl > 15) {
            setError("Code lifetime must be between 1 and 15 minutes.");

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
                endpoint: trimmedEndpoint,
                ...(isDirectTailnetOffer ? { transportMode: "tailnet-pin" } : {}),
                allowTlsTerminatingTunnel:
                    !isDirectTailnetOffer && tunnelLabel !== null && allowTunnel,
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
            setPendingMatch(null);
            notify("info", "Pairing code revoked.");
            onChanged?.();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    }

    async function handleConfirmInPlace() {
        if (!pendingMatch || confirmBusy !== null) {
            return;
        }

        setConfirmBusy("confirm");
        setError("");

        try {
            await peersApi.confirmPending(pendingMatch.linkId, pendingMatch.callerFingerprint);
            notify("info", `${pendingMatch.callerName} is now paired.`);
            onChanged?.();
            onBack();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setConfirmBusy(null);
        }
    }

    async function handleRejectInPlace() {
        if (!pendingMatch || confirmBusy !== null) {
            return;
        }

        setConfirmBusy("reject");
        setError("");

        try {
            await peersApi.rejectPending(pendingMatch.linkId);
            notify("info", "Pairing request rejected.");
            onChanged?.();
            onBack();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setConfirmBusy(null);
        }
    }

    if (pendingMatch !== null) {
        return html`<div class="peer-subview">
            <${SubviewHeader} title=${`Confirm ${pendingMatch.callerName}`} onBack=${onBack} />
            <div class="peer-card peer-pending-card" data-pending-link=${pendingMatch.linkId}>
                <div class="peer-card-head">
                    <div class="peer-card-title">
                        <span class="peer-name">${pendingMatch.callerName}</span>
                        <span class="peer-pill warn">Confirm fingerprint</span>
                    </div>
                    <p class="small muted">
                        Check that this fingerprint matches ${pendingMatch.callerName} before
                        confirming.
                    </p>
                </div>
                <div class="peer-kv-box">
                    <div class="peer-kv-label small muted">
                        ${pendingMatch.callerName}'s fingerprint
                    </div>
                    <div class="peer-fp mono">${pendingMatch.callerFingerprint}</div>
                </div>
                <div class="small muted">
                    ${formatPeerGrantSummary(pendingMatch.ceiling, machineName)}
                </div>
                ${error !== "" && html`<div class="error-box">${error}</div>`}
                <div class="peer-actions-row">
                    <button
                        type="button"
                        class="button primary"
                        disabled=${confirmBusy !== null}
                        onClick=${() => void handleConfirmInPlace()}
                    >
                        ${confirmBusy === "confirm" ? "Confirming…" : "Confirm fingerprint"}
                    </button>
                    <button
                        type="button"
                        class="button danger"
                        disabled=${confirmBusy !== null}
                        onClick=${() => void handleRejectInPlace()}
                    >
                        ${confirmBusy === "reject" ? "Rejecting…" : "Reject"}
                    </button>
                </div>
            </div>
        </div>`;
    }

    if (createdOffer !== null) {
        return html`<div class="peer-subview">
            <${SubviewHeader} title=${`Pairing code for ${machineName}`} onBack=${onBack} />
            <div class="peer-info-box small" role="status" data-peer-offer-waiting="true">
                Paste this one-time code on your other Pi Pocket. This screen will prompt you to
                confirm its fingerprint as soon as it connects. Expires at
                ${" "}${formatWhen(createdOffer.expiresAt)} (works once, memory-only).
            </div>
            <div class="peer-kv-box">
                <div class="peer-kv-label small muted">One-time pairing code</div>
                <textarea
                    class="peer-textarea mono peer-pairing-output"
                    rows="3"
                    readonly
                    aria-label="One-time pairing code"
                    value=${createdOffer.pairingString}
                ></textarea>
            </div>
            <div class="peer-kv-box">
                <div class="peer-kv-label small muted">${machineName}'s fingerprint</div>
                <div class="peer-fp mono">${overview?.identity?.fingerprint ?? ""}</div>
            </div>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button
                    type="button"
                    class="button primary"
                    onClick=${() =>
                        copyText(createdOffer.pairingString).then(
                            () => notify("info", "Pairing code copied."),
                            () => notify("error", "Could not copy pairing code."),
                        )}
                >
                    Copy pairing code
                </button>
                <button
                    type="button"
                    class="button danger ghost"
                    disabled=${submitting}
                    onClick=${() => void handleRevokeCreated()}
                >
                    Revoke
                </button>
                <button type="button" class="button" onClick=${onBack}>Done</button>
            </div>
        </div>`;
    }

    const effectivePreviewScopes = allowApprove
        ? [...scopes.filter((item) => item !== "approve"), "approve"]
        : scopes.filter((item) => item !== "approve");
    const previewCeiling = {
        scopes: effectivePreviewScopes,
        reach: effectiveSandboxOnly ? "own" : reach,
        folders: effectiveSandboxOnly ? [] : selectedFolderRows.map((row) => row.label),
        models: selectedModels,
        maxSpendUsd: maxSpendUsd.trim() === "" ? null : Number(maxSpendUsd.trim()),
        allowAgents,
        allowWorktree:
            allowWorktree && effectivePreviewScopes.includes("start") && !effectiveSandboxOnly,
        allowTransfer: effectiveAllowTransfer,
        sandboxOnly: effectiveSandboxOnly,
    };

    const optInTags = [];

    if (allowWorktree && scopes.includes("start") && !effectiveSandboxOnly) {
        optInTags.push("Git worktrees");
    }

    if (effectiveAllowTransfer) {
        optInTags.push("Session move");
    }

    if (allowApprove) {
        optInTags.push("Remote approvals");
    }

    if (maxSpendUsd.trim() !== "") {
        optInTags.push(`Spend limit $${maxSpendUsd.trim()}`);
    }

    let modelSummaryText = "";

    if (selectedModels.length === 1) {
        const name = modelDisplayName(selectedModels[0], allModels);
        const note =
            !modelsCustomized && policySource === "default_model"
                ? " (this machine's default)"
                : !modelsCustomized && policySource === "single_available"
                  ? " (signed-in model)"
                  : "";

        modelSummaryText = `${name}${note}`;
    } else if (selectedModels.length > 1) {
        modelSummaryText =
            !modelsCustomized && policySource === "subagent_models"
                ? `${selectedModels.length} allowed worker models (from Providers)`
                : `${selectedModels.length} models selected`;
    }

    return html`<div class="peer-subview">
        <${SubviewHeader} title="Let another Pi Pocket connect" onBack=${onBack} />
        <form class="peer-form" onSubmit=${handleCreate} novalidate>
            <div class="peer-card peer-summary-card" data-peer-offer-summary="true">
                <div class="peer-card-head">
                    <div class="peer-card-title">
                        <span class="peer-name">${machineName}</span>
                        ${
                            hasKnownEndpoint &&
                            (isDirectTailnetOffer
                                ? html`<span
                                      class="peer-pill state-ready"
                                      data-peer-direct-tailnet="true"
                                  >
                                      Direct Tailscale
                                  </span>`
                                : html`<span class="peer-pill state-ready">HTTPS ready</span>`)
                        }
                    </div>
                    ${
                        hasKnownEndpoint &&
                        html`<div class="mono muted small peer-endpoint">${trimmedEndpoint}</div>`
                    }
                    ${
                        isDirectTailnetOffer &&
                        html`<div class="muted small" data-peer-direct-tailnet-note="true">
                            Peer-only encrypted Tailscale connection — no Tailscale Serve setup
                            needed; does not expose the web app.
                        </div>`
                    }
                </div>
                <p class="small">
                    ${formatPeerGrantSummary(previewCeiling, machineName, { includeExtras: false })}
                </p>
                <div class="peer-meta-grid small">
                    ${
                        allowsDrive &&
                        !effectiveSandboxOnly &&
                        html`<div>
                            <span class="muted">Starting folder: </span>
                            ${
                                selectedFolderRows.length > 0
                                    ? html`<strong>
                                              ${selectedFolderRows
                                                  .map((row) => row.label)
                                                  .join(", ")}
                                          </strong>${
                                              selectedFolderRows.length === 1 &&
                                              selectedFolderRows[0].isDefaultWorkspace
                                                  ? html`<span class="muted">
                                                        ${" "}(default workspace)
                                                    </span>`
                                                  : ""
                                          }`
                                    : defaultFolder?.available === false &&
                                        defaultFolder.reason === "home_directory"
                                      ? html`<span class="warn">
                                            Home folder isn't shared automatically — pick a project
                                            folder in Advanced.
                                        </span>`
                                      : html`<span class="muted">
                                            None selected (add a folder in Advanced)
                                        </span>`
                            }
                        </div>`
                    }
                    ${
                        allowsDrive &&
                        modelSummaryText !== "" &&
                        html`<div>
                            <span class="muted">
                                ${selectedModels.length === 1 ? "Model: " : "Models: "}
                            </span>
                            <span>${modelSummaryText}</span>
                        </div>`
                    }
                    ${
                        optInTags.length > 0 &&
                        html`<div>
                            <span class="muted">Extras: </span>
                            <span>${optInTags.join(" · ")}</span>
                        </div>`
                    }
                </div>
            </div>
            ${
                !hasKnownEndpoint &&
                html`<div class="peer-warn-box" role="note" data-peer-endpoint-remedy="true">
                    <div class="small">
                        <strong>No verified HTTPS address found.</strong> Open Pi Pocket at its
                        private HTTPS URL (such as Tailscale Serve), or paste it below.
                    </div>
                    <label class="peer-field">
                        <span class="small">Private HTTPS address</span>
                        <input
                            class="peer-input mono"
                            type="text"
                            inputmode="url"
                            autocapitalize="none"
                            autocorrect="off"
                            spellcheck=${false}
                            placeholder="https://this-machine.tailnet.ts.net"
                            value=${endpoint}
                            onInput=${(event) => {
                                setEndpointEdited(true);
                                setEndpoint(event.currentTarget.value);
                                setAllowTunnel(false);
                            }}
                        />
                        ${
                            endpointIsLoopback &&
                            html`<span class="muted small">
                                Loopback works for same-machine testing only — another device cannot
                                reach it.
                            </span>`
                        }
                    </label>
                </div>`
            }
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
            ${
                showCleanModelPicker &&
                html`<div class="peer-kv-box" data-peer-clean-model-picker="true">
                    <label class="peer-field">
                        <span class="small">Model for this link</span>
                        <select
                            class="peer-input"
                            data-peer-model-choice="true"
                            value=${selectedModels[0] ?? ""}
                            onChange=${(event) => {
                                const chosen = event.currentTarget.value;

                                setSelectedModels(chosen === "" ? [] : [chosen]);
                            }}
                        >
                            <option value="">Choose a model…</option>
                            ${allModels.map(
                                (model) =>
                                    html`<option key=${model.id} value=${model.id}>
                                        ${model.name} (${model.id})
                                    </option>`,
                            )}
                        </select>
                        <span class="muted small">
                            This Pi Pocket doesn't have a default or worker model list set yet. Pick
                            one model here, or configure your list in Providers.
                        </span>
                    </label>
                </div>`
            }
            ${
                allowsDrive &&
                policySource === "no_models" &&
                selectedModels.length === 0 &&
                html`<div class="peer-warn-box small" role="note">
                    No model is signed in on ${machineName} yet. Sign in under Providers first to
                    let another machine start sessions.
                </div>`
            }
            <p class="muted small">
                One-time code expires in ${ttlMinutes} minutes. You'll confirm the other machine's
                fingerprint here before access starts.
            </p>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button
                    type="submit"
                    class="button primary"
                    disabled=${submitting || endpoint.trim() === ""}
                >
                    ${submitting ? "Creating code…" : "Create pairing code"}
                </button>
                <button type="button" class="button" disabled=${submitting} onClick=${onBack}>
                    Cancel
                </button>
            </div>
            <details
                class="peer-advanced"
                data-peer-offer-advanced="true"
                open=${advancedOpen}
                onToggle=${(event) => setAdvancedOpen(event.currentTarget.open)}
            >
                <summary class="peer-advanced-summary small">Advanced options</summary>
                <div class="peer-advanced-body">
                    ${
                        hasKnownEndpoint &&
                        html`<label class="peer-field">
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
                                    setEndpointEdited(true);
                                    setEndpoint(event.currentTarget.value);
                                    setAllowTunnel(false);
                                }}
                            />
                            <span class="muted small">
                                ${
                                    isDirectTailnetOffer
                                        ? "Using this machine's direct Tailscale peer port (peer-only TLS). Enter a Tailscale Serve or private HTTPS URL to use full HTTPS instead."
                                        : "HTTPS is required (Tailscale Serve recommended). Plain HTTP is allowed on loopback only."
                                }
                            </span>
                        </label>`
                    }
                    <fieldset class="peer-fieldset">
                        <legend class="small">Access preset</legend>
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
                                All ordinary sessions on this machine (excludes PiP, workspaces, and
                                other peers' sessions)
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
                                Locked to <code>own</code> sessions while sandbox-only isolation is
                                enabled.
                            </p>`
                        }
                    </fieldset>
                    <fieldset class="peer-fieldset">
                        <legend class="small">Agent access</legend>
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
                            ${`Selected by default in Drive and Orchestrate, off in Watch. Agents can only steer their own workers (${describeAgentScopes(scopes)}); ordinary in-reach reads require an eligible owner-only source (shared leads cannot read unrelated sessions), and agents never approve Lancet Guard requests.`}
                        </p>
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
                                Allow the paired server's human owner to answer Lancet Guard
                                approvals (<code>approve</code>)
                            </span>
                        </label>
                        <p class="muted small">
                            Off by default. Owner-only for sessions started by this link; never
                            agents or guests.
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
                                Restrict started sessions to empty offline Gondolin sandboxes on
                                this server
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
                                        Requires the <strong>Orchestrate</strong> preset
                                        (<code>own</code> reach and <code>start</code> scope).
                                    </p>`
                                  : effectiveSandboxOnly
                                    ? html`<p class="peer-info-box small" role="note">
                                          No host folders or git worktrees are shared. Cannot be
                                          widened back to host folders later.
                                      </p>`
                                    : html`<p class="muted small">
                                          Off by default. Confines every started session to an empty
                                          offline Gondolin sandbox (no host folders or worktrees).
                                      </p>`
                        }
                    </fieldset>
                    <fieldset class="peer-fieldset">
                        <legend class="small">Git worktree starts (opt-in only)</legend>
                        <label class="peer-check-row">
                            <input
                                type="checkbox"
                                data-peer-worktree-opt-in="true"
                                checked=${
                                    !effectiveSandboxOnly &&
                                    allowWorktree &&
                                    scopes.includes("start")
                                }
                                disabled=${
                                    effectiveSandboxOnly ||
                                    !scopes.includes("start") ||
                                    overview?.worktreeSafety?.safe === false
                                }
                                onChange=${(event) => setAllowWorktree(event.currentTarget.checked)}
                            />
                            <span class="small">
                                Allow isolated git worktree starts in pinned git repository roots
                            </span>
                        </label>
                        ${
                            effectiveSandboxOnly
                                ? html`<p class="muted small">
                                      Disabled in sandbox-only mode.
                                  </p>`
                                : overview?.worktreeSafety?.safe === false
                                  ? html`<p class="error-box small">
                                        Worktree capability is off on this server:
                                        ${" "}${overview.worktreeSafety.reason}
                                    </p>`
                                  : html`<p class="muted small">
                                        Off by default. Only selected folders that are local git
                                        repository roots are eligible.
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
                                      Disabled in Watch preset (read-only).
                                  </p>`
                                : effectiveSandboxOnly
                                  ? html`<p class="muted small">
                                        Disabled in sandbox-only mode.
                                    </p>`
                                  : !scopes.includes("start")
                                    ? html`<p class="muted small">
                                          Requires the <code>start</code> scope.
                                      </p>`
                                    : html`<p class="muted small">
                                          Off by default. Lets the paired owner move an idle session
                                          here; never for agents or guests.
                                      </p>`
                        }
                    </fieldset>
                    ${
                        allowsDrive &&
                        (effectiveSandboxOnly
                            ? html`<fieldset class="peer-fieldset">
                                  <legend class="small">
                                      Sandbox-only execution (no host folders)
                                  </legend>
                                  <div class="peer-info-box small" role="note">
                                      No host folders or git worktrees are shared on a sandbox-only
                                      link.
                                  </div>
                              </fieldset>`
                            : html`<fieldset class="peer-fieldset">
                                  <legend class="small">
                                      Starting folders (local paths stay on this machine)
                                  </legend>
                                  ${
                                      folderRows.length === 0
                                          ? html`<p class="muted small">
                                                No folders selected yet. Add a label and local path
                                                below.
                                            </p>`
                                          : html`<ul class="peer-mini-list">
                                                ${folderRows.map(
                                                    (row, index) => html`<li
                                                        key=${row.label}
                                                        class="peer-mini-row"
                                                    >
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
                                          onInput=${(event) =>
                                              setNewFolderLabel(event.currentTarget.value)}
                                      />
                                      <input
                                          class="peer-input mono"
                                          type="text"
                                          placeholder="/absolute/local/path"
                                          value=${newFolderPath}
                                          onInput=${(event) =>
                                              setNewFolderPath(event.currentTarget.value)}
                                      />
                                      <button
                                          type="button"
                                          class="button"
                                          onClick=${addInlineFolder}
                                      >
                                          Add folder
                                      </button>
                                  </div>
                              </fieldset>`)
                    }
                    <fieldset class="peer-fieldset">
                        <legend class="small">
                            Allowed models (${selectedModels.length} selected)
                        </legend>
                        ${
                            allModels.length === 0
                                ? html`<p class="muted small">
                                      No models signed in on this server yet.
                                  </p>`
                                : html`<div class="peer-model-list">
                                      ${allModels.map(
                                          (
                                              model,
                                          ) => html`<label key=${model.id} class="peer-check-row">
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
                                placeholder="No limit"
                                value=${maxSpendUsd}
                                onInput=${(event) => setMaxSpendUsd(event.currentTarget.value)}
                            />
                        </label>
                        <label class="peer-field">
                            <span class="small">Max running sessions (optional)</span>
                            <input
                                class="peer-input mono"
                                type="number"
                                min="0"
                                max=${MAX_OPTIONAL_LIMIT}
                                placeholder="No limit"
                                value=${maxRunning}
                                onInput=${(event) => setMaxRunning(event.currentTarget.value)}
                            />
                        </label>
                        <label class="peer-field">
                            <span class="small">Starts / hour (optional)</span>
                            <input
                                class="peer-input mono"
                                type="number"
                                min="0"
                                max=${MAX_OPTIONAL_LIMIT}
                                placeholder="No limit"
                                value=${maxStarts}
                                onInput=${(event) => setMaxStarts(event.currentTarget.value)}
                            />
                        </label>
                        <label class="peer-field">
                            <span class="small">Messages / hour (optional)</span>
                            <input
                                class="peer-input mono"
                                type="number"
                                min="0"
                                max=${MAX_OPTIONAL_LIMIT}
                                placeholder="No limit"
                                value=${maxMessages}
                                onInput=${(event) => setMaxMessages(event.currentTarget.value)}
                            />
                        </label>
                        <label class="peer-field">
                            <span class="small">Code expires (1–15 min)</span>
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
                </div>
            </details>
        </form>
    </div>`;
}

// ─── 2. Home A: Connect using a one-time pairing code + auto-ready check ────────

export function PeerConnectView({ overview, onBack, onChanged }) {
    const [pairingInput, setPairingInput] = useState("");
    const [allowTunnel, setAllowTunnel] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [probing, setProbing] = useState(false);
    const [removing, setRemoving] = useState(false);
    const [error, setError] = useState("");
    const [pairedResult, setPairedResult] = useState(null);
    const [waitState, setWaitState] = useState("waiting");
    const [waitMessage, setWaitMessage] = useState("");
    const [transientNote, setTransientNote] = useState("");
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

    const pairedLink = pairedResult?.link ?? null;

    // Automatically verify whether B's owner has confirmed (never confirms on B; only checks status).
    // Retries bounded transient network/transport errors with backoff; stops immediately on terminal
    // outcomes (ready, signed owner decline, trust/identity mismatch, auth failure) or overall deadline.
    useEffect(() => {
        if (pairedLink === null || waitState !== "waiting") {
            return undefined;
        }

        const linkId = pairedLink.linkId;
        const peerName = pairedLink.peerName;
        const deadlineAt = Date.now() + PEER_AUTO_PROBE_DEADLINE_MS;
        let cancelled = false;
        let timer = null;
        let inFlight = null;
        let attempt = 0;
        let consecutiveTransients = 0;
        let waitingForVisible = false;

        function clearTimer() {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
        }

        function scheduleNext(delayMs) {
            clearTimer();

            if (cancelled) {
                return;
            }

            const remaining = deadlineAt - Date.now();

            if (remaining <= 0) {
                setTransientNote("");
                setWaitState("paused");
                setWaitMessage(
                    `Still waiting for confirmation on ${peerName}. If you declined or the request expired there, remove this link and pair again, or click Check now once confirmed.`,
                );

                return;
            }

            timer = setTimeout(
                () => {
                    timer = null;
                    void pollProbe();
                },
                Math.min(delayMs, remaining),
            );
        }

        async function pollProbe() {
            if (cancelled) {
                return;
            }

            if (Date.now() >= deadlineAt) {
                setTransientNote("");
                setWaitState("paused");
                setWaitMessage(
                    `Still waiting for confirmation on ${peerName}. If you declined or the request expired there, remove this link and pair again, or click Check now once confirmed.`,
                );

                return;
            }

            if (typeof document !== "undefined" && !pageVisible()) {
                waitingForVisible = true;

                return;
            }

            waitingForVisible = false;

            const controller = new AbortController();

            inFlight = controller;

            let classified;

            try {
                const res = await peersApi.probeOutgoing(linkId, { signal: controller.signal });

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
                setTransientNote("");
                notify("info", `${peerName} is ready.`);
                onChanged?.();
                onBack();

                return;
            }

            if (classified.kind === "pending") {
                consecutiveTransients = 0;
                setTransientNote("");
                attempt += 1;

                if (attempt >= PEER_AUTO_PROBE_MAX_ATTEMPTS || Date.now() >= deadlineAt) {
                    setWaitState("paused");
                    setWaitMessage(
                        `Still waiting for confirmation on ${peerName}. If you declined or the request expired there, remove this link and pair again, or click Check now once confirmed.`,
                    );

                    return;
                }

                const delay =
                    PEER_AUTO_PROBE_PENDING_DELAYS_MS[
                        Math.min(attempt, PEER_AUTO_PROBE_PENDING_DELAYS_MS.length - 1)
                    ];

                scheduleNext(delay);

                return;
            }

            if (classified.kind === "transient") {
                attempt += 1;
                consecutiveTransients += 1;

                if (
                    consecutiveTransients >= PEER_AUTO_PROBE_MAX_TRANSIENT_ERRORS ||
                    attempt >= PEER_AUTO_PROBE_MAX_ATTEMPTS ||
                    Date.now() >= deadlineAt
                ) {
                    setTransientNote("");
                    setWaitState("error");
                    setWaitMessage(
                        `Could not reach ${peerName} after several automatic retries. Click Check now once it is reachable.`,
                    );
                    onChanged?.();

                    return;
                }

                setTransientNote(classified.message);

                const baseDelay =
                    typeof classified.retryAfterMs === "number"
                        ? Math.max(2000, Math.min(classified.retryAfterMs, 15_000))
                        : PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS[
                              Math.min(
                                  consecutiveTransients - 1,
                                  PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS.length - 1,
                              )
                          ];

                scheduleNext(baseDelay);

                return;
            }

            if (classified.kind === "declined") {
                setTransientNote("");
                setWaitState("declined");
                setWaitMessage(classified.message);
                onChanged?.();

                return;
            }

            if (classified.kind === "terminal_trust_error") {
                setTransientNote("");
                setWaitState("trust_error");
                setWaitMessage(classified.message);
                onChanged?.();

                return;
            }

            setTransientNote("");
            setWaitState("error");
            setWaitMessage(classified.message);
            onChanged?.();
        }

        const stopVisibility =
            typeof document === "undefined"
                ? () => {}
                : onPageVisibility(() => {
                      if (!cancelled && waitingForVisible && pageVisible()) {
                          waitingForVisible = false;
                          void pollProbe();
                      }
                  });

        scheduleNext(PEER_AUTO_PROBE_PENDING_DELAYS_MS[0]);

        return () => {
            cancelled = true;
            clearTimer();
            stopVisibility();
            inFlight?.abort();
            inFlight = null;
        };
    }, [pairedLink?.linkId, waitState]);

    const preview = previewPairingString(pairingInput);

    async function handleConnect(event) {
        event.preventDefault();

        if (submitting) {
            return;
        }

        const raw = pairingInput.trim();

        if (raw === "") {
            setError("Paste the one-time pairing code from your other Pi Pocket.");

            return;
        }

        const isDirectTailnet = preview?.transportMode === "tailnet-pin";

        if (!isDirectTailnet && preview?.tunnelLabel && !allowTunnel) {
            setError(`Confirm the ${preview.tunnelLabel} TLS warning before connecting.`);

            return;
        }

        setSubmitting(true);
        setError("");

        try {
            const result = await peersApi.pairOutgoing(
                raw,
                Boolean(!isDirectTailnet && preview?.tunnelLabel && allowTunnel),
            );

            // Immediately wipe the pairing string from state and DOM input.
            setPairingInput("");

            if (inputRef.current) {
                inputRef.current.value = "";
            }

            setWaitState("waiting");
            setWaitMessage("");
            setTransientNote("");
            setPairedResult(result);
            onChanged?.();
        } catch (err) {
            const baseMessage = err instanceof Error ? err.message : String(err);

            if (
                isDirectTailnet &&
                (err?.code === "TRANSPORT_ERROR" || err?.code === "TRANSPORT_TIMEOUT")
            ) {
                setError(
                    `${baseMessage} Direct Tailscale pairing requires both machines to be on the same Tailscale tailnet; Tailscale ACLs or a host firewall may block direct peer connections (or you can use Tailscale Serve instead).`,
                );
            } else {
                setError(baseMessage);
            }
        } finally {
            setSubmitting(false);
        }
    }

    async function handleCheckNow() {
        const linkId = pairedLink?.linkId;

        if (!linkId || probing) {
            return;
        }

        setProbing(true);
        setError("");
        setTransientNote("");

        try {
            const res = await peersApi.probeOutgoing(linkId);
            const classified = classifyAutoProbeResult(res, pairedLink.peerName);

            if (classified.kind === "ready") {
                notify("info", `${pairedLink.peerName} is ready.`);
                onChanged?.();
                onBack();
            } else if (classified.kind === "pending") {
                setWaitState("waiting");
                setWaitMessage("");
                onChanged?.();
            } else if (classified.kind === "declined") {
                setWaitState("declined");
                setWaitMessage(classified.message);
                onChanged?.();
            } else if (classified.kind === "terminal_trust_error") {
                setWaitState("trust_error");
                setWaitMessage(classified.message);
                onChanged?.();
            } else if (classified.kind === "transient") {
                setWaitState("waiting");
                setTransientNote(classified.message);
                onChanged?.();
            } else {
                setWaitState("error");
                setWaitMessage(classified.message);
                onChanged?.();
            }
        } catch (err) {
            const classified = classifyAutoProbeError(err, pairedLink.peerName);

            if (classified.kind === "terminal_trust_error") {
                setWaitState("trust_error");
                setWaitMessage(classified.message);
            } else if (classified.kind === "transient") {
                setWaitState("waiting");
                setTransientNote(classified.message);
            } else if (classified.kind !== "aborted") {
                setWaitState("error");
                setWaitMessage(classified.message);
            }
        } finally {
            setProbing(false);
        }
    }

    async function handleRemoveUnpaired() {
        const linkId = pairedLink?.linkId;

        if (!linkId || removing) {
            return;
        }

        setRemoving(true);
        setError("");

        try {
            await peersApi.unlinkOutgoing(linkId);
            notify("info", `Removed pairing request for ${pairedLink.peerName}.`);
            onChanged?.();
            onBack();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setRemoving(false);
        }
    }

    if (pairedLink !== null) {
        const isTerminalDecline = waitState === "declined";
        const isTrustError = waitState === "trust_error";

        return html`<div class="peer-subview">
            <${SubviewHeader}
                title=${
                    isTerminalDecline
                        ? `Pairing declined on ${pairedLink.peerName}`
                        : `Confirm on ${pairedLink.peerName}`
                }
                onBack=${onBack}
            />
            ${
                !isTerminalDecline &&
                !isTrustError &&
                html`<div class="peer-kv-box">
                    <div class="peer-kv-label small muted">
                        On <strong>${pairedLink.peerName}</strong>, check that the fingerprint
                        matches this one and click <strong>Confirm fingerprint</strong>:
                    </div>
                    <div class="peer-fp mono">${overview?.identity?.fingerprint ?? ""}</div>
                </div>`
            }
            ${
                waitState === "waiting"
                    ? html`<div
                              class="peer-info-box small"
                              role="status"
                              data-peer-waiting-ready="true"
                          >
                              Waiting for confirmation on <strong>${pairedLink.peerName}</strong>…
                              This updates to Ready automatically once confirmed.
                          </div>
                          ${
                              transientNote !== "" &&
                              html`<div
                                  class="peer-warn-box small"
                                  role="status"
                                  data-peer-probe-transient="true"
                              >
                                  ${transientNote}
                              </div>`
                          }`
                    : isTerminalDecline
                      ? html`<div class="error-box small" role="alert" data-peer-rejected="true">
                            <strong>Pairing declined.</strong> ${waitMessage} No connection was
                            made and no sessions can be started.
                        </div>`
                      : isTrustError
                        ? html`<div
                              class="error-box small"
                              role="alert"
                              data-peer-trust-error="true"
                          >
                              <strong>Verification stopped.</strong> ${waitMessage}
                          </div>`
                        : html`<div class="peer-warn-box small" role="alert">
                              ${waitMessage}
                          </div>`
            }
            <div class="peer-kv-box">
                <div class="peer-kv-label small muted">
                    Verified fingerprint of ${pairedLink.peerName}
                </div>
                <div class="peer-fp mono">${pairedLink.fingerprint}</div>
                <div class="small muted">
                    ${formatPeerGrantSummary(pairedLink.ceiling, pairedLink.peerName)}
                </div>
            </div>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                ${
                    (isTerminalDecline || isTrustError) &&
                    html`<button
                        type="button"
                        class="button danger"
                        disabled=${removing}
                        onClick=${() => void handleRemoveUnpaired()}
                    >
                        ${removing ? "Removing…" : "Remove link"}
                    </button>`
                }
                ${
                    waitState !== "waiting" &&
                    !isTerminalDecline &&
                    !isTrustError &&
                    html`<button
                        type="button"
                        class="button primary"
                        disabled=${probing}
                        onClick=${() => void handleCheckNow()}
                    >
                        ${probing ? "Checking…" : "Check now"}
                    </button>`
                }
                <button type="button" class="button" onClick=${onBack}>Done</button>
            </div>
        </div>`;
    }

    return html`<div class="peer-subview">
        <${SubviewHeader} title="Connect to a Pi Pocket" onBack=${onBack} />
        <p class="small muted">${PEER_SHELL_WARNING}</p>
        <form class="peer-form" onSubmit=${handleConnect} novalidate>
            <label class="peer-field">
                <span class="small">One-time pairing code from your other Pi Pocket</span>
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
                    Works once, never saved in this browser, and cleared as soon as you connect.
                </span>
            </label>
            ${
                preview !== null &&
                html`<div class="peer-kv-box" data-peer-preview="true">
                    <div class="peer-kv-label small muted">Machine to connect</div>
                    ${
                        preview.transportMode === "tailnet-pin" &&
                        html`<div class="peer-card-title">
                            <span
                                class="peer-pill state-ready"
                                data-peer-preview-transport="tailnet-pin"
                            >
                                Direct Tailscale (peer-only)
                            </span>
                        </div>`
                    }
                    <div class="mono small">${preview.endpoint}</div>
                    <div class="peer-fp mono">${preview.fingerprint}</div>
                </div>`
            }
            ${
                preview?.transportMode !== "tailnet-pin" &&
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
                <button
                    type="submit"
                    class="button primary"
                    disabled=${submitting || pairingInput.trim() === ""}
                >
                    ${submitting ? "Connecting…" : "Connect"}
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
        <${SubviewHeader} title="Custom starting folders" onBack=${onBack} />
        <p class="muted small">
            By default, new links use this Pi Pocket's default workspace. Add custom folder labels
            here if you want paired machines to choose from specific directories (local paths never
            leave this machine).
        </p>
        <form class="peer-form" onSubmit=${handleSave} novalidate>
            ${
                rows.length === 0
                    ? html`<p class="muted small">No custom folders saved.</p>`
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
    const [maxRunning, setMaxRunning] = useState(
        c.maxRunningSessions === null ? "" : String(c.maxRunningSessions),
    );
    const [maxStarts, setMaxStarts] = useState(
        c.maxStartsPerHour === null ? "" : String(c.maxStartsPerHour),
    );
    const [maxMessages, setMaxMessages] = useState(
        c.maxMessagesPerHour === null ? "" : String(c.maxMessagesPerHour),
    );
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

        const parsedSpendResult = parseOptionalSpendInput(maxSpendUsd);

        if (!parsedSpendResult.ok) {
            setError(parsedSpendResult.error);

            return;
        }

        const parsedRunningResult = parseOptionalIntLimitInput(maxRunning, "Max running sessions");

        if (!parsedRunningResult.ok) {
            setError(parsedRunningResult.error);

            return;
        }

        const parsedStartsResult = parseOptionalIntLimitInput(maxStarts, "Starts / hr");

        if (!parsedStartsResult.ok) {
            setError(parsedStartsResult.error);

            return;
        }

        const parsedMessagesResult = parseOptionalIntLimitInput(maxMessages, "Messages / hr");

        if (!parsedMessagesResult.ok) {
            setError(parsedMessagesResult.error);

            return;
        }

        const nextSpend = parsedSpendResult.value;
        const nextRunning = parsedRunningResult.value;
        const nextStarts = parsedStartsResult.value;
        const nextMessages = parsedMessagesResult.value;

        setSaving(true);
        setError("");

        const nextCeiling = effectiveSandboxOnly
            ? {
                  scopes,
                  reach: "own",
                  folders: [],
                  models,
                  maxSpendUsd: nextSpend,
                  maxRunningSessions: nextRunning,
                  maxStartsPerHour: nextStarts,
                  maxMessagesPerHour: nextMessages,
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
                  maxRunningSessions: nextRunning,
                  maxStartsPerHour: nextStarts,
                  maxMessagesPerHour: nextMessages,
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
            Permissions can only be narrowed without re-pairing; changes take effect immediately. To
            widen permissions, revoke and pair again.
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
                              worktrees. To widen permissions, revoke this link and pair again.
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
                                            Opt in to remove host folder access and confine future
                                            starts to empty offline Gondolin sandboxes on this
                                            server.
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
                <legend class="small">Agent access</legend>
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
                                      (${describeAgentScopes(scopes)})
                                  </span>
                              </label>
                              <p class="muted small">
                                  Unchecking immediately blocks all agent calls on this link and
                                  cannot be re-enabled without a new pairing.
                              </p>`
                        : html`<p class="muted small">
                              Agent access is disabled on this link (people only).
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
                        Spend cap USD (${
                            c.maxSpendUsd === null
                                ? "currently no limit"
                                : `max ${formatUsd(c.maxSpendUsd)}`
                        })
                    </span>
                    <input
                        class="peer-input mono"
                        type="text"
                        inputmode="decimal"
                        placeholder=${c.maxSpendUsd === null ? "No limit" : String(c.maxSpendUsd)}
                        value=${maxSpendUsd}
                        onInput=${(event) => setMaxSpendUsd(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">
                        Max running (${
                            c.maxRunningSessions === null
                                ? "currently no limit"
                                : `≤ ${c.maxRunningSessions}`
                        })
                    </span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${
                            c.maxRunningSessions === null
                                ? MAX_OPTIONAL_LIMIT
                                : c.maxRunningSessions
                        }
                        placeholder=${
                            c.maxRunningSessions === null
                                ? "No limit"
                                : String(c.maxRunningSessions)
                        }
                        value=${maxRunning}
                        onInput=${(event) => setMaxRunning(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">
                        Starts / hr (${
                            c.maxStartsPerHour === null
                                ? "currently no limit"
                                : `≤ ${c.maxStartsPerHour}`
                        })
                    </span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${c.maxStartsPerHour === null ? MAX_OPTIONAL_LIMIT : c.maxStartsPerHour}
                        placeholder=${
                            c.maxStartsPerHour === null ? "No limit" : String(c.maxStartsPerHour)
                        }
                        value=${maxStarts}
                        onInput=${(event) => setMaxStarts(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">
                        Messages / hr (${
                            c.maxMessagesPerHour === null
                                ? "currently no limit"
                                : `≤ ${c.maxMessagesPerHour}`
                        })
                    </span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${
                            c.maxMessagesPerHour === null
                                ? MAX_OPTIONAL_LIMIT
                                : c.maxMessagesPerHour
                        }
                        placeholder=${
                            c.maxMessagesPerHour === null
                                ? "No limit"
                                : String(c.maxMessagesPerHour)
                        }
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

// ─── 4b. Server B: Receiver-owned numeric limits editor ─────────────────────────

export function PeerLimitsView({ link, onBack, onChanged }) {
    const c = link.ceiling;
    const hasSavedCaps =
        c.maxRunningSessions !== null ||
        c.maxStartsPerHour !== null ||
        c.maxMessagesPerHour !== null ||
        c.maxSpendUsd !== null;

    const [maxSpendUsd, setMaxSpendUsd] = useState(
        c.maxSpendUsd === null ? "" : String(c.maxSpendUsd),
    );
    const [maxRunning, setMaxRunning] = useState(
        c.maxRunningSessions === null ? "" : String(c.maxRunningSessions),
    );
    const [maxStarts, setMaxStarts] = useState(
        c.maxStartsPerHour === null ? "" : String(c.maxStartsPerHour),
    );
    const [maxMessages, setMaxMessages] = useState(
        c.maxMessagesPerHour === null ? "" : String(c.maxMessagesPerHour),
    );
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");

    function handleClearAll() {
        setMaxSpendUsd("");
        setMaxRunning("");
        setMaxStarts("");
        setMaxMessages("");
        setError("");
    }

    async function handleSave(event) {
        event.preventDefault();

        if (saving) {
            return;
        }

        const spendRes = parseOptionalSpendInput(maxSpendUsd);

        if (!spendRes.ok) {
            setError(spendRes.error);

            return;
        }

        const runningRes = parseOptionalIntLimitInput(maxRunning, "Max running sessions");

        if (!runningRes.ok) {
            setError(runningRes.error);

            return;
        }

        const startsRes = parseOptionalIntLimitInput(maxStarts, "Starts / hour");

        if (!startsRes.ok) {
            setError(startsRes.error);

            return;
        }

        const messagesRes = parseOptionalIntLimitInput(maxMessages, "Messages / hour");

        if (!messagesRes.ok) {
            setError(messagesRes.error);

            return;
        }

        setSaving(true);
        setError("");

        try {
            const res = await peersApi.updateIncomingLimits(link.linkId, {
                maxSpendUsd: spendRes.value,
                maxRunningSessions: runningRes.value,
                maxStartsPerHour: startsRes.value,
                maxMessagesPerHour: messagesRes.value,
            });

            notify(
                res?.cleanupComplete === false ? "warning" : "info",
                res?.cleanupComplete === false
                    ? `Limits updated for ${link.peerName}, but background queue cleanup reported a warning.`
                    : `Limits updated for ${link.peerName}.`,
            );
            onChanged?.();
            onBack();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    }

    return html`<div class="peer-subview" data-peer-limits-view=${link.linkId}>
        <${SubviewHeader} title=${`Limits for ${link.peerName}`} onBack=${onBack} />
        <p class="muted small">
            ${"Leave any field blank for no limit, or enter a non-negative cap (including "}<code>0</code>${"). Only numeric limits change here — scopes, reach, folders, models, and agent access stay unchanged."}
        </p>
        ${
            hasSavedCaps &&
            html`<div class="peer-info-box small" role="note" data-peer-limits-legacy-note="true">
                Existing saved links keep their stored caps until you update or clear them here.
            </div>`
        }
        <form class="peer-form" onSubmit=${handleSave} novalidate>
            <div class="peer-limits-grid">
                <label class="peer-field">
                    <span class="small">Spend limit (USD, optional)</span>
                    <input
                        class="peer-input mono"
                        type="text"
                        inputmode="decimal"
                        data-peer-limit-spend="true"
                        placeholder="No limit"
                        value=${maxSpendUsd}
                        onInput=${(event) => setMaxSpendUsd(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Max running sessions (optional)</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${MAX_OPTIONAL_LIMIT}
                        data-peer-limit-running="true"
                        placeholder="No limit"
                        value=${maxRunning}
                        onInput=${(event) => setMaxRunning(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Starts / hour (optional)</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${MAX_OPTIONAL_LIMIT}
                        data-peer-limit-starts="true"
                        placeholder="No limit"
                        value=${maxStarts}
                        onInput=${(event) => setMaxStarts(event.currentTarget.value)}
                    />
                </label>
                <label class="peer-field">
                    <span class="small">Messages / hour (optional)</span>
                    <input
                        class="peer-input mono"
                        type="number"
                        min="0"
                        max=${MAX_OPTIONAL_LIMIT}
                        data-peer-limit-messages="true"
                        placeholder="No limit"
                        value=${maxMessages}
                        onInput=${(event) => setMaxMessages(event.currentTarget.value)}
                    />
                </label>
            </div>
            ${error !== "" && html`<div class="error-box">${error}</div>`}
            <div class="peer-actions-row">
                <button type="submit" class="button primary" disabled=${saving}>
                    ${saving ? "Saving…" : "Save limits"}
                </button>
                <button
                    type="button"
                    class="button"
                    data-peer-limits-clear="true"
                    disabled=${saving}
                    onClick=${handleClearAll}
                >
                    Clear all limits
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
    const currentTransportMode = link.transportMode === "tailnet-pin" ? "tailnet-pin" : "https";
    const [endpoint, setEndpoint] = useState(link.endpoint ?? "");
    const [transportMode, setTransportMode] = useState(currentTransportMode);
    const [allowTunnel, setAllowTunnel] = useState(link.allowTlsTerminatingTunnel === true);
    const [review, setReview] = useState(null);
    const [busy, setBusy] = useState(false);
    const [updatedNeedsProbe, setUpdatedNeedsProbe] = useState(false);
    const [error, setError] = useState("");

    const isDirectTailnet = transportMode === "tailnet-pin";
    const nextTransportMode = currentTransportMode === "tailnet-pin" ? transportMode : undefined;
    const effectiveAllowTunnel = isDirectTailnet ? false : allowTunnel;

    async function handleReview() {
        if (busy) {
            return;
        }

        setBusy(true);
        setError("");

        try {
            const res = await peersApi.reviewEndpoint(
                link.linkId,
                endpoint.trim(),
                effectiveAllowTunnel,
                nextTransportMode,
            );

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
            const rev = await peersApi.reviewEndpoint(
                link.linkId,
                endpoint.trim(),
                effectiveAllowTunnel,
                nextTransportMode,
            );

            setReview(rev.review);

            if (!rev.review.allowed) {
                setError(rev.review.message || "Address change is not allowed.");

                return;
            }

            await peersApi.updateEndpoint(
                link.linkId,
                endpoint.trim(),
                effectiveAllowTunnel,
                nextTransportMode,
            );
            setUpdatedNeedsProbe(true);
            notify("info", `Address updated for ${link.peerName}.`);
            onChanged?.();

            const probed = await peersApi.probeOutgoing(link.linkId);

            if (probed.ok) {
                notify("info", `Verified new address for ${link.peerName}.`);
                onChanged?.();
                onBack();
            } else {
                setError(probed.message || "Address saved; verify once the peer is reachable.");
                onChanged?.();
            }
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
                setError(res.message || "Could not verify the peer yet.");
                onChanged?.();
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    }

    const detectedTunnel = isDirectTailnet
        ? null
        : (review?.tlsTerminatingTunnel ?? detectTunnelLabel(endpoint));

    return html`<div class="peer-subview">
        <${SubviewHeader} title=${`Update address · ${link.peerName}`} onBack=${onBack} />
        <p class="muted small">
            An address is only a hint — the pinned key decides identity. Downgrading from${" "}
            <code>https</code> to direct Tailscale or <code>http</code> is refused.
        </p>
        <div class="peer-kv-box">
            <div class="peer-kv-label small muted">Pinned key fingerprint</div>
            <div class="peer-fp mono">${link.fingerprint}</div>
        </div>
        ${
            updatedNeedsProbe
                ? html`<div class="peer-info-box">
                          Address saved. Verify ${link.peerName} answers with its pinned key to
                          resume.
                      </div>
                      ${error !== "" && html`<div class="error-box">${error}</div>`}
                      <div class="peer-actions-row">
                          <button
                              type="button"
                              class="button primary"
                              disabled=${busy}
                              onClick=${() => void handleProbe()}
                          >
                              ${busy ? "Checking…" : "Verify connection"}
                          </button>
                          <button type="button" class="button" onClick=${onBack}>Done</button>
                      </div>`
                : html`<form class="peer-form" onSubmit=${handleSave} novalidate>
                      ${
                          currentTransportMode === "tailnet-pin" &&
                          html`<fieldset
                              class="peer-fieldset"
                              data-peer-endpoint-transport-mode="true"
                          >
                              <legend class="small">Connection mode</legend>
                              <label class="peer-check-row">
                                  <input
                                      type="radio"
                                      name="peer-endpoint-transport"
                                      checked=${transportMode === "tailnet-pin"}
                                      onChange=${() => {
                                          setTransportMode("tailnet-pin");
                                          setAllowTunnel(false);
                                          setReview(null);
                                      }}
                                  />
                                  <span class="small">
                                      Direct Tailscale (peer-only) — update Tailscale IP or port
                                  </span>
                              </label>
                              <label class="peer-check-row">
                                  <input
                                      type="radio"
                                      name="peer-endpoint-transport"
                                      checked=${transportMode === "https"}
                                      onChange=${() => {
                                          setTransportMode("https");
                                          setReview(null);
                                      }}
                                  />
                                  <span class="small">
                                      HTTPS / Tailscale Serve (upgrade — cannot be downgraded back
                                      to direct Tailscale later)
                                  </span>
                              </label>
                          </fieldset>`
                      }
                      <label class="peer-field">
                          <span class="small">
                              ${isDirectTailnet ? "Direct Tailscale address (IP and port)" : "Peer address"}
                          </span>
                          <input
                              class="peer-input mono"
                              type="text"
                              inputmode="url"
                              autocapitalize="none"
                              autocorrect="off"
                              spellcheck=${false}
                              placeholder=${
                                  isDirectTailnet
                                      ? "https://100.64.0.2:41234"
                                      : "https://machine.tailnet.ts.net"
                              }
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
                              ${
                                  review.message ||
                                  "Downgrading from HTTPS to direct Tailscale or plain HTTP is forbidden for a paired peer."
                              }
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
                              ${busy ? "Saving…" : "Save & verify"}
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
            pairing codes are never recorded.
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
