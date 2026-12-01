// Antigravity's browser module (owner only): a sheet in the menu and launcher that lists the owner's available
// Antigravity models via `agy models` and lets the owner choose the model and reasoning effort for `agy` subagent runs.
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
const MODE_LABELS = {
    plan: "Plan",
    "accept-edits": "Accept edits",
    auto: "Auto",
    "skip-permissions": "Skip all permission prompts",
};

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

    function AntigravitySheet() {
        const [settings, setSettings] = useState(null);
        const [catalog, setCatalog] = useState(null);
        const [loadingModels, setLoadingModels] = useState(false);
        const [selection, setSelection] = useState("");
        const [customModel, setCustomModel] = useState("");
        const [effort, setEffort] = useState("default");
        const [saving, setSaving] = useState(false);
        const [saved, setSaved] = useState(false);
        const [error, setError] = useState(null);

        const syncForm = (shown, models) => {
            const currentModel = String(shown?.values?.model ?? "").trim();
            const currentEffort = String(shown?.values?.effort ?? "default");
            const inList = currentModel !== "" && models.some((item) => item.id === currentModel);

            setSelection(currentModel === "" ? "" : inList ? currentModel : CUSTOM);
            setCustomModel(inList ? "" : currentModel);
            setEffort(currentEffort);
        };

        const loadModels = async (refresh, signal) => {
            setLoadingModels(true);

            try {
                const next = await pocket.api(refresh ? "models?refresh=1" : "models", undefined, {
                    signal,
                });

                if (!signal?.aborted) {
                    setCatalog(next);
                }

                return next;
            } catch (failure) {
                if (!signal?.aborted) {
                    setCatalog({
                        models: [],
                        binary: "",
                        error: failure?.message ?? String(failure),
                    });
                }

                return null;
            } finally {
                if (!signal?.aborted) {
                    setLoadingModels(false);
                }
            }
        };

        useEffect(() => {
            const stop = new AbortController();

            Promise.all([pocket.settings(), loadModels(false, stop.signal)]).then(
                ([shown, nextCatalog]) => {
                    if (stop.signal.aborted) {
                        return;
                    }

                    setSettings(shown);
                    syncForm(shown, nextCatalog?.models ?? []);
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
                        syncForm(shown, catalog?.models ?? []);
                    },
                    () => {},
                );
            });
        }, [catalog]);

        if (settings === null) {
            return html`<${pocket.Loader} label="Antigravity" />`;
        }

        const models = catalog?.models ?? [];
        const effectiveModel = selection === CUSTOM ? customModel.trim() : selection;
        const savedModel = String(settings.values?.model ?? "").trim();
        const savedEffort = String(settings.values?.effort ?? "default");
        const orchestrator = isOrchestrator(effectiveModel, models);
        const dirty = effectiveModel !== savedModel || (!orchestrator && effort !== savedEffort);
        const selectedMeta = models.find((item) => item.id === effectiveModel);
        const mode = MODE_LABELS[settings.values?.mode] ?? "Plan";
        const sandbox = settings.values?.sandbox !== false ? "on" : "off";
        const approve = settings.values?.approve !== false ? "ask first" : "auto-start";

        const onRefresh = async () => {
            setSaved(false);
            const next = await loadModels(true);

            if (next !== null) {
                const listed = next.models ?? [];

                if (effectiveModel !== "" && listed.some((item) => item.id === effectiveModel)) {
                    setSelection(effectiveModel);
                    setCustomModel("");
                }
            }
        };

        const onSave = async () => {
            setSaving(true);
            setError(null);
            setSaved(false);

            try {
                const patch = {
                    model: effectiveModel,
                    ...(orchestrator ? {} : { effort }),
                };
                const updated = await saveExtensionSettings(patch);

                setSettings(updated);
                syncForm(updated, models);
                setSaved(true);
            } catch (failure) {
                setError(failure?.message ?? String(failure));
            } finally {
                setSaving(false);
            }
        };

        return html`<div class="agy-sheet">
            <p class="small">
                Choose the model and reasoning effort passed to your local${" "}
                <span class="mono">agy</span> CLI when Pi delegates a task to Antigravity.
            </p>
            <div class="setting wrap">
                <div class="grow">
                    <label class="small" for="agy-model-select">Model</label>
                    <div class="muted small">
                        Listed directly from <span class="mono">agy models</span> using your own
                        Antigravity sign-in.
                    </div>
                </div>
                <div class="agy-row">
                    <select
                        id="agy-model-select"
                        disabled=${saving}
                        value=${selection}
                        onChange=${(event) => {
                            const next = event.currentTarget.value;

                            setSelection(next);
                            setSaved(false);

                            if (next === CUSTOM && customModel === "" && savedModel !== "") {
                                setCustomModel(savedModel);
                            }
                        }}
                    >
                        <option value="">Antigravity's default</option>
                        ${models.map(
                            (item) => html`<option value=${item.id}>${item.label}</option>`,
                        )}
                        <option value=${CUSTOM}>Custom model slug…</option>
                    </select>
                    <button
                        class="button small"
                        disabled=${loadingModels || saving}
                        onClick=${onRefresh}
                    >
                        ${loadingModels ? "Refreshing…" : "Refresh"}
                    </button>
                </div>
            </div>
            ${
                selection === CUSTOM &&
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
                selectedMeta &&
                html`<div class="muted small">
                    CLI slug: <span class="mono">${selectedMeta.id}</span>
                </div>`
            }
            ${
                catalog?.error &&
                html`<div class="error-box small">
                    Could not load models from agy: ${catalog.error}
                </div>`
            }
            <div class="setting wrap">
                <div class="grow">
                    <label class="small" for="agy-effort-select">Reasoning effort</label>
                    <div class="muted small">
                        ${
                            orchestrator
                                ? "Orchestrator models configure planner and executor effort internally, so --effort is omitted."
                                : "Passed to --effort when not using Antigravity's default."
                        }
                    </div>
                </div>
                <select
                    id="agy-effort-select"
                    disabled=${saving || orchestrator}
                    value=${orchestrator ? "default" : effort}
                    onChange=${(event) => {
                        setEffort(event.currentTarget.value);
                        setSaved(false);
                    }}
                >
                    ${EFFORTS.map(
                        (item) => html`<option value=${item.value}>${item.label}</option>`,
                    )}
                </select>
            </div>
            ${error && html`<div class="error-box small">${error}</div>`}
            <div class="agy-actions">
                <button class="button small primary" disabled=${saving || !dirty} onClick=${onSave}>
                    ${saving ? "Saving…" : "Save"}
                </button>
                ${saved && !dirty && html`<span class="small muted">Saved.</span>`}
            </div>
            <p class="muted small">
                Active guardrails: ${mode} · Sandbox ${sandbox} · Approval ${approve}. Change
                permission mode, sandbox, binary path, or time limit in Menu → Extensions →
                Antigravity.
            </p>
        </div>`;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "models", title: "Antigravity", component: AntigravitySheet });
    pocket.menu({
        id: "antigravity",
        label: "Antigravity",
        hint: "Choose model and thinking level",
        sheet: "models",
    });

    if (typeof pocket.launcher === "function") {
        pocket.launcher({
            id: "antigravity",
            label: "Antigravity model & thinking",
            detail: "Choose the model and reasoning effort for Antigravity runs",
            icon: "grid",
            keywords: ["antigravity", "agy", "model", "effort", "thinking"],
            sheet: "models",
        });
    }
}
