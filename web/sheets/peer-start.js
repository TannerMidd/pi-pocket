// Start a new session on a paired peer machine (owner-only, single-origin relay).
// Uses B's canonical folder labels only (never remote paths) and allowed models only, with
// explicit same-operationKey reconciliation after ambiguous transport failures.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    isAmbiguousPeerMutationError,
    makeOperationKey,
    openPeerSession,
    peersApi,
    peersRelayActive,
    refreshPeerSessions,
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

export function PeerStartSheet({ linkId }) {
    const active = peersRelayActive(store.state);
    const group = (store.state.peersData?.groups ?? []).find((each) => each.linkId === linkId);
    const peerName = group?.peerName ?? "Peer machine";
    const isSandboxOnly =
        group?.status?.actions?.sandboxOnly === true || group?.ceiling?.sandboxOnly === true;
    const sandboxReady = group?.status?.actions?.sandboxOnlyReady === true;
    const sandboxDenialReason =
        group?.status?.actions?.sandboxDenialReason ||
        "Sandbox-only execution is unavailable on this peer.";

    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState("");
    const [folders, setFolders] = useState([]);
    const [models, setModels] = useState([]);
    const [canWorktree, setCanWorktree] = useState(false);
    const [folder, setFolder] = useState("");
    const [model, setModel] = useState("");
    const [title, setTitle] = useState("");
    const [thinking, setThinking] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [message, setMessage] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState("");
    // Kept until definite outcome or explicit Discard so retries reuse the exact operationKey + payload.
    const [pendingIntent, setPendingIntent] = useState(null);
    const messageRef = useRef(null);

    async function loadOptions(refresh = false) {
        if (!active) {
            return;
        }

        setLoading(true);
        setLoadError("");

        try {
            if (isSandboxOnly) {
                const modelRes = await peersApi.models(linkId, refresh);
                const nextModels = Array.isArray(modelRes?.models) ? modelRes.models : [];

                setFolders([]);
                setFolder("");
                setCanWorktree(false);
                setWorktree(false);
                setModels(nextModels);
                setModel((prev) =>
                    nextModels.some((item) => item.id === prev) ? prev : (nextModels[0]?.id ?? ""),
                );
            } else {
                const folderRes = await peersApi.folders(linkId, refresh);
                const modelRes = await peersApi.models(linkId, refresh);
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
                    const chosenItem = nextFolders.find((item) => item.label === chosen);

                    if (!nextCanWorktree || chosenItem?.worktree !== true) {
                        setWorktree(false);
                    }

                    return chosen;
                });
                setModel((prev) =>
                    nextModels.some((item) => item.id === prev) ? prev : (nextModels[0]?.id ?? ""),
                );
            }
        } catch (err) {
            setLoadError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    }

    useEffect(() => {
        void loadOptions(false);
    }, [linkId, active, isSandboxOnly]);

    useEffect(() => {
        if (!loading && loadError === "") {
            messageRef.current?.focus();
        }
    }, [loading, loadError]);

    if (!active) {
        return null;
    }

    async function runStart(intent) {
        setSubmitting(true);
        setError("");

        try {
            const result = await peersApi.startSession(linkId, intent);

            setPendingIntent(null);

            if (result?.status === "replayed" || result?.status === "recovered") {
                notify("info", `Reconciled start on ${peerName} (${result.status}, no duplicate).`);
            }

            void refreshPeerSessions({ force: true });
            closeSheet();
            openPeerSession(linkId, result.sessionId);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);

            if (isAmbiguousPeerMutationError(err)) {
                setPendingIntent({ intent, message: msg });
                setError("");
            } else {
                setPendingIntent(null);
                setError(msg);
            }
        } finally {
            setSubmitting(false);
        }
    }

    const selectedFolderObj = folders.find((item) => item.label === folder);
    const selectedModelObj = models.find((item) => item.id === model);
    const folderSupportsWorktree = canWorktree && selectedFolderObj?.worktree === true;
    const showFolderPicker = !isSandboxOnly && folders.length > 1;
    const showModelPicker = models.length > 1;
    const selectedModelLabel = selectedModelObj?.name || selectedModelObj?.id || "";

    function handleSubmit(event) {
        event.preventDefault();

        if (submitting || pendingIntent !== null) {
            return;
        }

        if (isSandboxOnly && !sandboxReady) {
            setError(sandboxDenialReason);

            return;
        }

        if (!isSandboxOnly && folder === "") {
            setError("No starting folder is available for this machine.");

            return;
        }

        if (model === "") {
            setError("No model is available for this machine.");

            return;
        }

        const text = message.trim();

        if (text === "") {
            setError("Enter a first message to start the session.");

            return;
        }

        const intent = isSandboxOnly
            ? {
                  operationKey: makeOperationKey(),
                  sandbox: true,
                  model,
                  message: text,
                  ...(title.trim() === "" ? {} : { title: title.trim() }),
                  ...(thinking === "" ? {} : { thinking }),
              }
            : {
                  operationKey: makeOperationKey(),
                  folder,
                  model,
                  message: text,
                  ...(title.trim() === "" ? {} : { title: title.trim() }),
                  ...(thinking === "" ? {} : { thinking }),
                  worktree: folderSupportsWorktree && worktree,
              };

        void runStart(intent);
    }

    const readyToStart = models.length > 0 && (isSandboxOnly ? sandboxReady : folders.length > 0);
    const defaultSummaryParts = [];

    if (isSandboxOnly) {
        defaultSummaryParts.push("Offline sandbox");
    } else if (folder !== "") {
        defaultSummaryParts.push(folder);
    }

    if (selectedModelLabel !== "") {
        defaultSummaryParts.push(selectedModelLabel);
    }

    return html`<${Sheet} title=${`New session on ${peerName}`} onClose=${closeSheet}>
        <div class="peer-start-sheet">
            ${
                isSandboxOnly &&
                html`<div
                    class="peer-info-box small"
                    role="note"
                    data-peer-start-sandbox-only="true"
                >
                    <strong>Sandbox-only:</strong> Starts in an empty offline Gondolin sandbox on
                    ${" "}<strong>${peerName}</strong> (no host folders or git worktrees).
                </div>`
            }
            ${
                isSandboxOnly &&
                !sandboxReady &&
                html`<div
                    class="error-box small"
                    role="alert"
                    data-peer-start-sandbox-unavailable="true"
                >
                    ${sandboxDenialReason}
                </div>`
            }
            ${
                loading
                    ? html`<${Loader} label=${`Loading ${peerName}…`} />`
                    : loadError !== ""
                      ? html`<div class="peer-inline-error">
                            <div class="error-box">${loadError}</div>
                            <button
                                type="button"
                                class="button"
                                onClick=${() => void loadOptions(true)}
                            >
                                Retry
                            </button>
                        </div>`
                      : html`<form class="peer-form" onSubmit=${handleSubmit} novalidate>
                            ${
                                defaultSummaryParts.length > 0 &&
                                html`<div
                                    class="peer-start-defaults small muted"
                                    data-peer-start-defaults="true"
                                >
                                    ${defaultSummaryParts.join(" · ")}
                                </div>`
                            }
                            ${
                                !isSandboxOnly &&
                                folders.length === 0 &&
                                html`<div class="error-box">
                                    No starting folder is authorized for this link on ${peerName}.
                                </div>`
                            }
                            ${
                                models.length === 0 &&
                                html`<div class="error-box">
                                    No model is allowed for this link on ${peerName}.
                                </div>`
                            }
                            <label class="peer-field">
                                <span class="small">Message</span>
                                <textarea
                                    ref=${messageRef}
                                    class="peer-textarea"
                                    rows="3"
                                    placeholder=${`What should Pi do on ${peerName}?`}
                                    value=${message}
                                    disabled=${submitting || pendingIntent !== null}
                                    onInput=${(event) => setMessage(event.currentTarget.value)}
                                    onKeyDown=${(event) => {
                                        if (
                                            event.key === "Enter" &&
                                            (event.metaKey || event.ctrlKey)
                                        ) {
                                            event.preventDefault();
                                            event.currentTarget.form?.requestSubmit();
                                        }
                                    }}
                                ></textarea>
                            </label>
                            ${
                                showFolderPicker &&
                                html`<label class="peer-field">
                                    <span class="small">Folder on ${peerName}</span>
                                    <select
                                        class="peer-input"
                                        data-peer-start-folder="true"
                                        value=${folder}
                                        disabled=${submitting || pendingIntent !== null}
                                        onChange=${(event) => {
                                            const next = event.currentTarget.value;
                                            const nextObj = folders.find(
                                                (item) => item.label === next,
                                            );

                                            setFolder(next);

                                            if (!canWorktree || nextObj?.worktree !== true) {
                                                setWorktree(false);
                                            }
                                        }}
                                    >
                                        ${folders.map(
                                            (item) =>
                                                html`<option key=${item.label} value=${item.label}>
                                                    ${
                                                        canWorktree && item.worktree === true
                                                            ? `${item.label} (git worktree eligible)`
                                                            : item.label
                                                    }
                                                </option>`,
                                        )}
                                    </select>
                                </label>`
                            }
                            ${
                                showModelPicker &&
                                html`<label class="peer-field">
                                    <span class="small">Model on ${peerName}</span>
                                    <select
                                        class="peer-input"
                                        data-peer-start-model="true"
                                        value=${model}
                                        disabled=${submitting || pendingIntent !== null}
                                        onChange=${(event) => setModel(event.currentTarget.value)}
                                    >
                                        ${models.map(
                                            (item) =>
                                                html`<option key=${item.id} value=${item.id}>
                                                    ${item.name || item.id}
                                                </option>`,
                                        )}
                                    </select>
                                </label>`
                            }
                            ${
                                !isSandboxOnly &&
                                canWorktree &&
                                folders.length > 0 &&
                                html`<div class="peer-field" data-peer-worktree-control="true">
                                    <label class="peer-check-row">
                                        <input
                                            type="checkbox"
                                            data-peer-start-worktree="true"
                                            checked=${folderSupportsWorktree && worktree}
                                            disabled=${
                                                submitting ||
                                                pendingIntent !== null ||
                                                !folderSupportsWorktree
                                            }
                                            onChange=${(event) =>
                                                setWorktree(event.currentTarget.checked)}
                                        />
                                        <span class="small">
                                            Start in an isolated git worktree on ${peerName}
                                        </span>
                                    </label>
                                    <span class="muted small">
                                        ${
                                            folderSupportsWorktree
                                                ? `Creates a fresh branch on ${peerName} without touching its main checkout.`
                                                : `Selected folder is not a pinned git repository root on ${peerName}.`
                                        }
                                    </span>
                                </div>`
                            }
                            ${
                                pendingIntent !== null &&
                                html`<div class="peer-reconcile-box" role="alert">
                                    <div class="peer-reconcile-title">
                                        <${Icon} name="shield" size=${15} />
                                        <span>Start outcome uncertain</span>
                                    </div>
                                    <p class="small">
                                        ${pendingIntent.message} Retry with the exact same operation
                                        key so ${peerName} does not create a duplicate session, or
                                        discard to start over.
                                    </p>
                                    <div class="peer-actions-row">
                                        <button
                                            type="button"
                                            class="button primary"
                                            disabled=${submitting}
                                            onClick=${() => void runStart(pendingIntent.intent)}
                                        >
                                            ${submitting ? "Retrying…" : "Retry same start"}
                                        </button>
                                        <button
                                            type="button"
                                            class="button"
                                            disabled=${submitting}
                                            onClick=${() => setPendingIntent(null)}
                                        >
                                            Discard
                                        </button>
                                    </div>
                                </div>`
                            }
                            ${error !== "" && html`<div class="error-box">${error}</div>`}
                            <div class="peer-actions-row">
                                <button
                                    type="submit"
                                    class="button primary"
                                    disabled=${
                                        submitting || pendingIntent !== null || !readyToStart
                                    }
                                >
                                    ${submitting ? "Starting…" : "Start session"}
                                </button>
                                <button
                                    type="button"
                                    class="button"
                                    disabled=${submitting}
                                    onClick=${closeSheet}
                                >
                                    Cancel
                                </button>
                            </div>
                            <details class="peer-advanced" data-peer-start-options="true">
                                <summary class="peer-advanced-summary small">More options</summary>
                                <div class="peer-advanced-body">
                                    <label class="peer-field">
                                        <span class="small">Title (optional)</span>
                                        <input
                                            class="peer-input"
                                            type="text"
                                            maxlength="120"
                                            placeholder="Short session title"
                                            value=${title}
                                            disabled=${submitting || pendingIntent !== null}
                                            onInput=${(event) =>
                                                setTitle(event.currentTarget.value)}
                                        />
                                    </label>
                                    <label class="peer-field">
                                        <span class="small">Thinking level</span>
                                        <select
                                            class="peer-input"
                                            value=${thinking}
                                            disabled=${submitting || pendingIntent !== null}
                                            onChange=${(event) =>
                                                setThinking(event.currentTarget.value)}
                                        >
                                            ${THINKING_LEVELS.map(
                                                ([value, label]) =>
                                                    html`<option key=${value} value=${value}>
                                                        ${label}
                                                    </option>`,
                                            )}
                                        </select>
                                    </label>
                                    <div class="peer-actions-row">
                                        <button
                                            type="button"
                                            class="button small ghost"
                                            disabled=${submitting || pendingIntent !== null}
                                            onClick=${() => void loadOptions(true)}
                                        >
                                            Refresh options
                                        </button>
                                    </div>
                                </div>
                            </details>
                        </form>`
            }
        </div>
    <//>`;
}
