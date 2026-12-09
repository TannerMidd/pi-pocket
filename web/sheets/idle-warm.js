// Idle prompt cache warming: per-session sheet and shared mode controls.
import { useEffect, useState } from "preact/hooks";
import { api, canSteer, closeSheet, serverClockOffset, store } from "../store.js";
import { countdown, html, Sheet, useSecond } from "../ui.js";

/** Optional quick minute presets: a convenience alongside the free-entry minutes box. */
export const IDLE_WARM_PRESETS = [15, 30, 60, 120];

const MIN_MINUTES = 1;
const MAX_MINUTES = 1440;

/** Human label for an idle cache warming mode or override. */
export function formatIdleWarmMode(mode) {
    if (mode === "inherit") {
        return "Default";
    }

    if (mode === "auto") {
        return "While worthwhile";
    }

    if (mode && typeof mode === "object" && typeof mode.minutes === "number") {
        return `${mode.minutes} min`;
    }

    return "Off";
}

/** Human badge text for a session's idle warming state. */
export function formatIdleWarmState(state) {
    switch (state) {
        case "warming":
            return "Warming";
        case "stopped":
            return "Stopped";
        case "ineligible":
            return "Ineligible";
        case "ready":
            return "Ready";
        default:
            return "Off";
    }
}

/** Concise hint for session menu rows. */
export function formatIdleWarmHint(status, globalMode = "off") {
    if (status?.state === "warming") {
        const warms = status.warms ?? 0;
        const spent = status.spent ?? 0;

        return `Warming · ${warms} · $${spent.toFixed(2)}`;
    }

    const override = status?.override ?? "inherit";

    if (override === "inherit") {
        return `Default (${formatIdleWarmMode(globalMode)})`;
    }

    return formatIdleWarmMode(override);
}

function parseMinutes(raw) {
    const clean = String(raw ?? "").trim();

    if (!/^\d+$/.test(clean)) {
        return null;
    }

    const value = Number(clean);

    if (!Number.isSafeInteger(value) || value < MIN_MINUTES || value > MAX_MINUTES) {
        return null;
    }

    return value;
}

const minutesOf = (mode) =>
    mode && typeof mode === "object" && typeof mode.minutes === "number" ? mode.minutes : null;

/**
 * Compact mode selector: Off, While worthwhile, optional Default (inherit), plus free-entry positive whole minutes
 * (1..1440) and optional quick-preset chips.
 */
