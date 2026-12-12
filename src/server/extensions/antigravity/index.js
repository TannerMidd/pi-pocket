// Antigravity's browser module (owner only): session-local active & finished runs with one-tap virtual agy terminal
// access, clean transcript tool-call cards, and one canonical owner-wide defaults editor.
import { createRunView } from "./run-view.js";

export const pocketApi = 2;

const CUSTOM = "__custom__";
const EFFORTS = [
    { value: "default", label: "Antigravity's default" },
    { value: "low", label: "low" },
    { value: "medium", label: "medium" },
    { value: "high", label: "high" },
    { value: "xhigh", label: "xhigh" },
    { value: "max", label: "max" },
];
const VARIANT_ORDER = ["low", "medium", "high", "xhigh", "extra", "max"];
const MODE_CHOICES = [
    { value: "plan", label: "Plan", detail: "Read and plan without changing files." },
    {
        value: "accept-edits",
        label: "Accept edits",
        detail: "Change files without asking.",
    },
    { value: "auto", label: "Auto", detail: "Antigravity decides what to allow." },
    {
        value: "skip-permissions",
        label: "Skip permissions (dangerous)",
        detail: "Skip all permission prompts.",
    },
];
const BAKED_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i;

const isActiveRun = (run) => run?.status === "running" || run?.status === "starting";

