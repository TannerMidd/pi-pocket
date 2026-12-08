// Move an idle local session to a paired peer machine (owner-only, single-origin relay).
// Enforces explicit preview -> human confirmation with immutable confirmationHash,
// same-operationKey reconciliation on ambiguous transport failures, and zero auto-deletion.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    isAmbiguousPeerMutationError,
    makeOperationKey,
    openPeerSession,
    peersApi,
    peersRelayActive,
    refreshPeerSessions,
    safePeerHref,
} from "../peers-store.js";
import { closeSheet, notify, store } from "../store.js";
import { html, Icon, Loader, Sheet } from "../ui.js";

const THINKING_LEVELS = [
    ["", "Default"],
    ["off", "Off"],
    ["minimal", "Minimal"],
    ["low", "Low"],
    ["medium", "Medium"],
    ["high", "High"],
    ["xhigh", "Extra high"],
];

const CARRIER_LABELS = {
    system_prompt: "System prompt",
    tool_calls_and_args: "Tool calls & arguments",
    tool_results: "Tool results",
    assistant_thinking: "Assistant thinking",
    raw_provider_errors: "Raw provider errors",
    attachments_and_uploads: "Attachments & uploads",
    model_file_and_context_blocks: "File & context blocks",
    internal_and_extension_docs: "Internal & extension docs",
    host_paths_and_credentials: "Host paths & credentials",
};

const EXCLUDED_COUNT_LABELS = [
    ["olderPortableEntries", "older portable messages"],
    ["systemEntries", "system entries"],
    ["toolResultEntries", "tool result entries"],
    ["assistantThinkingBlocks", "thinking blocks"],
    ["assistantToolCallBlocks", "tool call blocks"],
    ["attachmentParts", "attachment parts"],
    ["contextBlocks", "context blocks"],
    ["internalEntries", "internal entries"],
    ["emptyOrOmittedEntries", "empty/omitted entries"],
];

const MAX_DISPLAY_CHANGED_FILES = 25;

function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
        return "0 B";
    }

    if (bytes < 1024) {
        return `${bytes} B`;
    }

    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }

    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCarrierLabel(carrier) {
    return CARRIER_LABELS[carrier] ?? String(carrier);
}

function nonzeroExcludedCounts(counts) {
    if (!counts || typeof counts !== "object") {
        return [];
    }

    const out = [];

    for (const [key, label] of EXCLUDED_COUNT_LABELS) {
        const value = counts[key];

        if (typeof value === "number" && value > 0) {
            out.push(`${value} ${label}`);
        }
    }

    return out;
}

