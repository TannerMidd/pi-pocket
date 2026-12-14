import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api-client.js";
import { html, Spinner } from "./ui.js";

export function formatStorageBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes)) {
        return "unknown";
    }

    const negative = bytes < 0;
    const value = Math.abs(bytes);

    if (value < 1024) {
        return `${negative ? "-" : ""}${Math.round(value)} B`;
    }

    const units = ["KB", "MB", "GB", "TB"];
    let scaled = value / 1024;
    let unit = 0;

    while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024;
        unit++;
    }

    const formatted = scaled >= 10 ? Math.round(scaled) : scaled.toFixed(1);

    return `${negative ? "-" : ""}${formatted} ${units[unit]}`;
}

const IDLE_STATE = { key: null, phase: "idle", preview: null, error: null };
const DISABLED_STATE = { key: null, phase: "disabled", preview: null, error: null };
const LOADING_STATE = { key: null, phase: "loading", preview: null, error: null };

/**
 * Fetch the read-only worktree placement preview only while a worktree is requested.
 * Invalidates displayed state synchronously on input identity changes, aborts in-flight requests,
 * and ignores stale answers.
 */
export function useWorktreePreview({
    enabled,
    endpoint,
    key = "",
    worktreesEnabled = true,
    debounceMs = 0,
}) {
    const [state, setState] = useState(IDLE_STATE);
    const [nonce, setNonce] = useState(0);
    const requestRef = useRef(0);
    const targetKey =
        enabled && endpoint && worktreesEnabled ? `${endpoint}\0${key ?? ""}\0${nonce}` : null;
    const activeKeyRef = useRef(targetKey);

    activeKeyRef.current = targetKey;

    useEffect(() => {
        const request = ++requestRef.current;

        if (!enabled || !endpoint) {
            setState(IDLE_STATE);

            return undefined;
        }

        if (!worktreesEnabled) {
            setState(DISABLED_STATE);

            return undefined;
        }

        const controller = new AbortController();

        setState({ key: targetKey, phase: "loading", preview: null, error: null });

        const run = () => {
            api(endpoint, undefined, { signal: controller.signal }).then(
                (data) => {
                    if (
                        request !== requestRef.current ||
                        activeKeyRef.current !== targetKey ||
                        controller.signal.aborted
                    ) {
                        return;
                    }

                    if (!data || typeof data.ok !== "boolean" || typeof data.status !== "string") {
                        setState({
                            key: targetKey,
                            phase: "error",
                            preview: null,
                            error: "Could not read the worktree placement preview.",
                        });

                        return;
                    }

                    setState({ key: targetKey, phase: "done", preview: data, error: null });
                },
                (failure) => {
                    if (
                        request !== requestRef.current ||
                        activeKeyRef.current !== targetKey ||
                        controller.signal.aborted ||
                        failure?.name === "AbortError"
                    ) {
                        return;
                    }

                    setState({
                        key: targetKey,
                        phase: "error",
                        preview: null,
                        error: failure?.message || "Could not check worktree placement.",
                    });
                },
            );
        };

        let timer = null;

        if (debounceMs > 0) {
            timer = setTimeout(run, debounceMs);
        } else {
            run();
        }

        return () => {
            if (timer !== null) {
                clearTimeout(timer);
            }

            controller.abort();
        };
    }, [enabled, endpoint, targetKey, worktreesEnabled, debounceMs]);

    const current =
        !enabled || !endpoint
            ? IDLE_STATE
            : !worktreesEnabled
              ? DISABLED_STATE
              : state.key === targetKey
                ? state
                : LOADING_STATE;
    const ready = Boolean(
        enabled &&
        worktreesEnabled &&
        current.phase === "done" &&
        current.preview?.ok === true &&
        current.preview.status === "ready",
    );

    return {
        phase: current.phase,
        preview: current.preview,
        error: current.error,
        ready,
        retry: () => setNonce((count) => count + 1),
    };
}