function isOrchestrator(model, models) {
    const trimmed = String(model ?? "").trim();

    if (trimmed === "") {
        return false;
    }

    const listed = models.find((item) => item.id === trimmed);

    if (listed !== undefined) {
        return listed.orchestrator === true;
    }

    return (
        /^gemini-pro-orchestrator(?:$|[-\s(])/i.test(trimmed) ||
        /^orchestrator(?:$|[-\s(])/i.test(trimmed)
    );
}

function hasBakedEffort(model, models) {
    const trimmed = String(model ?? "").trim();

    if (trimmed === "") {
        return false;
    }

    const listed = models.find((item) => item.id === trimmed);

    if (listed !== undefined) {
        return listed.bakedEffort === true || listed.orchestrator === true;
    }

    return isOrchestrator(trimmed, models) || BAKED_SUFFIX.test(trimmed);
}

/** Group flat `agy models` entries by family (e.g. "Gemini 4 Neon" -> Low/Medium/High/XHigh). */
function groupModels(models) {
    const byFamily = new Map();

    for (const item of models) {
        const family = item.family || item.label || item.id;
        let group = byFamily.get(family);

        if (group === undefined) {
            group = { family, orchestrator: item.orchestrator === true, items: [] };
            byFamily.set(family, group);
        }

        group.items.push(item);
    }

    for (const group of byFamily.values()) {
        const hasThinking = group.items.every((item) =>
            VARIANT_ORDER.includes(String(item.variant ?? "").toLowerCase()),
        );

        if (hasThinking && group.items.length > 1) {
            group.items.sort(
                (a, b) =>
                    VARIANT_ORDER.indexOf(a.variant.toLowerCase()) -
                    VARIANT_ORDER.indexOf(b.variant.toLowerCase()),
            );
        }
    }

    return [...byFamily.values()];
}

function oneLine(value, max = 90) {
    if (typeof value !== "string") {
        return "";
    }

    const clean = value.replace(/\s+/g, " ").trim();

    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatAge(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    const minutes = Math.floor(seconds / 60);
    const rem = seconds % 60;

    if (minutes < 60) {
        return rem === 0 ? `${minutes}m` : `${minutes}m ${rem}s`;
    }

    const hours = Math.floor(minutes / 60);
    const remMin = minutes % 60;

    return `${hours}h ${String(remMin).padStart(2, "0")}m`;
}

function shortTokens(value) {
    const count = Number(value) || 0;

    if (count >= 1_000_000) {
        return `${(count / 1_000_000).toFixed(1)}M`;
    }

    if (count >= 1_000) {
        return `${(count / 1_000).toFixed(1)}k`;
    }

    return String(count);
}

function runStateBadge(run) {
    if (isActiveRun(run)) {
        return {
            label: run.status === "starting" ? "starting" : "running",
            cls: "agy-badge agy-badge-running",
        };
    }

    if (run.finishedReason) {
        return { label: "ended early", cls: "agy-badge agy-badge-warn" };
    }

    if (run.resultStatus === "SUCCESS") {
        return { label: "done", cls: "agy-badge agy-badge-ok" };
    }

    if (run.status === "stopped") {
        return { label: "stopped", cls: "agy-badge agy-badge-warn" };
    }

    if (run.resultStatus === "ERROR" || run.status === "failed" || run.status === "lost") {
        return { label: run.status === "lost" ? "lost" : "failed", cls: "agy-badge agy-badge-err" };
    }

    return { label: run.outcome || run.status, cls: "agy-badge" };
}

function runsHint(active, finished) {
    if (active.length > 0 && finished.length > 0) {
        return `${active.length} running · ${finished.length} finished`;
    }

    if (active.length > 0) {
        return `${active.length} running`;
    }

    return `${finished.length} ${finished.length === 1 ? "run" : "runs"}`;
}

function validateAutoCompact(raw) {
    const clean = String(raw ?? "")
        .trim()
        .replace(/[,_\s]+/g, "");

    if (clean === "") {
        return null;
    }

    const pct = /^(\d+)%$/.exec(clean);

    if (pct !== null) {
        const value = Number(pct[1]);

        return value >= 20 && value <= 100
            ? null
            : "Auto-compact percentage must be between 20% and 100%.";
    }

    const tok = /^(\d+(?:\.\d+)?)([km])?$/i.exec(clean);

    if (tok !== null) {
        const unit = tok[2]?.toLowerCase();
        const count = Math.round(
            Number(tok[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1),
        );

        return Number.isSafeInteger(count) && count >= 100_000
            ? null
            : "Auto-compact token count must be at least 100K (100000).";
    }

    return "Auto-compact threshold must be a token count (e.g. 250K) or percentage (e.g. 40%).";
}

function validateBinaryPath(raw) {
    const clean = String(raw ?? "").trim();

    if (clean === "") {
        return null;
    }

    if (clean.includes("\0")) {
        return "Path to agy cannot contain null bytes.";
    }

    if (!clean.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(clean)) {
        return "Path to agy must be an absolute path, or empty to use PATH.";
    }

    return null;
}

async function saveExtensionSettings(change) {
    const response = await fetch("/api/extension-settings/antigravity", {
        method: "PUT",
        headers: {
            "X-Pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(change),
    });
    const text = await response.text();
    let data = {};

    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        data = { error: text };
    }

    if (!response.ok) {
        throw new Error(data.error || `Request failed (HTTP ${response.status}).`);
    }

    return data;
}

export default function setup(pocket) {
    const { html, useEffect, useRef, useState } = pocket;

    if (pocket.me()?.role !== "owner") {
        return;
    }

    if (typeof pocket.toolCall === "function") {
        pocket.toolCall({
            tool: "antigravity",
            icon: "pulse",
            label: (args) => {
                if (args.action === "start") {
                    return args.resume ? "continue antigravity" : "antigravity";
                }

                if (args.action === "steer") {
                    return "steer antigravity";
                }

                if (args.action === "output") {
                    return "read antigravity";
                }

                if (args.action === "stop") {
                    return "stop antigravity";
                }

                if (args.action === "list") {
                    return "list antigravity runs";
                }

                return "antigravity";
            },
            subject: (args) => {
                if (args.action === "start") {
                    const task = oneLine(args.task, 100);
                    const prefix = args.folder ? `${oneLine(args.folder, 30)} · ` : "";

                    return `${prefix}${task}`;
                }

                if (args.action === "steer") {
                    const id = oneLine(args.id, 24);
                    const msg = oneLine(args.message, 70);

                    return id && msg ? `${id} · ${msg}` : id || msg;
                }

                if (args.action === "output" || args.action === "stop") {
                    return oneLine(args.id, 24);
                }

                return "";
            },
            summary: (args) => {
                if (args.action === "start") {
                    return {
                        verb: args.resume ? "continued" : "started",
                        noun: "Antigravity run",
                    };
                }

                if (args.action === "steer") {
                    return { verb: "steered", noun: "Antigravity run", by: "id" };
                }

                if (args.action === "output") {
                    return { verb: "read", noun: "Antigravity run", by: "id" };
                }

                if (args.action === "stop") {
                    return { verb: "stopped", noun: "Antigravity run", by: "id" };
                }

                return { verb: "listed Antigravity runs" };
            },
        });
    }

    // Track runs strictly for the currently open local session; never aggregate across chats.
    let currentSession = null;
    let currentEligible = true;
    let currentReason = null;
    let currentRuns = [];
    let currentError = null;
    let loadingRuns = false;
    let fetchSeq = 0;
    let activeAbort = null;
    let pollTimer = null;

    let statusItem = null;
    let topbarItem = null;
    let sessionMenuItem = null;
    let sessionLauncherItem = null;
    const runListeners = new Set();

    const snapshot = () => ({
        session: currentSession,
        eligible: currentEligible,
        reason: currentReason,
        runs: currentRuns,
        loading: loadingRuns,
        error: currentError,
    });

    const emitRuns = () => {
        const next = snapshot();

        for (const listener of runListeners) {
            listener(next);
        }
    };

    const removeSessionChrome = () => {
        statusItem?.remove();
        statusItem = null;
        topbarItem?.remove();
        topbarItem = null;
        sessionMenuItem?.remove();
        sessionMenuItem = null;
        sessionLauncherItem?.remove();
        sessionLauncherItem = null;
    };

    const openRunForSession = (sessionId, runId, focus) => {
        if (!Number.isInteger(sessionId) || sessionId <= 0 || typeof runId !== "string") {
            return;
        }

        pocket.openSheet("run", {
            session: sessionId,
            id: runId,
            ...(focus ? { focus } : {}),
        });
    };

    const syncSessionChrome = () => {
        if (currentSession === null || !currentEligible || currentRuns.length === 0) {
            removeSessionChrome();

            return;
        }

        const active = currentRuns.filter(isActiveRun);
        const finished = currentRuns.filter((run) => !isActiveRun(run));
        const hint = runsHint(active, finished);
        const boundSession = currentSession;

        if (typeof pocket.status === "function") {
            let text;
            let short;
            let title;
            let tone;
            let onActivate;

            if (active.length === 1) {
                const only = active[0];

                text = "Antigravity · 1 running";
                short = "AGY · 1";
                title = `Open terminal for Antigravity run ${only.id}${only.title ? ` — ${only.title}` : ""}`;
                tone = undefined;
                onActivate = () => openRunForSession(boundSession, only.id);
            } else if (active.length > 1) {
                text = `Antigravity · ${active.length} running`;
                short = `AGY · ${active.length}`;
                title = `${active.length} active Antigravity runs in this chat — open run list`;
                tone = undefined;
                onActivate = () => pocket.openSheet("runs");
            } else if (finished.length === 1) {
                const only = finished[0];

                text = "Antigravity · 1 run";
                short = "AGY · 1";
                title = `Open Antigravity run ${only.id}${only.title ? ` — ${only.title}` : ""}`;
                tone = "muted";
                onActivate = () =>
                    openRunForSession(boundSession, only.id, only.hasReport ? "report" : undefined);
            } else {
                text = `Antigravity · ${finished.length} runs`;
                short = `AGY · ${finished.length}`;
                title = `${finished.length} Antigravity runs in this chat — open run list`;
                tone = "muted";
                onActivate = () => pocket.openSheet("runs");
            }

            const spec = {
                id: "runs",
                text,
                short,
                title,
                ...(tone === undefined ? { tone: undefined } : { tone }),
                run: onActivate,
            };

            if (statusItem === null) {
                statusItem = pocket.status(spec);
            } else {
                statusItem.update(spec);
            }
        }

        if (typeof pocket.topbar === "function") {
            const topSpec = {
                id: "runs",
                title: `Antigravity runs (${hint})`,
                icon: "pulse",
                // Only show the accent numeric badge when work is actively running; finished runs keep a quiet icon.
                badge: active.length > 0 ? active.length : undefined,
                sheet: "runs",
            };

            if (topbarItem === null) {
                topbarItem = pocket.topbar(topSpec);
            } else {
                topbarItem.update(topSpec);
            }
        }

        if (typeof pocket.menu === "function") {
            const menuSpec = {
                id: "session-runs",
                label: "Antigravity runs",
                hint,
                group: "session",
                icon: "pulse",
                sheet: "runs",
            };

            if (sessionMenuItem === null) {
                sessionMenuItem = pocket.menu(menuSpec);
            } else {
                sessionMenuItem.update(menuSpec);
            }
        }

        if (typeof pocket.launcher === "function") {
            const launcherSpec = {
                id: "session-runs",
                label: "Antigravity runs in this chat",
                detail: hint,
                icon: "pulse",
                keywords: ["antigravity", "agy", "runs", "terminal", "worker"],
                sheet: "runs",
            };

            if (sessionLauncherItem === null) {
                sessionLauncherItem = pocket.launcher(launcherSpec);
            } else {
                sessionLauncherItem.update(launcherSpec);
            }
        }
    };

    const clearPoll = () => {
        if (pollTimer !== null) {
            clearTimeout(pollTimer);
            pollTimer = null;
        }
    };

    const schedulePoll = () => {
        clearPoll();

        if (currentSession === null || !currentEligible) {
            return;
        }

        // Only poll while a run is actively working in this session; idle and finished-only chats stay reactive.
        if (!currentRuns.some(isActiveRun)) {
            return;
        }

        const boundSession = currentSession;

        pollTimer = setTimeout(() => {
            pollTimer = null;

            if (boundSession !== currentSession) {
                return;
            }

            if (!document.hidden) {
                void fetchRuns(boundSession);
            } else {
                schedulePoll();
            }
        }, 4_000);
    };

    const fetchRuns = async (sessionId, { showLoading = false } = {}) => {
        if (sessionId === null) {
            activeAbort?.abort();
            activeAbort = null;
            clearPoll();
            currentEligible = true;
            currentReason = null;
            currentRuns = [];
            currentError = null;
            loadingRuns = false;
            removeSessionChrome();
            emitRuns();

            return;
        }

        // Never let a stale session's action (e.g. Stop finishing after switching chats) abort the active chat's load.
        if (sessionId !== currentSession) {
            return;
        }

        const seq = ++fetchSeq;

        activeAbort?.abort();
        const controller = new AbortController();

        activeAbort = controller;

        if (showLoading) {
            loadingRuns = true;
            emitRuns();
        }

        try {
            const answer = await pocket.api(
                `runs/${encodeURIComponent(String(sessionId))}`,
                undefined,
                { signal: controller.signal },
            );

            if (controller.signal.aborted || seq !== fetchSeq || sessionId !== currentSession) {
                return;
            }

            currentEligible = answer?.eligible !== false;
            currentReason = typeof answer?.reason === "string" ? answer.reason : null;
            currentRuns = Array.isArray(answer?.runs) ? answer.runs : [];
            currentError = null;
            loadingRuns = false;
            syncSessionChrome();
            emitRuns();
        } catch (failure) {
            if (controller.signal.aborted || seq !== fetchSeq || sessionId !== currentSession) {
                return;
            }

            loadingRuns = false;

            // PiP boards and subagents are not ordinary sessions (`app.sessions()` excludes them): mark ineligible quietly.
            if (failure?.status === 404) {
                currentEligible = false;
                currentReason = "not-session";
                currentRuns = [];
                currentError = null;
                removeSessionChrome();
                emitRuns();

                return;
            }

            currentError = failure?.message ?? String(failure);
            emitRuns();
        } finally {
            if (seq === fetchSeq && sessionId === currentSession) {
                schedulePoll();
            }
        }
    };

    if (typeof pocket.onConversation === "function") {
        pocket.onDispose(
            pocket.onConversation((conversation) => {
                const nextId =
                    typeof conversation === "number"
                        ? conversation
                        : typeof conversation?.id === "number"
                          ? conversation.id
                          : null;

                if (nextId === currentSession) {
                    return;
                }

                // Clear previous chat's state synchronously so no badge or run leaks across sessions.
                fetchSeq++;
                activeAbort?.abort();
                activeAbort = null;
                clearPoll();
                currentSession = nextId;
                currentEligible = true;
                currentReason = null;
                currentRuns = [];
                currentError = null;
                loadingRuns = nextId !== null;
                removeSessionChrome();
                emitRuns();

                if (nextId !== null) {
                    void fetchRuns(nextId, { showLoading: true });
                }
            }),
        );
    }

    if (typeof pocket.on === "function") {
        pocket.onDispose(
            pocket.on("runs", (event) => {
                if (typeof event?.session === "number" && event.session === currentSession) {
                    void fetchRuns(currentSession);
                }
            }),
        );
    }

    const onVisibility = () => {
        if (!document.hidden && currentSession !== null && currentRuns.some(isActiveRun)) {
            void fetchRuns(currentSession);
        }
    };

    document.addEventListener("visibilitychange", onVisibility);

    pocket.onDispose(() => {
        document.removeEventListener("visibilitychange", onVisibility);
        fetchSeq++;
        activeAbort?.abort();
        activeAbort = null;
        clearPoll();
        removeSessionChrome();
        runListeners.clear();
    });

    /** Session-local runs list: shows ONLY the open chat's active and finished Antigravity runs. */
    function AntigravityRunsSheet() {
        const [runsState, setRunsState] = useState(snapshot);
        const [armedId, setArmedId] = useState(null);
        const [stoppingId, setStoppingId] = useState(null);
        const [actionError, setActionError] = useState(null);
        const armTimer = useRef(null);

        useEffect(() => {
            const listener = (next) => setRunsState(next);

            runListeners.add(listener);

            if (currentSession !== null) {
                void fetchRuns(currentSession, { showLoading: currentRuns.length === 0 });
            }

            return () => {
                runListeners.delete(listener);

                if (armTimer.current !== null) {
                    clearTimeout(armTimer.current);
                    armTimer.current = null;
                }
            };
        }, []);

        const boundSession = runsState.session;

        const armOrStop = async (runId) => {
            if (boundSession === null) {
                return;
            }

            if (armedId !== runId) {
                setArmedId(runId);
                setActionError(null);

                if (armTimer.current !== null) {
                    clearTimeout(armTimer.current);
                }

                armTimer.current = setTimeout(() => {
                    armTimer.current = null;
                    setArmedId(null);
                }, 4000);

                return;
            }

            if (armTimer.current !== null) {
                clearTimeout(armTimer.current);
                armTimer.current = null;
            }

            setArmedId(null);
            setStoppingId(runId);
            setActionError(null);

            try {
                await pocket.api(
                    `runs/${encodeURIComponent(String(boundSession))}/${encodeURIComponent(runId)}/stop`,
                    {},
                    { method: "POST" },
                );
                pocket.notify("info", `Stopped Antigravity run ${runId}.`);

                if (boundSession === currentSession) {
                    await fetchRuns(boundSession);
                }
            } catch (failure) {
                setActionError(failure?.message ?? String(failure));
            } finally {
                setStoppingId(null);
            }
        };

        const active = runsState.runs.filter(isActiveRun);
        const finished = runsState.runs.filter((run) => !isActiveRun(run));

        const renderRunCard = (run) => {
            const activeRun = isActiveRun(run);
            const badge = runStateBadge(run);
            const elapsed = formatAge((run.endedAt ?? Date.now()) - run.startedAt);
            const when =
                !activeRun && typeof pocket.formatAgo === "function"
                    ? pocket.formatAgo(run.endedAt ?? run.startedAt)
                    : "";
            const armed = armedId === run.id;
            const stopping = stoppingId === run.id;
            const usageSummary =
                !activeRun && run.usage
                    ? `${shortTokens(run.usage.input)} in · ${shortTokens(run.usage.output)} out${run.usage.cacheRead > 0 ? ` · ${shortTokens(run.usage.cacheRead)} cache` : ""}${run.turns ? ` · ${run.turns} ${run.turns === 1 ? "turn" : "turns"}` : ""}`
                    : "";

            return html`<article
                class="agy-run"
                key=${run.id}
                data-part="agy-run-row"
                data-run-id=${run.id}
                data-state=${activeRun ? "active" : "finished"}
            >
                <div class="agy-run-copy">
                    <div class="agy-run-title">${run.title || `Antigravity run ${run.id}`}</div>
                    <div class="agy-run-meta muted">
                        <span class=${badge.cls}>${badge.label}</span>
                        <span class="mono">${run.id}</span>
                        <span>${elapsed}</span>
                        ${when && html`<span>${when}</span>`}
                    </div>
                    ${
                        (run.model || run.agent) &&
                        html`<div class="muted">
                            ${[run.model, run.agent].filter(Boolean).join(" · ")}
                        </div>`
                    }
                    ${
                        (run.activeStep || run.lastTool || run.toolCount > 0) &&
                        html`<div class="muted">
                            ${
                                run.activeStep
                                    ? `Now: ${run.activeStep}`
                                    : `${run.toolCount} ${run.toolCount === 1 ? "tool" : "tools"}${run.lastTool ? ` · last: ${run.lastTool}` : ""}`
                            }
                        </div>`
                    }
                    ${
                        activeRun &&
                        !run.canSteer &&
                        run.steerReason &&
                        html`<div class="muted">${run.steerReason}</div>`
                    }
                    ${
                        usageSummary &&
                        html`<div class="muted" data-part="agy-run-usage">
                            ${`Run tokens: ${usageSummary}`}
                        </div>`
                    }
                    ${
                        run.error &&
                        html`<div class="agy-run-error" role="status">${run.error}</div>`
                    }
                </div>
                <div class="agy-run-actions">
                    <button
                        type="button"
                        class=${`button small ${activeRun ? "primary" : ""}`}
                        data-part="agy-open-run"
                        onClick=${() =>
                            openRunForSession(
                                boundSession,
                                run.id,
                                !activeRun && run.hasReport ? "report" : undefined,
                            )}
                    >
                        ${activeRun ? "Open terminal" : run.hasReport ? "Open report" : "Open terminal"}
                    </button>
                    ${
                        activeRun &&
                        html`<button
                            type="button"
                            class=${`button small agy-stop-btn ${armed ? "armed" : ""}`}
                            data-part="agy-stop-run"
                            aria-label=${armed ? `Confirm stop run ${run.id}` : `Stop run ${run.id}`}
                            disabled=${stopping}
                            onClick=${() => void armOrStop(run.id)}
                        >
                            ${stopping ? "Stopping…" : armed ? "Confirm stop" : "Stop"}
                        </button>`
                    }
                </div>
            </article>`;
        };

        return html`<div class="agy-sheet agy-runs-sheet" data-part="agy-runs-sheet">
            <div class="agy-section-head">
                <span class="muted">
                    ${
                        boundSession === null
                            ? "Open a local chat to inspect its runs."
                            : !runsState.eligible
                              ? runsState.reason === "background-off"
                                  ? "Background tasks is turned off in Extensions."
                                  : "Antigravity runs only in ordinary local sessions on this machine."
                              : "Runs in this chat"
                    }
                </span>
                ${
                    boundSession !== null &&
                    runsState.eligible &&
                    html`<button
                        type="button"
                        class="button ghost"
                        disabled=${runsState.loading}
                        onClick=${() => void fetchRuns(boundSession, { showLoading: true })}
                    >
                        ${runsState.loading ? "Refreshing…" : "Refresh"}
                    </button>`
                }
            </div>
            ${
                (runsState.error || actionError) &&
                html`<div class="error-box agy-load-error" role="alert">
                    ${runsState.error || actionError}
                    ${
                        runsState.error &&
                        boundSession !== null &&
                        html`<button
                            type="button"
                            class="button ghost"
                            onClick=${() => void fetchRuns(boundSession, { showLoading: true })}
                        >
                            Retry
                        </button>`
                    }
                </div>`
            }
            ${
                runsState.loading && runsState.runs.length === 0
                    ? html`<${pocket.Loader} label="Loading runs" />`
                    : runsState.runs.length === 0 && !runsState.error
                      ? html`<p class="muted">
                            ${
                                !runsState.eligible
                                    ? runsState.reason === "background-off"
                                        ? "Turn on Background tasks in Extensions to run and monitor Antigravity jobs."
                                        : "PiP, subagents, remote workspaces, and isolated sandboxes do not run local Antigravity jobs."
                                    : "No Antigravity runs in this chat yet. Ask Pi to hand a task to Antigravity."
                            }
                        </p>`
                      : html`
                            ${
                                active.length > 0 &&
                                html`<section class="agy-group" aria-label="Active runs">
                                    <h4 class="agy-group-title">Active (${active.length})</h4>
                                    <div class="agy-runs">${active.map(renderRunCard)}</div>
                                </section>`
                            }
                            ${
                                finished.length > 0 &&
                                html`<section class="agy-group" aria-label="Finished runs">
                                    <h4 class="agy-group-title">Finished (${finished.length})</h4>
                                    <div class="agy-runs">${finished.map(renderRunCard)}</div>
                                </section>`
                            }
                        `
            }
            <div class="agy-runs-foot">
                <span class="muted">Settings apply to all local chats.</span>
                <button
                    type="button"
                    class="button ghost"
                    data-part="agy-open-defaults"
                    onClick=${() => pocket.openSheet("models")}
                >
                    Edit defaults
                </button>
            </div>
        </div>`;
    }

    /** Single canonical owner-wide Antigravity defaults editor (covers all 10 validated settings). */
    function AntigravityDefaultsSheet() {
        const [settings, setSettings] = useState(null);
        const [catalog, setCatalog] = useState(null);
        const [agentCatalog, setAgentCatalog] = useState(null);
        const [loadingCatalog, setLoadingCatalog] = useState(false);

        const [familyChoice, setFamilyChoice] = useState("");
        const [variantId, setVariantId] = useState("");
        const [customModel, setCustomModel] = useState("");
        const [effort, setEffort] = useState("default");
        const [agentChoice, setAgentChoice] = useState("");
        const [customAgent, setCustomAgent] = useState("");
        const [worker, setWorker] = useState(false);
        const [mode, setMode] = useState("plan");
        const [sandbox, setSandbox] = useState(true);
        const [approve, setApprove] = useState(true);
        const [timeLimit, setTimeLimit] = useState("30");
        const [autoCompact, setAutoCompact] = useState("");
        const [binary, setBinary] = useState("");

        const [saving, setSaving] = useState(false);
        const [saved, setSaved] = useState(false);
        const [error, setError] = useState(null);
        const [attempt, setAttempt] = useState(0);
        const [invalid, setInvalid] = useState(null);
        const fields = useRef(null);
        const dirtyRef = useRef(false);
        const modelDirtyRef = useRef(false);
        const agentDirtyRef = useRef(false);

        const applyModelSelection = (currentModel, models) => {
            const matched = models.find((item) => item.id === currentModel);

            if (currentModel === "") {
                setFamilyChoice("");
                setVariantId("");
                setCustomModel("");
            } else if (matched !== undefined) {
                setFamilyChoice(matched.family || matched.label || matched.id);
                setVariantId(matched.id);
                setCustomModel("");
            } else {
                setFamilyChoice(CUSTOM);
                setVariantId("");
                setCustomModel(currentModel);
            }
        };

        const applyAgentSelection = (currentAgent, agents) => {
            if (currentAgent === "") {
                setAgentChoice("");
                setCustomAgent("");
            } else if (agents.some((item) => item.id === currentAgent)) {
                setAgentChoice(currentAgent);
                setCustomAgent("");
            } else {
                setAgentChoice(CUSTOM);
                setCustomAgent(currentAgent);
            }
        };

        const syncForm = (shown, models, agents) => {
            const values = shown?.values ?? {};
            const currentModel = String(values.model ?? "").trim();
            const currentEffort = String(values.effort ?? "default");
            const currentAgent = String(values.agent ?? "").trim();

            applyModelSelection(currentModel, models);
            setEffort(currentEffort);
            applyAgentSelection(currentAgent, agents);
            setWorker(values.worker === true);
            setMode(String(values.mode ?? "plan"));
            setSandbox(values.sandbox !== false);
            setApprove(values.approve !== false);
            setTimeLimit(
                String(typeof values.timeLimitMinutes === "number" ? values.timeLimitMinutes : 30),
            );
            setAutoCompact(String(values.autoCompact ?? ""));
            setBinary(String(values.binary ?? ""));
        };

        const loadCatalogs = async (refresh, signal) => {
            setLoadingCatalog(true);

            try {
                const suffix = refresh ? "?refresh=1" : "";
                const [nextModels, nextAgents] = await Promise.all([
                    pocket.api(`models${suffix}`, undefined, { signal }).catch((failure) => ({
                        models: [],
                        binary: "",
                        error: failure?.message ?? String(failure),
                    })),
                    pocket.api(`agents${suffix}`, undefined, { signal }).catch((failure) => ({
                        agents: [],
                        binary: "",
                        error: failure?.message ?? String(failure),
                    })),
                ]);

                if (!signal?.aborted) {
                    setCatalog(nextModels);
                    setAgentCatalog(nextAgents);
                }

                return { models: nextModels, agents: nextAgents };
            } finally {
                if (!signal?.aborted) {
                    setLoadingCatalog(false);
                }
            }
        };

        // Render settings immediately without waiting for slow `agy models` / `agy agents` CLI discovery.
        useEffect(() => {
            const stop = new AbortController();

            pocket.settings().then(
                (shown) => {
                    if (stop.signal.aborted) {
                        return;
                    }

                    setSettings(shown);
                    syncForm(shown, [], []);
                },
                (failure) => {
                    if (!stop.signal.aborted) {
                        setError(failure?.message ?? String(failure));
                    }
                },
            );

            void loadCatalogs(false, stop.signal);

            return () => stop.abort();
        }, [attempt]);

        // A keyboard or rotation can make the sheet shorter without moving the focused field.
        useEffect(() => {
            const node = fields.current;

            if (!node) {
                return;
            }

            const observer = new ResizeObserver(() => {
                if (node.contains(document.activeElement)) {
                    document.activeElement.scrollIntoView({ block: "nearest" });
                }
            });

            observer.observe(node);

            return () => observer.disconnect();
        }, [settings !== null]);

        useEffect(() => {
            if (invalid) {
                const field = fields.current.querySelector("[aria-invalid=true]");
                const advanced = field?.closest("details");

                if (advanced) {
                    advanced.open = true;
                }

                field?.focus({ preventScroll: true });
                field?.scrollIntoView({ block: "center" });
            }
        }, [invalid]);

        // Once the CLI catalog arrives, map untouched saved model/agent slugs onto their discovered picker rows.
        useEffect(() => {
            if (settings === null) {
                return;
            }

            const values = settings.values ?? {};

            if (catalog?.models?.length > 0 && !modelDirtyRef.current) {
                applyModelSelection(String(values.model ?? "").trim(), catalog.models);
            }

            if (agentCatalog?.agents?.length > 0 && !agentDirtyRef.current) {
                applyAgentSelection(String(values.agent ?? "").trim(), agentCatalog.agents);
            }
        }, [catalog, agentCatalog, settings]);

        useEffect(() => {
            let alive = true;

            const stop = pocket.onSettings(() => {
                pocket.settings().then(
                    (shown) => {
                        if (!alive) {
                            return;
                        }

                        setSettings(shown);

                        if (!dirtyRef.current) {
                            syncForm(shown, catalog?.models ?? [], agentCatalog?.agents ?? []);
                        }
                    },
                    () => {},
                );
            });

            return () => {
                alive = false;
                stop();
            };
        }, [catalog, agentCatalog]);

        if (settings === null) {
            return html`<div class="agy-sheet">
                ${
                    error
                        ? html`<div class="error-box agy-load-error" role="alert">
                              ${error}
                              <button
                                  class="button"
                                  onClick=${() => {
                                      setError(null);
                                      setAttempt(attempt + 1);
                                  }}
                              >
                                  Retry
                              </button>
                          </div>`
                        : html`<${pocket.Loader} label="Antigravity defaults" />`
                }
            </div>`;
        }

        const models = catalog?.models ?? [];
        const agents = agentCatalog?.agents ?? [];
        const groups = groupModels(models);
        const activeGroup = groups.find((group) => group.family === familyChoice);
        const effectiveModel =
            familyChoice === ""
                ? ""
                : familyChoice === CUSTOM
                  ? customModel.trim()
                  : variantId || activeGroup?.items[0]?.id || "";
        const effectiveAgent =
            agentChoice === "" ? "" : agentChoice === CUSTOM ? customAgent.trim() : agentChoice;
        const baked = hasBakedEffort(effectiveModel, models);
        const parsedLimit = timeLimit.trim() === "" ? 30 : Number(timeLimit);

        const values = settings.values ?? {};
        const savedModel = String(values.model ?? "").trim();
        const savedEffort = String(values.effort ?? "default");
        const savedAgent = String(values.agent ?? "").trim();
        const savedWorker = values.worker === true;
        const savedMode = String(values.mode ?? "plan");
        const savedSandbox = values.sandbox !== false;
        const savedApprove = values.approve !== false;
        const savedLimit =
            typeof values.timeLimitMinutes === "number" ? values.timeLimitMinutes : 30;
        const savedAutoCompact = String(values.autoCompact ?? "").trim();
        const savedBinary = String(values.binary ?? "").trim();

        const dirty =
            effectiveModel !== savedModel ||
            (!baked && effort !== savedEffort) ||
            effectiveAgent !== savedAgent ||
            worker !== savedWorker ||
            mode !== savedMode ||
            sandbox !== savedSandbox ||
            approve !== savedApprove ||
            parsedLimit !== savedLimit ||
            autoCompact.trim() !== savedAutoCompact ||
            binary.trim() !== savedBinary;

        dirtyRef.current = dirty;
        modelDirtyRef.current = effectiveModel !== savedModel;
        agentDirtyRef.current = effectiveAgent !== savedAgent;

        const onRefresh = async () => {
            setSaved(false);
            const loaded = await loadCatalogs(true);
            const nextModels = loaded.models?.models ?? [];

            if (effectiveModel !== "") {
                applyModelSelection(effectiveModel, nextModels);
            }

            if (effectiveAgent !== "") {
                applyAgentSelection(effectiveAgent, loaded.agents?.agents ?? []);
            }
        };

        const onFamilyChange = (nextFamily) => {
            setFamilyChoice(nextFamily);
            setSaved(false);

            if (nextFamily === "" || nextFamily === CUSTOM) {
                setVariantId("");

                if (nextFamily === CUSTOM && customModel === "" && savedModel !== "") {
                    setCustomModel(savedModel);
                }

                return;
            }

            const group = groups.find((entry) => entry.family === nextFamily);

            if (group !== undefined && group.items.length > 0) {
                const preferred =
                    group.items.find((item) => item.variant.toLowerCase() === "high") ??
                    group.items.find((item) => item.variant.toLowerCase() === "medium") ??
                    group.items[0];

                setVariantId(preferred.id);
            }
        };

        const onSave = async () => {
            if (!Number.isFinite(parsedLimit) || parsedLimit < 0 || parsedLimit > 1440) {
                setInvalid({ field: "limit", message: "Enter 0 to 1440 minutes." });

                return;
            }

            const compactError = validateAutoCompact(autoCompact);

            if (compactError !== null) {
                setInvalid({ field: "compact", message: compactError });

                return;
            }

            const binaryError = validateBinaryPath(binary);

            if (binaryError !== null) {
                setInvalid({ field: "binary", message: binaryError });

                return;
            }

            const binaryChanged = binary.trim() !== savedBinary;

            setSaving(true);
            setError(null);
            setSaved(false);

            try {
                const patch = {
                    model: effectiveModel,
                    ...(baked ? {} : { effort }),
                    agent: effectiveAgent,
                    worker,
                    mode,
                    sandbox,
                    approve,
                    timeLimitMinutes: Math.round(parsedLimit),
                    autoCompact: autoCompact.trim(),
                    binary: binary.trim(),
                };
                const updated = await saveExtensionSettings(patch);

                setSettings(updated);
                syncForm(updated, models, agents);
                setSaved(true);

                if (binaryChanged) {
                    void loadCatalogs(true);
                }
            } catch (failure) {
                setError(failure?.message ?? String(failure));
            } finally {
                setSaving(false);
            }
        };

        const hasAdvanced = savedBinary !== "" || savedAutoCompact !== "";
        const agent = agents.find((item) => item.id === agentChoice);
        const modeDetail = MODE_CHOICES.find((item) => item.value === mode)?.detail;
        const fieldError = (name) =>
            invalid?.field === name &&
            html`<p id="agy-field-error" role="alert">${invalid.message}</p>`;

        return html`<div class="agy-defaults" data-part="agy-defaults-sheet">
            <div class="agy-fields" ref=${fields}>
                <p class="muted">
                    ${"New runs in all local chats use these settings and your "}
                    <span class="mono">agy</span
                    >${" CLI sign-in. Antigravity is an agent, not a model in Providers."}
                </p>
                ${
                    catalog?.backgroundEnabled === false &&
                    html`<div class="error-box" role="status">
                        Turn on Background tasks in Extensions to start new Antigravity runs.
                    </div>`
                }
                <section class="agy-section">
                    <div class="agy-section-head">
                        <h3>Model and agent</h3>
                        <button
                            type="button"
                            class="button ghost"
                            aria-label="Refresh models and agents"
                            disabled=${loadingCatalog || saving}
                            onClick=${onRefresh}
                        >
                            ${loadingCatalog ? "Refreshing…" : "Refresh"}
                        </button>
                    </div>
                    <div class="agy-field dialog-setting">
                        <label for="agy-family-select">Model</label>
                        <select
                            id="agy-family-select"
                            disabled=${saving}
                            value=${familyChoice}
                            onChange=${(event) => onFamilyChange(event.currentTarget.value)}
                        >
                            <option value="">Antigravity's default</option>
                            ${groups.map(
                                (group) =>
                                    html`<option value=${group.family}>${group.family}</option>`,
                            )}
                            <option value=${CUSTOM}>Custom model slug…</option>
                        </select>
                        ${
                            activeGroup?.family.length > 32 &&
                            html`<p class="muted">${activeGroup.family}</p>`
                        }
                    </div>
                    ${
                        activeGroup?.items.length > 1 &&
                        html`<div class="agy-field dialog-setting">
                            <label for="agy-variant-select">
                                ${activeGroup.orchestrator ? "Planner variant" : "Thinking level"}
                            </label>
                            <select
                                id="agy-variant-select"
                                disabled=${saving}
                                value=${variantId}
                                onChange=${(event) => {
                                    setVariantId(event.currentTarget.value);
                                    setSaved(false);
                                }}
                            >
                                ${activeGroup.items.map(
                                    (item) =>
                                        html`<option value=${item.id}>
                                            ${item.variant || item.label}
                                        </option>`,
                                )}
                            </select>
                        </div>`
                    }
                    ${
                        familyChoice === CUSTOM &&
                        html`<div class="agy-field dialog-setting">
                            <label for="agy-model-custom">Custom model slug</label>
                            <input
                                id="agy-model-custom"
                                type="text"
                                autocomplete="off"
                                disabled=${saving}
                                placeholder="e.g. gemini-4-neon-high"
                                value=${customModel}
                                onInput=${(event) => {
                                    setCustomModel(event.currentTarget.value);
                                    setSaved(false);
                                }}
                            />
                        </div>`
                    }
                    ${
                        !baked &&
                        html`<div class="agy-field dialog-setting">
                            <label for="agy-effort-select">Reasoning effort</label>
                            <select
                                id="agy-effort-select"
                                disabled=${saving}
                                value=${effort}
                                onChange=${(event) => {
                                    setEffort(event.currentTarget.value);
                                    setSaved(false);
                                }}
                            >
                                ${EFFORTS.map(
                                    (item) =>
                                        html`<option value=${item.value}>${item.label}</option>`,
                                )}
                            </select>
                        </div>`
                    }
                    ${
                        catalog?.error &&
                        html`<div class="error-box" role="status">
                            Could not load models from agy: ${catalog.error}
                        </div>`
                    }
                    <div class="agy-field dialog-setting">
                        <label for="agy-agent-select">Custom agent</label>
                        <select
                            id="agy-agent-select"
                            disabled=${saving}
                            value=${agentChoice}
                            onChange=${(event) => {
                                const next = event.currentTarget.value;

                                setAgentChoice(next);
                                setSaved(false);

                                if (next === CUSTOM && customAgent === "" && savedAgent !== "") {
                                    setCustomAgent(savedAgent);
                                }
                            }}
                        >
                            <option value="">Use default agent</option>
                            ${agents.map(
                                (item) =>
                                    html`<option value=${item.id} title=${item.description}>
                                        ${item.id}
                                    </option>`,
                            )}
                            <option value=${CUSTOM}>Custom agent name…</option>
                        </select>
                        ${agent?.id.length > 32 && html`<p class="mono muted">${agent.id}</p>`}
                        ${agent?.description && html`<p class="muted">${agent.description}</p>`}
                    </div>
                    ${
                        agentChoice === CUSTOM &&
                        html`<div class="agy-field dialog-setting">
                            <label for="agy-agent-custom">Agent name</label>
                            <input
                                id="agy-agent-custom"
                                type="text"
                                autocomplete="off"
                                disabled=${saving}
                                placeholder="Agent name"
                                value=${customAgent}
                                onInput=${(event) => {
                                    setCustomAgent(event.currentTarget.value);
                                    setSaved(false);
                                }}
                            />
                        </div>`
                    }
                    ${
                        agentCatalog?.error &&
                        html`<div class="error-box" role="status">
                            Could not load agents from agy: ${agentCatalog.error}
                        </div>`
                    }
                    <label class="agy-toggle dialog-setting">
                        <span>
                            Pi's worker agent
                            <span class="muted">
                                ${"Use pi-worker for live steering and structured reports when no custom agent is set."}
                            </span>
                        </span>
                        <${pocket.Switch}
                            on=${worker}
                            disabled=${saving}
                            label="Pi's worker agent"
                            onChange=${() => {
                                setWorker(!worker);
                                setSaved(false);
                            }}
                        />
                    </label>
                </section>
                <section class="agy-section">
                    <h3>Guardrails</h3>
                    <div class="agy-field dialog-setting">
                        <label for="agy-mode-select">Permission mode</label>
                        <select
                            id="agy-mode-select"
                            aria-describedby="agy-mode-detail"
                            disabled=${saving}
                            value=${mode}
                            onChange=${(event) => {
                                setMode(event.currentTarget.value);
                                setSaved(false);
                            }}
                        >
                            ${MODE_CHOICES.map(
                                (item) => html`<option value=${item.value}>${item.label}</option>`,
                            )}
                        </select>
                        <p id="agy-mode-detail" class="muted">${modeDetail}</p>
                    </div>
                    <label class="agy-toggle dialog-setting">
                        <span>
                            Antigravity's sandbox
                            <span class="muted">Restricts terminal access during a run.</span>
                        </span>
                        <${pocket.Switch}
                            on=${sandbox}
                            disabled=${saving}
                            label="Antigravity's sandbox"
                            onChange=${() => {
                                setSandbox(!sandbox);
                                setSaved(false);
                            }}
                        />
                    </label>
                    <label class="agy-toggle dialog-setting">
                        <span>Ask before each run</span>
                        <${pocket.Switch}
                            on=${approve}
                            disabled=${saving}
                            label="Ask before each run"
                            onChange=${() => {
                                setApprove(!approve);
                                setSaved(false);
                            }}
                        />
                    </label>
                    <div class="agy-field agy-time dialog-setting">
                        <label for="agy-limit-input">
                            Time limit (minutes)
                            <span class="muted">Use 0 for no limit.</span>
                        </label>
                        <input
                            id="agy-limit-input"
                            class="agy-number"
                            aria-invalid=${invalid?.field === "limit" || undefined}
                            aria-describedby=${invalid?.field === "limit" ? "agy-field-error" : undefined}
                            type="text"
                            inputmode="numeric"
                            autocomplete="off"
                            disabled=${saving}
                            value=${timeLimit}
                            onInput=${(event) => {
                                setTimeLimit(event.currentTarget.value);

                                if (invalid?.field === "limit") {
                                    setInvalid(null);
                                }

                                setSaved(false);
                            }}
                        />
                        ${fieldError("limit")}
                    </div>
                </section>
                <details class="agy-advanced" open=${hasAdvanced || undefined}>
                    <summary>CLI & context options</summary>
                    <div class="agy-section">
                        <div class="agy-field dialog-setting">
                            <label for="agy-compact-input">Auto-compact threshold</label>
                            <input
                                id="agy-compact-input"
                                aria-invalid=${invalid?.field === "compact" || undefined}
                                aria-describedby=${invalid?.field === "compact" ? "agy-field-error" : undefined}
                                type="text"
                                autocomplete="off"
                                disabled=${saving}
                                placeholder="e.g. 250K or 40%"
                                value=${autoCompact}
                                onInput=${(event) => {
                                    setAutoCompact(event.currentTarget.value);

                                    if (invalid?.field === "compact") {
                                        setInvalid(null);
                                    }

                                    setSaved(false);
                                }}
                            />
                            ${fieldError("compact")}
                            <p class="muted">
                                ${"Use at least 100K tokens or 20–100%. Leave blank for the agy default."}
                            </p>
                        </div>
                        <div class="agy-field dialog-setting">
                            <label for="agy-binary-input">Path to agy</label>
                            <input
                                id="agy-binary-input"
                                aria-invalid=${invalid?.field === "binary" || undefined}
                                aria-describedby=${invalid?.field === "binary" ? "agy-field-error" : undefined}
                                type="text"
                                autocomplete="off"
                                disabled=${saving}
                                placeholder="Uses PATH"
                                value=${binary}
                                onInput=${(event) => {
                                    setBinary(event.currentTarget.value);

                                    if (invalid?.field === "binary") {
                                        setInvalid(null);
                                    }

                                    setSaved(false);
                                }}
                            />
                            ${fieldError("binary")}
                            <p class="muted">Use an absolute path or leave blank to use PATH.</p>
                        </div>
                    </div>
                </details>
            </div>
            <div class="agy-actions">
                ${
                    error
                        ? html`<span role="alert">${error}</span>`
                        : html`<span class="muted" role="status">
                              ${dirty ? "Unsaved changes" : saved ? "Saved." : ""}
                          </span>`
                }
                <button
                    type="button"
                    class="button primary"
                    disabled=${saving || !dirty}
                    onClick=${onSave}
                >
                    ${saving ? "Saving…" : "Save defaults"}
                </button>
            </div>
        </div>`;
    }

    const RunView = createRunView(pocket);

    // The last control pressed or focused outside the viewer, by its part and its run (a sheet is drawn anew).
    let lastControl = null;

    const noteControl = (event) => {
        const control = event.target?.closest?.("button[data-part], a[data-part]");

        if (control && !control.closest(".agt")) {
            lastControl = {
                part: control.dataset.part,
                run: control.closest("[data-run-id]")?.dataset.runId ?? null,
            };
        }
    };

    addEventListener("pointerdown", noteControl, true);
    addEventListener("focusin", noteControl, true);

    // The run viewer: opened from the status pill, session runs sheet, tool card, end card, or Background sheet.
    function RunSheet({ session, id, focus }) {
        // Bind to the explicit source session (or the open session when invoked) — never drift on switch.
        const [conversation] = useState(() => Number(session ?? currentSession));
        const [runsState, setRunsState] = useState(snapshot);
        // The control that opened the viewer: the sheet under this one is drawn anew on Back.
        const [opener] = useState(() => lastControl);

        useEffect(() => {
            const listener = (next) => setRunsState(next);

            runListeners.add(listener);

            return () => {
                runListeners.delete(listener);
            };
        }, []);

        // Back to the sheet that opened the viewer: its control gets focus again, not the sheet as a whole. When the
        // last sheet closes, the app gives focus back itself.
        useEffect(
            () => () => {
                if (opener === null) {
                    return;
                }

                setTimeout(() => {
                    const sheet = document.querySelector(".sheet-host:not(.leaving) .sheet");
                    const active = document.activeElement;

                    if (!sheet || (active && active !== document.body && active !== sheet)) {
                        return;
                    }

                    const scope = opener.run
                        ? sheet.querySelector(`[data-run-id="${CSS.escape(opener.run)}"]`)
                        : sheet;

                    scope?.querySelector(`[data-part="${CSS.escape(opener.part)}"]`)?.focus();
                }, 260);
            },
            [],
        );

        if (!Number.isInteger(conversation) || conversation <= 0 || typeof id !== "string") {
            return html`<p class="muted small">There is no run to show.</p>`;
        }

        const sessionRunCount = runsState.session === conversation ? runsState.runs.length : 0;

        return html`<${RunView}
            key=${`${conversation}:${id}`}
            session=${conversation}
            id=${id}
            focus=${focus}
            sessionRunCount=${sessionRunCount}
            onShowAll=${() => pocket.openSheet("runs")}
        />`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "runs", title: "Antigravity runs", component: AntigravityRunsSheet });
    pocket.sheet({
        id: "models",
        title: "Antigravity defaults",
        component: AntigravityDefaultsSheet,
        size: "form",
        settings: true,
    });
    pocket.sheet({ id: "run", title: "Antigravity run", component: RunSheet, wide: true });
    pocket.menu({
        id: "antigravity",
        label: "Antigravity defaults",
        hint: "Owner-wide model & guardrails",
        group: "app",
        sheet: "models",
    });

    if (typeof pocket.launcher === "function") {
        pocket.launcher({
            id: "antigravity",
            label: "Antigravity defaults",
            detail: "Owner-wide model, agent & guardrails",
            icon: "pulse",
            keywords: ["antigravity", "agy", "model", "effort", "thinking", "defaults", "settings"],
            sheet: "models",
        });
    }
}