export function IdleWarmControls({
    mode = "off",
    allowInherit = false,
    globalMode = "off",
    disabled = false,
    canEnable = true,
    onSelect,
    label = "Idle cache warming mode",
}) {
    const activeMinutes = minutesOf(mode);
    const [draft, setDraft] = useState(() => (activeMinutes === null ? "" : String(activeMinutes)));
    const [error, setError] = useState(null);

    useEffect(() => {
        if (activeMinutes !== null) {
            setDraft(String(activeMinutes));
            setError(null);
        }
    }, [activeMinutes]);

    const inheritDisabled = disabled || !canEnable;
    const enableDisabled = disabled || !canEnable;

    const choose = (next) => {
        setError(null);
        onSelect(next);
    };

    const submitCustom = (event) => {
        event.preventDefault();

        const parsed = parseMinutes(draft);

        if (parsed === null) {
            setError(`Enter a whole number of minutes (${MIN_MINUTES}–${MAX_MINUTES}).`);

            return;
        }

        setError(null);
        onSelect({ minutes: parsed });
    };

    return html`<div class="idle-warm-controls" data-part="idle-warm-controls">
        <div class="segmented" role="group" aria-label=${label}>
            ${
                allowInherit &&
                html`<button
                    type="button"
                    class=${mode === "inherit" ? "on" : ""}
                    data-warm-mode="inherit"
                    aria-pressed=${mode === "inherit"}
                    title=${`Use server default (${formatIdleWarmMode(globalMode)})`}
                    disabled=${inheritDisabled}
                    onClick=${() => choose("inherit")}
                >
                    Default
                </button>`
            }
            <button
                type="button"
                class=${mode === "off" ? "on" : ""}
                data-warm-mode="off"
                aria-pressed=${mode === "off"}
                disabled=${disabled}
                onClick=${() => choose("off")}
            >
                Off
            </button>
            <button
                type="button"
                class=${mode === "auto" ? "on" : ""}
                data-warm-mode="auto"
                aria-pressed=${mode === "auto"}
                disabled=${enableDisabled}
                onClick=${() => choose("auto")}
            >
                While worthwhile
            </button>
        </div>
        <form class="idle-warm-custom" onSubmit=${submitCustom} noValidate>
            <input
                type="number"
                min=${MIN_MINUTES}
                max=${MAX_MINUTES}
                step="1"
                inputmode="numeric"
                class="idle-warm-input"
                aria-label="Custom idle warming minutes"
                placeholder="Minutes (1–1440)"
                value=${draft}
                disabled=${enableDisabled}
                onInput=${(event) => {
                    setDraft(event.currentTarget.value);
                    setError(null);
                }}
            />
            <button
                type="submit"
                class="button small"
                data-part="idle-warm-apply"
                disabled=${enableDisabled}
            >
                Apply
            </button>
        </form>
        <div class="idle-warm-presets" role="group" aria-label="Quick minute presets">
            ${IDLE_WARM_PRESETS.map(
                (minutes) => html`<button
                    type="button"
                    class=${`button small ghost ${activeMinutes === minutes ? "on" : ""}`}
                    data-warm-preset=${minutes}
                    aria-pressed=${activeMinutes === minutes}
                    disabled=${enableDisabled}
                    onClick=${() => {
                        setDraft(String(minutes));
                        choose({ minutes });
                    }}
                >
                    ${minutes}m
                </button>`,
            )}
        </div>
        ${error && html`<div class="warn small" role="alert">${error}</div>`}
    </div>`;
}