export function PeerTransferSheet({ id }) {
    const active = peersRelayActive(store.state);
    const session = (store.state.sessions ?? []).find((each) => each.id === id);
    const eligibleGroups = (store.state.peersData?.groups ?? []).filter(
        (group) => group?.status?.actions?.canTransfer === true,
    );

    const [linkId, setLinkId] = useState(() => eligibleGroups[0]?.linkId ?? "");
    const [loadingOptions, setLoadingOptions] = useState(false);
    const [optionsError, setOptionsError] = useState("");
    const [folders, setFolders] = useState([]);
    const [models, setModels] = useState([]);
    const [canWorktree, setCanWorktree] = useState(false);
    const [folder, setFolder] = useState("");
    const [model, setModel] = useState("");
    const [thinking, setThinking] = useState("");
    const [includeGit, setIncludeGit] = useState(false);

    const [previewing, setPreviewing] = useState(false);
    const [previewError, setPreviewError] = useState("");
    const [preview, setPreview] = useState(null);
    const [archiveSource, setArchiveSource] = useState(false);

    const [confirming, setConfirming] = useState(false);
    const [confirmError, setConfirmError] = useState("");
    const [driftError, setDriftError] = useState("");
    // Retained intact across ambiguous transport failures so Retry reuses the exact operationKey.
    const [pendingConfirm, setPendingConfirm] = useState(null);
    const [successResult, setSuccessResult] = useState(null);

    const optionsSeqRef = useRef(0);

    const selectedGroup = eligibleGroups.find((group) => group.linkId === linkId) ?? null;
    const selectedPeerName = selectedGroup?.peerName ?? "Paired peer";
    const targetCanTransferGit = selectedGroup?.status?.actions?.canTransferGit === true;
    const selectedFolderObj = folders.find((item) => item.label === folder) ?? null;
    const folderSupportsGit =
        targetCanTransferGit && canWorktree && selectedFolderObj?.worktree === true;
    const effectiveIncludeGit = folderSupportsGit && includeGit;

    function clearPreviewState() {
        setPreview(null);
        setPreviewError("");
        setArchiveSource(false);
        setConfirmError("");
        setDriftError("");
        setPendingConfirm(null);
    }

    // Keep selected target aligned if eligible peers change before confirmation.
    useEffect(() => {
        if (pendingConfirm !== null || successResult !== null) {
            return;
        }

        if (linkId === "" && eligibleGroups.length > 0) {
            setLinkId(eligibleGroups[0].linkId);
        } else if (
            linkId !== "" &&
            eligibleGroups.length > 0 &&
            !eligibleGroups.some((group) => group.linkId === linkId)
        ) {
            clearPreviewState();
            setLinkId(eligibleGroups[0].linkId);
        }
    }, [
        linkId,
        eligibleGroups.map((group) => group.linkId).join(","),
        pendingConfirm,
        successResult,
    ]);

    async function loadOptions(targetLinkId, refresh = false) {
        if (!active || !targetLinkId) {
            setFolders([]);
            setModels([]);
            setCanWorktree(false);
            setFolder("");
            setModel("");
            setIncludeGit(false);
            setLoadingOptions(false);

            return;
        }

        const seq = ++optionsSeqRef.current;

        setLoadingOptions(true);
        setOptionsError("");

        try {
            const [folderRes, modelRes] = await Promise.all([
                peersApi.folders(targetLinkId, refresh),
                peersApi.models(targetLinkId, refresh),
            ]);

            if (seq !== optionsSeqRef.current) {
                return;
            }

            const nextFolders = Array.isArray(folderRes?.folders) ? folderRes.folders : [];
            const nextModels = Array.isArray(modelRes?.models) ? modelRes.models : [];
            const nextCanWorktree = folderRes?.canWorktree === true;

            setFolders(nextFolders);
            setModels(nextModels);
            setCanWorktree(nextCanWorktree);

            setFolder((prev) => {
                const chosen = nextFolders.some((item) => item.label === prev)
                    ? prev
                    : (nextFolders[0]?.label ?? "");
                const chosenObj = nextFolders.find((item) => item.label === chosen);

                if (!nextCanWorktree || chosenObj?.worktree !== true) {
                    setIncludeGit(false);
                }

                return chosen;
            });
            setModel((prev) =>
                nextModels.some((item) => item.id === prev) ? prev : (nextModels[0]?.id ?? ""),
            );
        } catch (err) {
            if (seq !== optionsSeqRef.current) {
                return;
            }

            setOptionsError(err instanceof Error ? err.message : String(err));
        } finally {
            if (seq === optionsSeqRef.current) {
                setLoadingOptions(false);
            }
        }
    }

    useEffect(() => {
        void loadOptions(linkId, false);
    }, [linkId, active]);

    if (!active) {
        return null;
    }

    const controlsLocked =
        previewing || confirming || pendingConfirm !== null || successResult !== null;

    async function handlePreview(event) {
        if (event) {
            event.preventDefault();
        }

        if (previewing || confirming || pendingConfirm !== null || successResult !== null) {
            return;
        }

        if (!linkId) {
            setPreviewError("Choose a destination paired machine.");

            return;
        }

        if (folder === "") {
            setPreviewError("Choose a shared folder label on the destination machine.");

            return;
        }

        if (model === "") {
            setPreviewError("Choose an allowed model on the destination machine.");

            return;
        }

        setPreviewing(true);
        setPreviewError("");
        setDriftError("");
        setConfirmError("");
        setPreview(null);
        setArchiveSource(false);

        try {
            const payload = {
                sessionId: Number(id),
                folder,
                model,
                includeGit: effectiveIncludeGit,
                ...(thinking === "" ? {} : { thinking }),
            };
            const reply = await peersApi.transferPreview(linkId, payload);

            setPreview(reply);
        } catch (err) {
            setPreviewError(err instanceof Error ? err.message : String(err));
        } finally {
            setPreviewing(false);
        }
    }

    async function runConfirm(targetLinkId, confirmPayload, targetPeerName) {
        setConfirming(true);
        setConfirmError("");
        setDriftError("");

        try {
            const result = await peersApi.transferConfirm(targetLinkId, confirmPayload);

            setPendingConfirm(null);
            setSuccessResult({
                linkId: targetLinkId,
                peerName: targetPeerName,
                result,
            });

            if (result?.status === "replayed") {
                notify("info", `Reconciled session move on ${targetPeerName} (no duplicate).`);
            } else {
                notify("info", `Session moved to ${targetPeerName}.`);
            }

            void refreshPeerSessions({ force: true });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);

            if (err?.code === "SOURCE_MODIFIED") {
                setPendingConfirm(null);
                setDriftError(
                    msg ||
                        "The local session or Git working tree changed since the preview was created. Local source was left untouched.",
                );
            } else if (isAmbiguousPeerMutationError(err)) {
                setPendingConfirm({
                    linkId: targetLinkId,
                    peerName: targetPeerName,
                    payload: confirmPayload,
                    message: msg,
                });
            } else {
                setPendingConfirm(null);
                setConfirmError(msg);
            }
        } finally {
            setConfirming(false);
        }
    }

    function handleConfirm() {
        if (confirming || previewing || preview === null || pendingConfirm !== null) {
            return;
        }

        const destination = preview.destination ?? {};
        const targetLinkId = preview.target?.linkId ?? linkId;
        const targetPeerName = preview.target?.peerName ?? selectedPeerName;
        const resolvedThinking = destination.thinking ?? thinking;
        const confirmPayload = {
            sessionId: Number(id),
            folder: destination.folder ?? folder,
            model: destination.model ?? model,
            includeGit: Boolean(destination.includeGit ?? effectiveIncludeGit),
            ...(resolvedThinking === "" ? {} : { thinking: resolvedThinking }),
            confirmationHash: preview.confirmationHash,
            operationKey: makeOperationKey(),
            archiveSource,
        };

        void runConfirm(targetLinkId, confirmPayload, targetPeerName);
    }

    const sessionTitle = session?.title ?? `Session #${id}`;

    if (successResult !== null) {
        const res = successResult.result;
        const openHref = safePeerHref(res?.openOnMachine?.url ?? null);
        const machineName = res?.openOnMachine?.machineName ?? successResult.peerName;

        return html`<${Sheet} title="Session moved" onClose=${closeSheet}>
            <div class="peer-start-sheet peer-transfer-sheet" data-peer-transfer-success="true">
                <div class="peer-info-box" role="status">
                    <div class="peer-reconcile-title">
                        <${Icon} name="check" size=${15} />
                        <strong>Moved to ${machineName}</strong>
                        ${
                            res?.status === "replayed" &&
                            html`<span class="peer-pill state-ready">Replayed (no duplicate)</span>`
                        }
                    </div>
                    <p class="small">
                        Remote session <strong>#${res?.remoteSessionId}</strong> created with
                        ${" "}<strong>${res?.importedEntries ?? 0}</strong> imported
                        ${" "}${res?.importedEntries === 1 ? "entry" : "entries"} (zero model
                        spend on import).
                    </p>
                    ${
                        res?.worktreeBranch &&
                        html`<p class="small" data-peer-transfer-worktree-branch=${res.worktreeBranch}>
                            Isolated Git worktree branch:
                            ${" "}<code class="mono">${res.worktreeBranch}</code>
                        </p>`
                    }
                </div>
                ${
                    res?.sourceDriftDetected
                        ? html`<div class="peer-warn-box small" role="alert">
                              <strong>Local source was not archived:</strong>
                              ${" "}${
                                  res.nextAction ||
                                  "The local source session changed during the move, so it was kept active to preserve your local changes."
                              }
                          </div>`
                        : html`<div class="peer-kv-box small">
                              <span class="muted">Local source session: </span>
                              <span>
                                  ${
                                      res?.sourceArchived
                                          ? "Archived locally after verification (never deleted)."
                                          : "Preserved untouched on this machine."
                                  }
                              </span>
                          </div>`
                }
                <div class="peer-actions-row">
                    <button
                        type="button"
                        class="button primary"
                        data-peer-transfer-open-btn="true"
                        onClick=${() => openPeerSession(successResult.linkId, res.remoteSessionId)}
                    >
                        Open moved session
                    </button>
                    ${
                        openHref !== null &&
                        html`<a
                            class="button"
                            href=${openHref}
                            target="_blank"
                            rel="noopener noreferrer"
                        >
                            Open on ${machineName}
                        </a>`
                    }
                    <button type="button" class="button" onClick=${closeSheet}>Close</button>
                </div>
            </div>
        <//>`;
    }

    const included = preview?.included ?? null;
    const includedGit = included?.git ?? null;
    const excluded = preview?.excluded ?? null;
    const excludedCarriers = Array.isArray(excluded?.carriers) ? excluded.carriers : [];
    const excludedCountItems = nonzeroExcludedCounts(excluded?.counts);
    const recentWindowTruncated =
        included?.recentWindowOnly === true ||
        (typeof included?.truncatedOlderEntries === "number" &&
            included.truncatedOlderEntries > 0) ||
        preview?.anchor?.historyWindowTruncated === true;
    const changedFiles = Array.isArray(includedGit?.changedFiles) ? includedGit.changedFiles : [];
    const visibleChangedFiles = changedFiles.slice(0, MAX_DISPLAY_CHANGED_FILES);
    const hiddenChangedFileCount = Math.max(0, changedFiles.length - visibleChangedFiles.length);

    return html`<${Sheet} title=${`Move "${sessionTitle}"`} wide=${true} onClose=${closeSheet}>
        <div class="peer-start-sheet peer-transfer-sheet">
            <p class="muted small">
                Moves an idle local session to a paired Pi Pocket using a read-only preview and
                explicit confirmation. No model runs during import, and the local source session is
                never deleted automatically.
            </p>
            ${
                !session
                    ? html`<div class="error-box">Source session is no longer available.</div>`
                    : eligibleGroups.length === 0
                      ? html`<div class="error-box">
                            No ready paired machine currently allows session moves. Enable Session
                            move when pairing a machine and probe it in Machines first.
                        </div>`
                      : html`<form class="peer-form" onSubmit=${handlePreview} novalidate>
                            <div class="peer-form-row-between">
                                <span class="muted small">Step 1 — Choose destination</span>
                                <button
                                    type="button"
                                    class="button small ghost"
                                    disabled=${controlsLocked || loadingOptions}
                                    onClick=${() => {
                                        clearPreviewState();
                                        void loadOptions(linkId, true);
                                    }}
                                >
                                    Refresh
                                </button>
                            </div>
                            <label class="peer-field">
                                <span class="small">Destination paired machine</span>
                                <select
                                    class="peer-input"
                                    data-peer-transfer-link="true"
                                    value=${linkId}
                                    disabled=${controlsLocked}
                                    onChange=${(event) => {
                                        clearPreviewState();
                                        setIncludeGit(false);
                                        setLinkId(event.currentTarget.value);
                                    }}
                                >
                                    ${eligibleGroups.map(
                                        (group) => html`<option
                                            key=${group.linkId}
                                            value=${group.linkId}
                                        >
                                            ${
                                                group.status?.actions?.canTransferGit === true
                                                    ? `${group.peerName} (conversation + Git)`
                                                    : `${group.peerName} (conversation only)`
                                            }
                                        </option>`,
                                    )}
                                </select>
                            </label>
                            ${
                                loadingOptions
                                    ? html`<${Loader}
                                          label=${`Loading folders and models for ${selectedPeerName}`}
                                      />`
                                    : optionsError !== ""
                                      ? html`<div class="peer-inline-error">
                                            <div class="error-box">${optionsError}</div>
                                            <button
                                                type="button"
                                                class="button"
                                                onClick=${() => void loadOptions(linkId, true)}
                                            >
                                                Retry
                                            </button>
                                        </div>`
                                      : html`<label class="peer-field">
                                                <span class="small">
                                                    Folder label on ${selectedPeerName}
                                                </span>
                                                ${
                                                    folders.length === 0
                                                        ? html`<div class="error-box">
                                                              No shared folders are authorized for
                                                              this link on ${selectedPeerName}.
                                                          </div>`
                                                        : html`<select
                                                              class="peer-input"
                                                              data-peer-transfer-folder="true"
                                                              value=${folder}
                                                              disabled=${controlsLocked}
                                                              onChange=${(event) => {
                                                                  const next =
                                                                      event.currentTarget.value;
                                                                  const nextObj = folders.find(
                                                                      (item) => item.label === next,
                                                                  );

                                                                  clearPreviewState();
                                                                  setFolder(next);

                                                                  if (
                                                                      !targetCanTransferGit ||
                                                                      !canWorktree ||
                                                                      nextObj?.worktree !== true
                                                                  ) {
                                                                      setIncludeGit(false);
                                                                  }
                                                              }}
                                                          >
                                                              ${folders.map(
                                                                  (item) => html`<option
                                                                      key=${item.label}
                                                                      value=${item.label}
                                                                  >
                                                                      ${
                                                                          targetCanTransferGit &&
                                                                          canWorktree &&
                                                                          item.worktree === true
                                                                              ? `${item.label} (git worktree eligible)`
                                                                              : item.label
                                                                      }
                                                                  </option>`,
                                                              )}
                                                          </select>`
                                                }
                                            </label>
                                            <label class="peer-field">
                                                <span class="small">
                                                    Model on ${selectedPeerName}
                                                </span>
                                                ${
                                                    models.length === 0
                                                        ? html`<div class="error-box">
                                                              No allowed models are configured for
                                                              this link on ${selectedPeerName}.
                                                          </div>`
                                                        : html`<select
                                                              class="peer-input"
                                                              data-peer-transfer-model="true"
                                                              value=${model}
                                                              disabled=${controlsLocked}
                                                              onChange=${(event) => {
                                                                  clearPreviewState();
                                                                  setModel(
                                                                      event.currentTarget.value,
                                                                  );
                                                              }}
                                                          >
                                                              ${models.map(
                                                                  (item) => html`<option
                                                                      key=${item.id}
                                                                      value=${item.id}
                                                                  >
                                                                      ${item.name || item.id}
                                                                  </option>`,
                                                              )}
                                                          </select>`
                                                }
                                            </label>
                                            <label class="peer-field">
                                                <span class="small">Thinking level (optional)</span>
                                                <select
                                                    class="peer-input"
                                                    value=${thinking}
                                                    disabled=${controlsLocked}
                                                    onChange=${(event) => {
                                                        clearPreviewState();
                                                        setThinking(event.currentTarget.value);
                                                    }}
                                                >
                                                    ${THINKING_LEVELS.map(
                                                        ([value, label]) => html`<option
                                                            key=${value}
                                                            value=${value}
                                                        >
                                                            ${label}
                                                        </option>`,
                                                    )}
                                                </select>
                                            </label>
                                            <div class="peer-field">
                                                <label class="peer-check-row">
                                                    <input
                                                        type="checkbox"
                                                        data-peer-transfer-include-git="true"
                                                        checked=${effectiveIncludeGit}
                                                        disabled=${
                                                            controlsLocked || !folderSupportsGit
                                                        }
                                                        onChange=${(event) => {
                                                            clearPreviewState();
                                                            setIncludeGit(
                                                                event.currentTarget.checked,
                                                            );
                                                        }}
                                                    />
                                                    <span class="small">
                                                        Include tracked Git changes
                                                    </span>
                                                </label>
                                                <span class="muted small">
                                                    ${
                                                        folderSupportsGit
                                                            ? `Creates an isolated git worktree on ${selectedPeerName} from the matching base commit and applies tracked text changes without touching ${selectedPeerName}'s checkout.`
                                                            : !targetCanTransferGit
                                                              ? `${selectedPeerName} did not opt into Git worktree transfers on this link (conversation-only move is available).`
                                                              : `Selected folder is not a pinned git repository root on ${selectedPeerName} (Git transfer requires a worktree-eligible repo root).`
                                                    }
                                                </span>
                                            </div>
                                            ${
                                                previewError !== "" &&
                                                html`<div class="error-box" role="alert">
                                                    ${previewError}
                                                </div>`
                                            }
                                            <div class="peer-actions-row">
                                                <button
                                                    type="submit"
                                                    class=${`button ${preview === null ? "primary" : ""}`}
                                                    data-peer-transfer-preview-btn="true"
                                                    disabled=${
                                                        controlsLocked ||
                                                        folders.length === 0 ||
                                                        models.length === 0
                                                    }
                                                >
                                                    ${
                                                        previewing
                                                            ? "Building preview…"
                                                            : preview !== null
                                                              ? "Refresh preview"
                                                              : "Preview move"
                                                    }
                                                </button>
                                                <button
                                                    type="button"
                                                    class="button"
                                                    disabled=${previewing || confirming}
                                                    onClick=${closeSheet}
                                                >
                                                    Cancel
                                                </button>
                                            </div>`
                            }
                        </form>`
            }
            ${
                preview !== null &&
                html`<div class="peer-subview" data-peer-transfer-preview="true">
                    <div class="peer-form-row-between">
                        <strong class="small">Step 2 — Review & confirm move</strong>
                    </div>
                    <div class="peer-kv-box small">
                        <div class="peer-kv-label muted">Exact destination</div>
                        <div class="peer-meta-grid">
                            <div>
                                <span class="muted">Machine: </span>
                                <strong>${preview.target?.peerName ?? selectedPeerName}</strong>
                            </div>
                            <div>
                                <span class="muted">Folder label: </span>
                                <strong>${preview.destination?.folder ?? folder}</strong>
                            </div>
                            <div>
                                <span class="muted">Model: </span>
                                <span class="mono">${preview.destination?.model ?? model}</span>
                            </div>
                            ${
                                (preview.destination?.thinking ?? thinking) !== "" &&
                                html`<div>
                                    <span class="muted">Thinking: </span>
                                    <span>${preview.destination?.thinking ?? thinking}</span>
                                </div>`
                            }
                            <div>
                                <span class="muted">Git mode: </span>
                                <span>
                                    ${
                                        includedGit !== null
                                            ? "Include tracked Git changes (isolated worktree)"
                                            : "Conversation only (Git state excluded)"
                                    }
                                </span>
                            </div>
                        </div>
                    </div>
                    <div class="peer-kv-box small">
                        <div class="peer-kv-label muted">Included conversation</div>
                        <div>
                            <strong>
                                ${included?.title ?? preview.source?.title ?? sessionTitle}
                            </strong>
                        </div>
                        <div class="muted">
                            ${included?.entryCount ?? 0} portable
                            ${" "}${(included?.entryCount ?? 0) === 1 ? "message" : "messages"}
                            ${" "}· ${formatBytes(included?.transcriptBytes ?? 0)}
                            ${
                                typeof included?.scannedEntryCount === "number"
                                    ? ` · scanned ${included.scannedEntryCount}`
                                    : ""
                            }
                        </div>
                        ${
                            recentWindowTruncated &&
                            html`<div class="peer-warn-inline">
                                Recent window only:${" "}${
                                    (included?.truncatedOlderEntries ?? 0) > 0
                                        ? `${included.truncatedOlderEntries} older portable ${
                                              included.truncatedOlderEntries === 1
                                                  ? "message was"
                                                  : "messages were"
                                          } omitted.`
                                        : "older conversation history beyond the recent scan window was omitted."
                                }
                            </div>`
                        }
                    </div>
                    ${
                        includedGit !== null
                            ? html`<div class="peer-kv-box small" data-peer-transfer-git-summary="true">
                                  <div class="peer-kv-label muted">
                                      Included Git changes (tracked text only)
                                  </div>
                                  <div>
                                      <span class="muted">Branch: </span>
                                      <strong class="mono">${includedGit.branch}</strong>
                                      <span class="muted"> · HEAD: </span>
                                      <span class="mono">
                                          ${String(includedGit.headSha ?? "").slice(0, 12)}
                                      </span>
                                  </div>
                                  <div class="muted">
                                      ${includedGit.changedFileCount ?? changedFiles.length}
                                      ${" "}${
                                          (includedGit.changedFileCount ?? changedFiles.length) ===
                                          1
                                              ? "changed file"
                                              : "changed files"
                                      } · ${formatBytes(includedGit.diffBytes ?? 0)} patch
                                  </div>
                                  ${
                                      visibleChangedFiles.length > 0 &&
                                      html`<ul class="peer-mini-list">
                                          ${visibleChangedFiles.map(
                                              (file) => html`<li
                                                  key=${file.path}
                                                  class="peer-mini-row mono"
                                              >
                                                  <span>${file.path}</span>
                                                  <span class="muted">
                                                      ${file.status} +${file.added ?? 0}
                                                      ${" "}-${file.removed ?? 0}
                                                  </span>
                                              </li>`,
                                          )}
                                      </ul>`
                                  }
                                  ${
                                      hiddenChangedFileCount > 0 &&
                                      html`<div class="muted">
                                          +${hiddenChangedFileCount} more changed
                                          ${" "}${hiddenChangedFileCount === 1 ? "file" : "files"}
                                      </div>`
                                  }
                              </div>`
                            : html`<div class="peer-info-box small" role="note">
                                  <strong>Git state excluded:</strong> Only portable conversation
                                  text will be moved. Local files, diffs, and branches are not sent.
                              </div>`
                    }
                    <div class="peer-kv-box small" data-peer-transfer-excluded="true">
                        <div class="peer-kv-label muted">Excluded items (never transferred)</div>
                        ${
                            excludedCarriers.length > 0 &&
                            html`<div>
                                ${excludedCarriers.map(formatCarrierLabel).join(" · ")}
                            </div>`
                        }
                        ${
                            excludedCountItems.length > 0 &&
                            html`<div class="muted">
                                Omitted from this session: ${excludedCountItems.join(", ")}.
                            </div>`
                        }
                    </div>
                    <div class="peer-field">
                        <label class="peer-check-row">
                            <input
                                type="checkbox"
                                data-peer-transfer-archive-source="true"
                                checked=${archiveSource}
                                disabled=${confirming || pendingConfirm !== null}
                                onChange=${(event) => setArchiveSource(event.currentTarget.checked)}
                            />
                            <span class="small">
                                Archive local source session after verified move (only if unchanged)
                            </span>
                        </label>
                        <span class="muted small">Source is never deleted automatically.</span>
                    </div>
                    ${
                        driftError !== "" &&
                        html`<div
                            class="peer-warn-box small"
                            role="alert"
                            data-peer-transfer-drift="true"
                        >
                            <strong>Source changed since preview:</strong> ${driftError}
                            <div class="peer-actions-row">
                                <button
                                    type="button"
                                    class="button primary"
                                    data-peer-transfer-refresh-preview-btn="true"
                                    disabled=${previewing || confirming}
                                    onClick=${() => void handlePreview()}
                                >
                                    ${previewing ? "Refreshing…" : "Refresh preview"}
                                </button>
                            </div>
                        </div>`
                    }
                    ${
                        pendingConfirm !== null &&
                        html`<div
                            class="peer-reconcile-box"
                            role="alert"
                            data-peer-transfer-uncertain="true"
                        >
                            <div class="peer-reconcile-title">
                                <${Icon} name="shield" size=${15} />
                                <span>Move arrival uncertain</span>
                            </div>
                            <p class="small">
                                ${pendingConfirm.message} Your local source session was left
                                untouched. Retry with the exact same operation key to check arrival
                                on ${pendingConfirm.peerName} without creating a duplicate, or keep
                                the source and close.
                            </p>
                            <div class="peer-actions-row">
                                <button
                                    type="button"
                                    class="button primary"
                                    data-peer-transfer-retry-btn="true"
                                    disabled=${confirming}
                                    onClick=${() =>
                                        void runConfirm(
                                            pendingConfirm.linkId,
                                            pendingConfirm.payload,
                                            pendingConfirm.peerName,
                                        )}
                                >
                                    ${
                                        confirming
                                            ? "Checking arrival…"
                                            : "Retry / check arrival (same move)"
                                    }
                                </button>
                                <button
                                    type="button"
                                    class="button"
                                    data-peer-transfer-cancel-btn="true"
                                    disabled=${confirming}
                                    onClick=${closeSheet}
                                >
                                    Keep source & close
                                </button>
                            </div>
                        </div>`
                    }
                    ${
                        confirmError !== "" &&
                        html`<div class="error-box" role="alert">${confirmError}</div>`
                    }
                    ${
                        pendingConfirm === null &&
                        html`<div class="peer-actions-row">
                            <button
                                type="button"
                                class="button primary"
                                data-peer-transfer-confirm-btn="true"
                                disabled=${confirming || previewing || driftError !== ""}
                                onClick=${handleConfirm}
                            >
                                ${confirming ? "Moving session…" : "Confirm move"}
                            </button>
                            <button
                                type="button"
                                class="button"
                                disabled=${confirming}
                                onClick=${closeSheet}
                            >
                                Cancel
                            </button>
                        </div>`
                    }
                </div>`
            }
        </div>
    <//>`;
}