export function WorktreePreview({ active, state, owner = false, compact = false }) {
    if (!active || state.phase === "idle") {
        return null;
    }

    const baseClass = `wt-preview${compact ? " compact" : ""}`;

    if (state.phase === "loading") {
        return html`<div class=${`${baseClass} loading`} role="status" data-part="worktree-preview">
            <span class="wt-preview-loading">
                <${Spinner} /> Checking worktree destination and free space…
            </span>
        </div>`;
    }

    if (state.phase === "disabled" || state.preview?.status === "disabled") {
        const reason =
            state.preview?.reason ?? "New Pocket-managed worktrees are turned off by the owner.";
        const fallbackTip = owner
            ? "Turn Allow new worktrees on in Worktrees, or turn off the worktree option to use this folder instead."
            : "Ask the owner to allow new worktrees, or turn off the worktree option to use this folder instead.";

        return html`<div
            class=${`${baseClass} err`}
            role="status"
            data-part="worktree-preview"
            data-status="disabled"
        >
            <div class="wt-preview-head">
                <strong>New worktrees are turned off</strong>
            </div>
            <p class="wt-preview-reason">${reason}</p>
            <p class="wt-preview-note">${fallbackTip}</p>
        </div>`;
    }

    if (state.phase === "error") {
        return html`<div
            class=${`${baseClass} err`}
            role="alert"
            data-part="worktree-preview"
            data-status="error"
        >
            <div class="wt-preview-head">
                <strong>Could not check worktree placement</strong>
                <button
                    type="button"
                    class="button small"
                    data-action="retry-worktree-preview"
                    onClick=${state.retry}
                >
                    Retry
                </button>
            </div>
            <p class="wt-preview-reason">${state.error}</p>
            <p class="wt-preview-note">
                Turn off the worktree option to use the current folder instead.
            </p>
        </div>`;
    }

    const { preview } = state;

    if (!preview) {
        return null;
    }

    const { placement, space } = preview;
    const tone = !preview.ok ? "err" : space?.lowSpaceWarning ? "warn" : "ready";
    const breakdownTitle = space
        ? `Estimated ${formatStorageBytes(space.estimatedBytes)} checkout + ${formatStorageBytes(space.headroomBytes)} headroom (${space.trackedFiles} tracked ${space.trackedFiles === 1 ? "file" : "files"})`
        : undefined;
    const guidance = Array.isArray(preview.guidance) ? preview.guidance.slice(0, 3) : [];

    return html`<div
        class=${`${baseClass} ${tone}`}
        role=${preview.ok ? "status" : "alert"}
        data-part="worktree-preview"
        data-status=${preview.status}
    >
        ${
            placement &&
            html`<div class="wt-preview-head">
                <span class="wt-preview-dest">
                    <span class="muted">Destination:</span> ${placement.destinationLabel}
                </span>
                ${placement.isOverride && html`<span class="wt-badge">Override</span>`}
                ${!placement.exists && html`<span class="wt-badge muted-badge">New root</span>`}
            </div>`
        }
        ${
            placement?.destinationPath &&
            html`<div class="wt-preview-path mono" title=${placement.destinationPath}>
                ${placement.destinationPath}
            </div>`
        }
        ${
            space &&
            html`<div class="wt-preview-metrics" title=${breakdownTitle}>
                <span>
                    Available: <strong>${formatStorageBytes(space.effectiveAvailableBytes)}</strong>${
                        space.inFlightReservedBytes > 0
                            ? ` (${formatStorageBytes(space.inFlightReservedBytes)} reserved)`
                            : ""
                    }
                </span>
                <span>
                    Est. needed: <strong>~${formatStorageBytes(space.requiredBytes)}</strong>
                </span>
                ${
                    preview.ok &&
                    html`<span>
                        After: <strong>~${formatStorageBytes(space.remainingAfterBytes)}</strong>
                    </span>`
                }
            </div>`
        }
        ${
            preview.ok &&
            space?.lowSpaceWarning &&
            html`<p class="wt-preview-warn">
                Low free space will remain on this drive after checkout.
            </p>`
        }
        ${!preview.ok && preview.reason && html`<p class="wt-preview-reason">${preview.reason}</p>`}
        ${
            !preview.ok &&
            guidance.length > 0 &&
            html`<ul class="wt-preview-guidance">
                ${guidance.map((line, index) => html`<li key=${index}>${line}</li>`)}
            </ul>`
        }
        ${
            preview.ok &&
            space?.caveats?.length > 0 &&
            html`<p class="wt-preview-note">${space.caveats[0]}</p>`
        }
    </div>`;
}