/** Per-session idle cache warming sheet: live status, one-tap Stop, and mode override. */
export function IdleWarmSheet({ id }) {
    const { view, sessions, me, server, conversationId } = store.state;
    const isOpen = id === conversationId;
    const owner = me?.role === "owner";
    const steer = canSteer();
    const globalMode = server?.idleCacheWarm ?? "off";
    const session = sessions.find((each) => each.id === id);
    const forbiddenWorker = session?.linkedFrom !== undefined || session?.linkedOrigin === true;
    const [localStatus, setLocalStatus] = useState(null);
    const [loaded, setLoaded] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);

    useEffect(() => {
        setLocalStatus(null);
        setLoaded(false);
        setError(null);

        if (isOpen || id == null || forbiddenWorker) {
            return;
        }

        let cancelled = false;

        api(`c/${id}/cache-warm`)
            .then((answer) => {
                if (!cancelled) {
                    setLocalStatus(answer?.idleWarm ?? null);
                    setLoaded(true);
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setLoaded(true);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [id, isOpen, forbiddenWorker]);

    const unavailable =
        forbiddenWorker ||
        (isOpen && view.conversation !== null && view.idleWarm === null) ||
        (!isOpen && loaded && localStatus === null);
    const status = isOpen ? (view.idleWarm ?? localStatus) : localStatus;
    const isWarming = status?.state === "warming";
    const now = useSecond(isWarming) + serverClockOffset();
    const currentMode = status?.override ?? session?.idleCacheWarm ?? "inherit";

    const applyStatus = (idleWarm) => {
        if (!idleWarm) {
            return;
        }

        setLocalStatus(idleWarm);

        if (store.state.conversationId === id) {
            store.set((state) => ({ view: { ...state.view, idleWarm } }));
        }
    };

    const saveMode = async (mode) => {
        setSaving(true);
        setError(null);

        try {
            const answer = await api(`c/${id}/cache-warm`, { mode });

            applyStatus(answer?.idleWarm);
        } catch (failure) {
            setError(failure?.message ?? "Could not update idle cache warming.");
        } finally {
            setSaving(false);
        }
    };

    const stopWarming = async () => {
        setSaving(true);
        setError(null);

        try {
            const answer = await api(`c/${id}/cache-warm/stop`, {});

            applyStatus(answer?.idleWarm);
        } catch (failure) {
            setError(failure?.message ?? "Could not stop idle cache warming.");
        } finally {
            setSaving(false);
        }
    };

    const warms = status?.warms ?? 0;
    const spent = status?.spent ?? 0;

    if (unavailable) {
        return html`<${Sheet} title="Keep cache warm" onClose=${closeSheet}>
            <div class="idle-warm-sheet" data-part="idle-warm-sheet">
                <p class="muted small" data-part="idle-warm-unavailable">
                    Idle cache warming applies only to ordinary sessions. Background workers, subagents, and PiP are not kept warm.
                </p>
            </div>
        <//>`;
    }

    return html`<${Sheet} title="Keep cache warm" onClose=${closeSheet}>
        <div class="idle-warm-sheet" data-part="idle-warm-sheet">
            <p class="muted small">
                Keeps this session's prompt cache warm after a clean reply. Off by default; never wakes old sessions or replays after restart.
            </p>
            ${
                status &&
                html`<div class="idle-warm-status" data-part="idle-warm-status">
                    <div class="idle-warm-status-head">
                        <span
                            class=${`idle-warm-badge state-${status.state}`}
                            data-part="idle-warm-state"
                        >
                            ${formatIdleWarmState(status.state)}
                        </span>
                        <span class="num small muted">
                            ${warms} ${warms === 1 ? "warm" : "warms"} · $${spent.toFixed(3)}
                        </span>
                    </div>
                    <div class="small muted">
                        Effective: ${formatIdleWarmMode(status.effective)}
                        ${
                            status.override === "inherit"
                                ? ` (server default: ${formatIdleWarmMode(globalMode)})`
                                : ""
                        }
                    </div>
                    ${
                        isWarming &&
                        (status.nextAt !== undefined || status.untilAt !== undefined) &&
                        html`<div class="small muted num" data-part="idle-warm-countdown">
                            ${
                                status.nextAt !== undefined
                                    ? `Next ping in ${countdown(status.nextAt, now)}`
                                    : ""
                            }
                            ${
                                status.nextAt !== undefined && status.untilAt !== undefined
                                    ? " · "
                                    : ""
                            }
                            ${
                                status.untilAt !== undefined
                                    ? `Ends in ${countdown(status.untilAt, now)}`
                                    : ""
                            }
                        </div>`
                    }
                    ${
                        status.reason &&
                        html`<div class="small muted" data-part="idle-warm-reason">
                            ${status.reason}
                        </div>`
                    }
                    ${
                        isWarming &&
                        steer &&
                        html`<div class="idle-warm-status-actions">
                            <button
                                type="button"
                                class="button small"
                                data-part="idle-warm-stop"
                                disabled=${saving}
                                onClick=${stopWarming}
                            >
                                Stop warming
                            </button>
                        </div>`
                    }
                </div>`
            }
            ${
                !isOpen &&
                !status &&
                html`<p class="muted small">
                    Open this session to view live warming status.
                </p>`
            }
            ${
                steer
                    ? html`<${IdleWarmControls}
                          mode=${currentMode}
                          allowInherit=${true}
                          globalMode=${globalMode}
                          disabled=${saving}
                          canEnable=${owner}
                          onSelect=${saveMode}
                          label="Session idle cache warming mode"
                      />`
                    : html`<div class="idle-warm-readonly small muted" data-part="idle-warm-readonly">
                          Mode: ${formatIdleWarmMode(currentMode)}
                          ${currentMode === "inherit" ? ` (${formatIdleWarmMode(globalMode)})` : ""}
                      </div>`
            }
            ${
                !owner &&
                html`<p class="muted small">
                    ${
                        steer
                            ? "Only the owner can turn on or extend idle warming. You can turn it off or stop active warming."
                            : "Read-only status. Only the owner can turn on or change idle warming."
                    }
                </p>`
            }
            ${error && html`<div class="error-box small" role="alert">${error}</div>`}
        </div>
    <//>`;
}
