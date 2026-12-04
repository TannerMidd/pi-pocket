// Antigravity's browser module (owner only): grouped model/thinking picker (via `agy models`), custom agents (`agy
// agents`), guardrails, live session runs with a status-line pill, and clean transcript tool-call cards.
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
    { value: "plan", label: "Plan: read and plan, change nothing" },
    { value: "accept-edits", label: "Accept edits: change files without asking" },
    { value: "auto", label: "Auto: Antigravity decides what to allow" },
    { value: "skip-permissions", label: "Skip all permission prompts (dangerous)" },
];
const BAKED_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i;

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

    return rem === 0 ? `${minutes}m` : `${minutes}m ${rem}s`;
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
    const { html, useEffect, useState } = pocket;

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

    // Track active Antigravity runs in the open session for the status-line pill and live sheet view.
    let currentSession = null;
    let currentRuns = [];
    let statusItem = null;
    let pollTimer = null;
    const runListeners = new Set();

    const emitRuns = () => {
        for (const listener of runListeners) {
            listener(currentSession, currentRuns);
        }
    };

    const updateStatusPill = () => {
        if (typeof pocket.status !== "function") {
            return;
        }

        const active = currentRuns.filter(
            (run) => run.status === "running" || run.status === "starting",
        );

        if (currentSession === null || active.length === 0) {
            statusItem?.remove();
            statusItem = null;

            return;
        }

        const spec = {
            id: "runs",
            text:
                active.length === 1
                    ? "Antigravity · 1 running"
                    : `Antigravity · ${active.length} running`,
            short: `AGY · ${active.length}`,
            title: "Active Antigravity runs in this session — open to inspect or stop",
            sheet: "models",
        };

        if (statusItem === null) {
            statusItem = pocket.status(spec);
        } else {
            statusItem.update(spec);
        }
    };

    const schedulePoll = () => {
        if (pollTimer !== null) {
            clearTimeout(pollTimer);
            pollTimer = null;
        }

        if (currentSession === null) {
            return;
        }

        const hasActive = currentRuns.some(
            (run) => run.status === "running" || run.status === "starting",
        );
        const delay = hasActive ? 4_000 : runListeners.size > 0 ? 10_000 : 25_000;

        pollTimer = setTimeout(() => {
            if (!document.hidden) {
                void fetchRuns(currentSession);
            } else {
                schedulePoll();
            }
        }, delay);
    };

    const fetchRuns = async (sessionId) => {
        if (sessionId === null) {
            currentRuns = [];
            updateStatusPill();
            emitRuns();

            return;
        }

        try {
            const answer = await pocket.api(`runs/${encodeURIComponent(String(sessionId))}`);

            if (sessionId !== currentSession) {
                return;
            }

            currentRuns = Array.isArray(answer?.runs) ? answer.runs : [];
            updateStatusPill();
            emitRuns();
        } catch {
            // Session closed or server restarting; retry on next poll.
        } finally {
            if (sessionId === currentSession) {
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

                currentSession = nextId;
                currentRuns = [];
                updateStatusPill();
                emitRuns();
                void fetchRuns(nextId);
            }),
        );
    }

    pocket.onDispose(() => {
        if (pollTimer !== null) {
            clearTimeout(pollTimer);
            pollTimer = null;
        }

        statusItem?.remove();
        statusItem = null;
    });

    function AntigravitySheet() {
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
        const [mode, setMode] = useState("plan");
        const [sandbox, setSandbox] = useState(true);
        const [approve, setApprove] = useState(true);
        const [timeLimit, setTimeLimit] = useState("30");

        const [saving, setSaving] = useState(false);
        const [saved, setSaved] = useState(false);
        const [error, setError] = useState(null);
        const [runsState, setRunsState] = useState({
            session: currentSession,
            runs: currentRuns,
        });
        const [stoppingId, setStoppingId] = useState(null);

        const syncForm = (shown, models, agents) => {
            const values = shown?.values ?? {};
            const currentModel = String(values.model ?? "").trim();
            const currentEffort = String(values.effort ?? "default");
            const currentAgent = String(values.agent ?? "").trim();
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

            setEffort(currentEffort);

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

            setMode(String(values.mode ?? "plan"));
            setSandbox(values.sandbox !== false);
            setApprove(values.approve !== false);
            setTimeLimit(
                String(typeof values.timeLimitMinutes === "number" ? values.timeLimitMinutes : 30),
            );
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

        useEffect(() => {
            const stop = new AbortController();

            Promise.all([pocket.settings(), loadCatalogs(false, stop.signal)]).then(
                ([shown, loaded]) => {
                    if (stop.signal.aborted) {
                        return;
                    }

                    setSettings(shown);
                    syncForm(shown, loaded.models?.models ?? [], loaded.agents?.agents ?? []);
                },
                (failure) => {
                    if (!stop.signal.aborted) {
                        setError(failure?.message ?? String(failure));
                    }
                },
            );

            return () => stop.abort();
        }, []);

        useEffect(() => {
            return pocket.onSettings(() => {
                pocket.settings().then(
                    (shown) => {
                        setSettings(shown);
                        syncForm(shown, catalog?.models ?? [], agentCatalog?.agents ?? []);
                    },
                    () => {},
                );
            });
        }, [catalog, agentCatalog]);

        useEffect(() => {
            const listener = (session, runs) => setRunsState({ session, runs });

            runListeners.add(listener);

            if (currentSession !== null) {
                void fetchRuns(currentSession);
            }

            return () => {
                runListeners.delete(listener);
            };
        }, []);

        if (settings === null) {
            return html`<${pocket.Loader} label="Antigravity" />`;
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
        const orchestrator = isOrchestrator(effectiveModel, models);
        const parsedLimit = timeLimit.trim() === "" ? 30 : Number(timeLimit);

        const values = settings.values ?? {};
        const savedModel = String(values.model ?? "").trim();
        const savedEffort = String(values.effort ?? "default");
        const savedAgent = String(values.agent ?? "").trim();
        const savedMode = String(values.mode ?? "plan");
        const savedSandbox = values.sandbox !== false;
        const savedApprove = values.approve !== false;
        const savedLimit =
            typeof values.timeLimitMinutes === "number" ? values.timeLimitMinutes : 30;

        const dirty =
            effectiveModel !== savedModel ||
            (!baked && effort !== savedEffort) ||
            effectiveAgent !== savedAgent ||
            mode !== savedMode ||
            sandbox !== savedSandbox ||
            approve !== savedApprove ||
            parsedLimit !== savedLimit;

        const onRefresh = async () => {
            setSaved(false);
            const loaded = await loadCatalogs(true);
            const nextModels = loaded.models?.models ?? [];

            if (effectiveModel !== "") {
                const matched = nextModels.find((item) => item.id === effectiveModel);

                if (matched !== undefined) {
                    setFamilyChoice(matched.family || matched.label || matched.id);
                    setVariantId(matched.id);
                    setCustomModel("");
                }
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
                setError("Time limit must be a number between 0 and 1440 minutes.");

                return;
            }

            setSaving(true);
            setError(null);
            setSaved(false);

            try {
                const patch = {
                    model: effectiveModel,
                    ...(baked ? {} : { effort }),
                    agent: effectiveAgent,
                    mode,
                    sandbox,
                    approve,
                    timeLimitMinutes: Math.round(parsedLimit),
                };
                const updated = await saveExtensionSettings(patch);

                setSettings(updated);
                syncForm(updated, models, agents);
                setSaved(true);
            } catch (failure) {
                setError(failure?.message ?? String(failure));
            } finally {
                setSaving(false);
            }
        };

        const onStopRun = async (runId) => {
            if (runsState.session === null) {
                return;
            }

            setStoppingId(runId);

            try {
                await pocket.api(
                    `runs/${encodeURIComponent(String(runsState.session))}/${encodeURIComponent(runId)}/stop`,
                    {},
                    { method: "POST" },
                );
                await fetchRuns(runsState.session);
            } catch (failure) {
                setError(failure?.message ?? String(failure));
            } finally {
                setStoppingId(null);
            }
        };

        const showAgentRow = agents.length > 0 || savedAgent !== "" || agentChoice !== "";
        const cliSummary = [
            effectiveModel !== "" ? `--model ${effectiveModel}` : null,
            !baked && effort !== "default" ? `--effort ${effort}` : null,
            effectiveAgent !== "" ? `--agent ${effectiveAgent}` : null,
        ]
            .filter(Boolean)
            .join(" ");

        return html`<div class="agy-sheet">
            <p class="small">
                Configure how Pi delegates tasks to your local <span class="mono">agy</span> CLI
                using your own Antigravity sign-in.
            </p>
            <div class="setting wrap">
                <div class="grow">
                    <label class="small" for="agy-family-select">Model</label>
                    <div class="muted small">
                        Discovered directly from <span class="mono">agy models</span>.
                    </div>
                </div>
                <div class="agy-row">
                    <select
                        id="agy-family-select"
                        disabled=${saving}
                        value=${familyChoice}
                        onChange=${(event) => onFamilyChange(event.currentTarget.value)}
                    >
                        <option value="">Antigravity's default</option>
                        ${groups.map(
                            (group) => html`<option value=${group.family}>${group.family}</option>`,
                        )}
                        <option value=${CUSTOM}>Custom model slug…</option>
                    </select>
                    <button
                        class="button small"
                        disabled=${loadingCatalog || saving}
                        onClick=${onRefresh}
                    >
                        ${loadingCatalog ? "Refreshing…" : "Refresh"}
                    </button>
                </div>
            </div>
            ${
                activeGroup &&
                activeGroup.items.length > 1 &&
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-variant-select">
                            ${activeGroup.orchestrator ? "Planner variant" : "Thinking level"}
                        </label>
                        <div class="muted small">
                            ${
                                activeGroup.orchestrator
                                    ? "Selects the Orchestrator planner preset directly."
                                    : "Selects the exact thinking-level model slug without conflicting --effort flags."
                            }
                        </div>
                    </div>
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
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-model-custom">Custom model slug</label>
                        <div class="muted small">
                            Passed verbatim to <span class="mono">--model</span>.
                        </div>
                    </div>
                    <div class="agy-row">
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
                    </div>
                </div>`
            }
            ${
                !baked &&
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-effort-select">Reasoning effort</label>
                        <div class="muted small">
                            Passed to <span class="mono">--effort</span> when not using a
                            level-suffixed slug.
                        </div>
                    </div>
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
                            (item) => html`<option value=${item.value}>${item.label}</option>`,
                        )}
                    </select>
                </div>`
            }
            ${
                cliSummary !== "" &&
                html`<div class="muted small">
                    CLI flags: <span class="mono">${cliSummary}</span>${
                        orchestrator ? " (Orchestrator manages effort internally)" : ""
                    }
                </div>`
            }
            ${
                catalog?.error &&
                html`<div class="error-box small">
                    Could not load models from agy: ${catalog.error}
                </div>`
            }
            ${
                showAgentRow &&
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-agent-select">Custom agent</label>
                        <div class="muted small">
                            Optional <span class="mono">--agent</span> from
                            <span class="mono">agy agents</span>.
                        </div>
                    </div>
                    <div class="agy-row">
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
                            <option value="">Antigravity's default agent</option>
                            ${agents.map(
                                (item) =>
                                    html`<option value=${item.id}>
                                        ${item.description ? `${item.id} — ${item.description}` : item.id}
                                    </option>`,
                            )}
                            <option value=${CUSTOM}>Custom agent name…</option>
                        </select>
                        ${
                            agentChoice === CUSTOM &&
                            html`<input
                                type="text"
                                autocomplete="off"
                                disabled=${saving}
                                placeholder="Agent name"
                                value=${customAgent}
                                onInput=${(event) => {
                                    setCustomAgent(event.currentTarget.value);
                                    setSaved(false);
                                }}
                            />`
                        }
                    </div>
                </div>`
            }
            <div class="agy-section">
                <div class="small">Guardrails</div>
                <div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-mode-select">Permission mode</label>
                        <div class="muted small">
                            Controls what <span class="mono">agy</span> may do without interactive
                            prompts.
                        </div>
                    </div>
                    <select
                        id="agy-mode-select"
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
                </div>
                <div class="setting">
                    <div class="grow">
                        <div class="small">Antigravity's sandbox</div>
                        <div class="muted small">
                            Pass <span class="mono">--sandbox</span> for terminal containment.
                        </div>
                    </div>
                    <${pocket.Switch}
                        on=${sandbox}
                        disabled=${saving}
                        label="Antigravity's sandbox"
                        onChange=${() => {
                            setSandbox(!sandbox);
                            setSaved(false);
                        }}
                    />
                </div>
                <div class="setting">
                    <div class="grow">
                        <div class="small">Ask before each run</div>
                        <div class="muted small">
                            Show an owner-only approval card before starting each run.
                        </div>
                    </div>
                    <${pocket.Switch}
                        on=${approve}
                        disabled=${saving}
                        label="Ask before each run"
                        onChange=${() => {
                            setApprove(!approve);
                            setSaved(false);
                        }}
                    />
                </div>
                <div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-limit-input">Time limit (minutes)</label>
                        <div class="muted small">
                            Sets <span class="mono">--print-timeout</span> and matches background
                            quiet timeout (0 = no limit).
                        </div>
                    </div>
                    <input
                        id="agy-limit-input"
                        class="agy-number"
                        type="text"
                        inputmode="numeric"
                        autocomplete="off"
                        disabled=${saving}
                        value=${timeLimit}
                        onInput=${(event) => {
                            setTimeLimit(event.currentTarget.value);
                            setSaved(false);
                        }}
                    />
                </div>
            </div>
            ${error && html`<div class="error-box small">${error}</div>`}
            <div class="agy-actions">
                <button class="button small primary" disabled=${saving || !dirty} onClick=${onSave}>
                    ${saving ? "Saving…" : "Save"}
                </button>
                ${saved && !dirty && html`<span class="small muted">Saved.</span>`}
            </div>
            ${
                runsState.session !== null &&
                runsState.runs.length > 0 &&
                html`<div class="agy-section">
                    <div class="agy-section-head">
                        <span class="small">Runs in this session</span>
                        <button
                            class="button small"
                            onClick=${() => void fetchRuns(runsState.session)}
                        >
                            Refresh
                        </button>
                    </div>
                    <div class="agy-runs">
                        ${runsState.runs.map((run) => {
                            const active = run.status === "running" || run.status === "starting";
                            const elapsed = formatAge((run.endedAt ?? Date.now()) - run.startedAt);
                            const badgeClass = active
                                ? "agy-badge agy-badge-running"
                                : run.resultStatus === "ERROR" || run.status === "failed"
                                  ? "agy-badge agy-badge-err"
                                  : "agy-badge agy-badge-ok";

                            return html`<div class="agy-run" key=${run.id}>
                                <div class="agy-run-head">
                                    <div class="agy-run-meta">
                                        <span class="mono small">${run.id}</span>
                                        <span class=${badgeClass}>
                                            ${run.resultStatus || run.outcome}
                                        </span>
                                        <span class="muted small">${elapsed}</span>
                                        ${
                                            run.model &&
                                            html`<span class="muted small">${run.model}</span>`
                                        }
                                    </div>
                                    <div class="agy-row">
                                        <button
                                            class="button small"
                                            onClick=${() =>
                                                pocket.openSheet("run", {
                                                    session: runsState.session,
                                                    id: run.id,
                                                    focus: active ? undefined : "report",
                                                })}
                                        >
                                            ${active ? "Watch" : "Open"}
                                        </button>
                                        ${
                                            active &&
                                            html`<button
                                                class="button small"
                                                disabled=${stoppingId === run.id}
                                                onClick=${() => void onStopRun(run.id)}
                                            >
                                                ${stoppingId === run.id ? "Stopping…" : "Stop"}
                                            </button>`
                                        }
                                    </div>
                                </div>
                                ${
                                    (run.activeStep || run.lastTool || run.toolCount > 0) &&
                                    html`<div class="muted small">
                                        ${
                                            run.activeStep
                                                ? `Now: ${run.activeStep}`
                                                : `${run.toolCount} ${run.toolCount === 1 ? "tool" : "tools"}${run.lastTool ? ` · last: ${run.lastTool}` : ""}`
                                        }
                                    </div>`
                                }
                                ${
                                    run.error &&
                                    html`<div class="small" style="color: var(--err)">
                                        ${run.error}
                                    </div>`
                                }
                                ${
                                    run.conversationId &&
                                    html`<div class="muted small mono">
                                        conversation ${run.conversationId}
                                    </div>`
                                }
                            </div>`;
                        })}
                    </div>
                </div>`
            }
            <p class="muted small">
                Binary path can be overridden in Menu → Extensions → Antigravity. Antigravity runs
                unmodified under your own sign-in and is never exposed as a raw model for Pi.
            </p>
        </div>`;
    }

    const RunView = createRunView(pocket);

    // The run viewer: the app opens it from a run's row in Background, the tool's card, and the message when it ends.
    function RunSheet({ session, id, focus }) {
        const conversation = Number(session ?? currentSession);

        if (!Number.isInteger(conversation) || conversation <= 0 || typeof id !== "string") {
            return html`<p class="muted small">There is no run to show.</p>`;
        }

        return html`<${RunView}
            key=${`${conversation}:${id}`}
            session=${conversation}
            id=${id}
            focus=${focus}
        />`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "models", title: "Antigravity", component: AntigravitySheet });
    pocket.sheet({ id: "run", title: "Antigravity run", component: RunSheet, wide: true });
    pocket.menu({
        id: "antigravity",
        label: "Antigravity",
        hint: "Model, guardrails, and runs",
        sheet: "models",
    });

    if (typeof pocket.launcher === "function") {
        pocket.launcher({
            id: "antigravity",
            label: "Antigravity model & runs",
            detail: "Choose model, thinking level, guardrails, and inspect active runs",
            icon: "pulse",
            keywords: ["antigravity", "agy", "model", "effort", "thinking", "runs"],
            sheet: "models",
        });
    }
}
