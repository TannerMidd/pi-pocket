import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
    browserModuleState,
    leaveSafeMode,
    moduleEntryPoints,
    moduleSettingsSheet,
    safeMode,
} from "../extension-ui.js";
import { useBack } from "../back.js";
import { customizeExtension, reviewHeldEdit } from "../customize.js";
import { api, attempt, onExtensionEvent, openSheet, store } from "../store.js";
import { Collapse, focusLost, html, Icon, Loader, shortPath, Switch } from "../ui.js";
import { ACCESS_WORDS, galleryAvailable } from "./gallery.js";
import { iconOf, stateOf, summaryOf } from "./extension-library-model.js";
import { RecordRecovery } from "./record-recovery.js";
import { ModuleData } from "./extension-data.js";

/** What Lancet Guard does here, given the module's switch and Pi's own setting. */
export function guardNote(module, guard) {
    if (!guard.available) {
        return { warn: true, text: guard.detail };
    }

    if (!guard.enabled) {
        return {
            warn: true,
            text: "Off in Pi's own settings (~/.pi/lancet-guard.json), so it does not run here either.",
        };
    }

    if (!module.enabled) {
        return {
            warn: true,
            text: "Off in Pi Pocket: bash, background, write, and edit calls run unchecked here. Pi itself still uses it.",
        };
    }

    return {
        warn: false,
        text: "Checks bash, background, write, and edit calls. Risky ones wait for someone in the session to allow them.",
    };
}

/** One-click on-demand setup for `specpi-lancet-guard` and its pinned LANCET Nano model. */
export function GuardModel({ owner, busy, model, onStart }) {
    if (!model || model.state === "ready") {
        return null;
    }

    const downloading = model.state === "downloading";
    const unavailable = model.state === "unavailable";
    const needsInstall = typeof model.detail === "string" && model.detail.startsWith("Installs ");

    return html`<div class="setting">
        <div class="grow">
            <div>${needsInstall ? "Lancet Guard setup" : "LANCET model"}</div>
            <div class=${`small ${model.state === "failed" ? "warn" : "muted"}`}>
                ${
                    model.state === "missing" && !needsInstall
                        ? "Not downloaded (~113 MB from GitHub, checksum-verified, shared with Pi)."
                        : model.detail
                }
            </div>
        </div>
        ${
            downloading
                ? html`<${Loader} label="Setting up" />`
                : !unavailable &&
                  owner &&
                  html`<button
                      class="button small primary"
                      aria-disabled=${busy ? "true" : undefined}
                      onClick=${() => !busy && onStart()}
                  >
                      ${
                          busy
                              ? "Starting…"
                              : model.state === "failed"
                                ? "Try again"
                                : needsInstall
                                  ? "Set up"
                                  : "Download"
                      }
                  </button>`
        }
    </div>`;
}

/** Who may allow a risky call: anyone who can steer, or (for guests) someone other than whoever asked for it. */
function ApprovalRule({ owner, onChanged }) {
    const others = store.state.server?.approvalRule === "others";
    const change = () =>
        attempt(async () => {
            await api("settings", { approvalRule: others ? "anyone" : "others" });
            await onChanged();
        });

    return html`<div class="setting">
        <div class="grow">
            <div>Approvals need someone else</div>
            <div class="muted small">
                A guest cannot allow a call that their own message led to. You always can.
            </div>
        </div>
        <${Switch}
            on=${others}
            disabled=${!owner}
            label=${`Approvals need someone else: ${others ? "on" : "off"}`}
            onChange=${change}
        />
    </div>`;
}

// A native select clips a long value to one line: the label wraps under it.
function SettingChoice({ id, field, value, disabled, invalid, describedBy, onChange }) {
    const selected = field.choices.find((choice) => choice.value === value);

    return html`<div class="ext-setting-choice">
        <span aria-hidden="true">${selected?.label ?? "Choose…"}</span>
        <${Icon} name="down" size=${16} />
        <select
            id=${id}
            disabled=${disabled}
            value=${value}
            aria-invalid=${invalid ? "true" : undefined}
            aria-describedby=${describedBy}
            onChange=${onChange}
        >
            ${!selected && html`<option disabled value="">Choose…</option>`}
            ${field.choices.map(
                (choice) => html`<option value=${choice.value}>${choice.label}</option>`,
            )}
        </select>
    </div>`;
}

/** The same personal controls under Appearance and in the installed module's inspector. */
export function ExtensionPreferences({ module } = {}) {
    const modules = store.state.server?.ui?.filter(
        (item) => item.preferences && (!module || item.module === module),
    );

    if (!store.state.me || !modules?.length) {
        return null;
    }

    return html`<div>
        ${!module && html`<div class="label">Your extension preferences</div>`}
        ${modules.map(
            (item) => html`<${Preferences}
                key=${`${store.state.me.id}:${item.module}`}
                module=${item.module}
                title=${module ? "Your preferences" : item.title}
            />`,
        )}
    </div>`;
}

function Preferences({ title, module }) {
    // Do not fetch each form on opening Appearance. Keep unsaved edits when it folds.
    const [loaded, setLoaded] = useState(false);

    return html`<details
        class="ext-inspector-details"
        onToggle=${(event) => event.currentTarget.open && setLoaded(true)}
    >
        <summary>${title}</summary>
        ${loaded && html`<${ModuleSettings} module=${module} personal />`}
    </details>`;
}

/** The module's declared fields, saved together. Only the owner's settings can include secrets. */
function ModuleSettings({ module, onChanged, personal = false }) {
    const [shown, setShown] = useState(null);
    const [draft, setDraft] = useState({});
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const [saved, setSaved] = useState(false);
    const [invalid, setInvalid] = useState(null);
    const rev = useRef(0);
    const id = useId();
    const path = `extension-${personal ? "preferences" : "settings"}/${encodeURIComponent(module)}`;
    const errorId = `ext-settings-error-${personal ? id : module}`;
    const fieldId = (name) => `ext-setting-${personal ? id : module}-${name}`;

    useEffect(() => {
        // A late answer never replaces a newer one. A change from another tab keeps this tab's draft.
        const read = async () => {
            const request = ++rev.current;

            try {
                const answer = await api(path);

                if (request === rev.current) {
                    setShown(answer);
                    setError(null);
                    // A new declaration can remove a field while its form is open.
                    setDraft((current) =>
                        Object.fromEntries(
                            Object.entries(current).filter(([name]) =>
                                Object.hasOwn(answer.values, name),
                            ),
                        ),
                    );
                }
            } catch (failure) {
                if (request === rev.current) {
                    setError(failure.message);
                }
            }
        };

        const stop =
            personal &&
            onExtensionEvent((message) => {
                if (message.module === module && message.event === "pocket:preferences") {
                    void read();
                }
            });

        setShown(null);
        setDraft({});
        setError(null);
        void read();

        return () => {
            rev.current++;

            if (stop) {
                stop();
            }
        };
    }, [path]);

    if (error && !shown) {
        return html`<div class="error-box small">${error}</div>`;
    }

    if (!shown) {
        return html`<${Loader} label="Settings" />`;
    }

    // What a field shows: the draft, the default when asked for (null), or the value now.
    const value = (field) => {
        if (!Object.hasOwn(draft, field.name)) {
            return shown.values[field.name] ?? "";
        }

        return draft[field.name] === null ? (field.default ?? "") : draft[field.name];
    };

    const set = (name, next) => {
        setSaved(false);
        setDraft({ ...draft, [name]: next });
    };

    const undo = (name) => {
        const next = { ...draft };

        delete next[name];
        setDraft(next);
    };

    // aria-disabled, not disabled: the focus must not fall out of Save.
    const save = async () => {
        if (busy || Object.keys(draft).length === 0) {
            return;
        }

        setError(null);
        setInvalid(null);
        setSaved(false);

        // A number is typed as text ("-", "1."), and becomes a number only now; an empty one puts the default back.
        const unreadable = shown.fields.find(
            (field) =>
                field.type === "number" &&
                typeof draft[field.name] === "string" &&
                draft[field.name].trim() !== "" &&
                !Number.isFinite(Number(draft[field.name])),
        );

        if (unreadable !== undefined) {
            setError(`${unreadable.label} must be a number.`);
            setInvalid(unreadable.name);
            document.getElementById(fieldId(unreadable.name))?.focus();

            return;
        }

        setBusy(true);

        const change = Object.fromEntries(
            Object.entries(draft).map(([name, next]) => {
                const field = shown.fields.find((each) => each.name === name);

                if (field?.type !== "number" || typeof next !== "string") {
                    return [name, next];
                }

                return [name, next.trim() === "" ? null : Number(next)];
            }),
        );

        try {
            const request = ++rev.current;
            const answer = await api(path, change, { method: "PUT" });

            if (request === rev.current) {
                setShown(answer);
            }

            setDraft({});
            setSaved(true);
            await onChanged?.();
        } catch (failure) {
            // The server names the field it refused first (`extension-settings.ts`).
            const field = shown.fields.find((each) =>
                failure.message?.startsWith(`${each.label} `),
            );

            setError(failure.message);
            setInvalid(field?.name ?? null);

            if (field) {
                document.getElementById(fieldId(field.name))?.focus();
            }
        } finally {
            setBusy(false);
        }
    };

    return html`<div class="ext-settings">
        ${shown.fields.map((field) => {
            const secret = field.type === "text" && field.secret;
            const cleared = draft[field.name] === null;
            const id = fieldId(field.name);
            const wrong = invalid === field.name;
            const range =
                field.type === "number" && (field.min !== undefined || field.max !== undefined)
                    ? `From ${field.min ?? "any"} to ${field.max ?? "any"}`
                    : undefined;
            const hint =
                cleared && secret
                    ? "Clears on save"
                    : secret && shown.set.includes(field.name)
                      ? "Set: type to replace"
                      : (field.placeholder ?? "");

            const action = cleared
                ? `Undo reset of ${field.label}`
                : secret
                  ? `Clear ${field.label} on save`
                  : `Reset ${field.label} to default on save`;
            const reset =
                shown.set.includes(field.name) &&
                html`<button
                    type="button"
                    class="icon-button ext-setting-reset"
                    title=${action}
                    aria-label=${action}
                    disabled=${busy}
                    onClick=${() => (cleared ? undo(field.name) : set(field.name, null))}
                >
                    ${cleared ? "Undo" : html`<${Icon} name="reload" size=${16} />`}
                </button>`;

            return html`<div class="setting wrap" key=${field.name}>
                <div class="grow">
                    <label for=${id}>${field.label}</label>
                    ${
                        field.description &&
                        html`<div class="muted small">${field.description}</div>`
                    }
                </div>
                ${field.type === "boolean" && reset}
                ${
                    field.type === "boolean"
                        ? html`<${Switch}
                              on=${value(field) === true}
                              disabled=${busy}
                              label=${field.label}
                              onChange=${() => set(field.name, value(field) !== true)}
                          />`
                        : field.type === "choice"
                          ? html`<${SettingChoice}
                                id=${id}
                                field=${field}
                                disabled=${busy}
                                value=${value(field)}
                                invalid=${wrong}
                                describedBy=${wrong ? errorId : undefined}
                                onChange=${(event) => set(field.name, event.currentTarget.value)}
                            />`
                          : html`<input
                                id=${id}
                                class="ext-setting-input"
                                disabled=${busy}
                                type=${secret ? "password" : "text"}
                                inputmode=${field.type === "number" ? "decimal" : undefined}
                                autocomplete="off"
                                placeholder=${hint}
                                value=${secret ? (draft[field.name] ?? "") : value(field)}
                                aria-invalid=${wrong ? "true" : undefined}
                                aria-describedby=${wrong ? errorId : undefined}
                                title=${range}
                                onInput=${(event) => set(field.name, event.currentTarget.value)}
                            />`
                }
                ${field.type !== "boolean" && reset}
            </div>`;
        })}
        ${error && html`<div class="error-box small" id=${errorId} role="alert">${error}</div>`}
        <div class="ext-step-actions">
            <button
                class="button small primary"
                aria-disabled=${busy || Object.keys(draft).length === 0 ? "true" : undefined}
                onClick=${save}
            >
                ${busy ? "Saving…" : personal ? "Save preferences" : "Save settings"}
            </button>
            <span class="small muted" role="status">${saved ? "Saved." : ""}</span>
        </div>
    </div>`;
}

/** What the running module registered with the app. */
function WebPart({ module }) {
    const web = module.web;

    if (!web || !module.enabled) {
        return null;
    }

    const parts = [
        web.routes.length > 0 && `routes:\n${web.routes.join("\n")}`,
        web.commands?.length > 0 && `commands: ${web.commands.join(", ")}`,
        web.client && `browser module for ${ACCESS_WORDS[web.client] ?? web.client}`,
        web.transcript && "chosen views can read transcript history and live tool data",
        web.editor && "a chosen editor can read unsent drafts",
        web.screens &&
            "chosen screens can read searches, results, filenames, settings and form text, and navigate reviews",
        web.publicPage && "pages for anyone with a link, no sign-in",
        web.service && "a service for other modules",
    ].filter(Boolean);

    return (
        parts.length > 0 &&
        html`<div class="ext-web-part muted small mono">${parts.join("\n")}</div>`
    );
}

/**
 * Safe mode (`?noext=1`): this tab loads no browser parts of extensions, so one that breaks the app can be turned off
 * here. The button loads them again.
 */
export function SafeMode() {
    if (!safeMode()) {
        return null;
    }

    return html`<div class="setting wrap safe-mode">
        <div class="grow small">Extensions' browser parts are off in this tab, and so is the theme.</div>
        <button class="button" onClick=${leaveSafeMode}>Turn them back on</button>
    </div>`;
}

/** When PiP compacts its own context: once idle above so many tokens (`pip-compact.ts`), or only as sessions do. */
const PIP_COMPACT = [
    [0, "As sessions do"],
    [40000, "Above 40k tokens"],
    [60000, "Above 60k tokens"],
    [100000, "Above 100k tokens"],
];

function PipCompactAt({ owner, onChanged }) {
    const at = store.state.server?.pipCompactAt ?? 0;
    const change = (value) =>
        attempt(async () => {
            await api("settings", { pipCompactAt: value });
            await onChanged();
        });

    return html`<div class="setting wrap">
        <div class="grow">
            <div>Compact PiP's context</div>
            <div class="muted small">
                Summarize older PiP messages once idle above this limit to reduce reply cost.
            </div>
        </div>
        <div class="segmented" role="group" aria-label="Compact PiP's context">
            ${PIP_COMPACT.map(
                ([value, label]) => html`<button
                    class=${at === value ? "on" : ""}
                    aria-pressed=${at === value}
                    disabled=${!owner}
                    onClick=${() => change(value)}
                >
                    ${label}
                </button>`,
            )}
        </div>
    </div>`;
}

/** Claude subscription billing: what the owner must know before it is on, and a line while it is. */
const CLAUDE_BILLING = "anthropic-subscription.ts";
const CLAUDE_RISK =
    "Anthropic's terms forbid using Claude through scripts or other automated means, except with an API key or where Anthropic explicitly allows it. Its help pages say third-party apps can use your subscription limits, but its servers often bill such requests as extra usage. This makes Pi Pocket's requests look like Claude Code's. Anthropic could refuse them, bill them, or act on your account. Turn it on only if you accept that risk.";
const CLAUDE_ON =
    "On at your own risk: Anthropic's terms and its help pages disagree on using a subscription in third-party apps.";

/** What a switch asks before it acts: `{ text, keep, go }`, or null when it acts at once. */
export function switchQuestion(module) {
    const dropIn = module.source === "drop-in";

    if (module.enabled) {
        if (dropIn && module.dependents?.length) {
            return {
                text: `These extensions need ${module.title} and may stop working: ${module.dependents.join(", ")}.`,
                keep: "Keep it on",
                go: "Turn off",
            };
        }

        return !dropIn && module.file === "guard.ts"
            ? {
                  text: "bash, background, write, and edit calls will run without checks in every session here. Pi's own setting stays as it is.",
                  keep: "Keep it on",
                  go: "Turn off",
              }
            : null;
    }

    if (dropIn) {
        return {
            text: [
                module.browserReview,
                "It runs inside the server with your rights, in every session. Lancet Guard does not check its code. Turn it on only if you trust its code.",
            ]
                .filter(Boolean)
                .join(" "),
            keep: "Not now",
            go: "Turn on",
        };
    }

    return module.file === CLAUDE_BILLING
        ? { text: CLAUDE_RISK, keep: "Not now", go: "Turn on" }
        : null;
}

/** The question itself, under the switch that asked. Focus goes to the answer that changes nothing (`cancel`). */
export function SwitchQuestion({ module, cancel, busy, onKeep, onGo }) {
    const { text, keep, go } = switchQuestion(module);
    const id = `ext-confirm-${module.file.replace(/\W/g, "-")}`;

    return html`<div
        class=${module.enabled ? "guard-confirm" : "ext-confirm"}
        role="alertdialog"
        aria-label=${`${go} ${module.title}?`}
        aria-describedby=${id}
        onKeyDown=${(event) => {
            if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                onKeep();
            }
        }}
    >
        <strong>${`${go} ${module.title}?`}</strong>
        <span id=${id}>${text}</span>
        <div class="sheet-actions">
            <button class="button small" ref=${cancel} onClick=${onKeep}>${keep}</button>
            <button class="button small primary" disabled=${busy} onClick=${onGo}>${go}</button>
        </div>
    </div>`;
}

const NEW_PROFILE_NOTES = {
    "agent-teams.ts": "Enabling does not start sessions or call models.",
    "pocket-relay.ts": "No connections or credentials are used until you add a connector in Relay.",
    "relay-triage.ts":
        "Inactive until you pick a classifier here or in Providers. Once active, unmarked messages and replies (including any secrets) go to that provider. Best-effort screening, not a security boundary.",
    "run-outcomes.ts":
        "Inactive until you pick a classifier here or in Providers. Once active, final-answer excerpts (including unwatched subagents) go to that provider. Labels are not proof of success.",
};

// A module's description is plain text: never parse it as Markdown.
function description(module) {
    const summary = summaryOf(module);
    const text = module.source === "built-in" ? summary.replaceAll("in Menu → ", "in ") : summary;

    return text.split(/`([^`\n]+)`/).map((part, i) => (i % 2 ? html`<code>${part}</code>` : part));
}

function EditFile({ file, conflict }) {
    if (!conflict) {
        return html`<div class="muted small">${file}</div>`;
    }

    const { base, installed, draft, held } = conflict;
    const source = !installed ? "Removed" : !base ? "Added" : "Changed";
    const status =
        draft === undefined
            ? "Draft unreadable"
            : draft === null
              ? "Missing from draft"
              : draft === held
                ? "Draft matches held edit"
                : "Draft differs from held edit";

    return html`<div class="small">
        <div class="mono">${file}</div>
        <div>${source} in the update · ${status}</div>
        <div class="muted">${`Previous source: ${base?.slice(0, 8) ?? "none"} · Installed: ${installed?.slice(0, 8) ?? "none"}`}</div>
    </div>`;
}

export function ModuleInspector(props) {
    return html`<${Inspector} key=${props.module.file} ...${props} />`;
}

function Inspector({ module, data, onChanged, installed, galleryManaged = false }) {
    const owner = store.state.me?.role === "owner";
    const [busy, setBusy] = useState(false);
    const [confirm, setConfirm] = useState(false);
    const cancel = useRef(null);
    const trigger = useRef(null);
    const dropIn = module.source === "drop-in";
    const edit = owner && !dropIn && module.edit;
    const guard = !dropIn && module.file === "guard.ts";
    const claude = !dropIn && module.file === CLAUDE_BILLING;
    const pip = !dropIn && module.file === "pip.ts";
    const slug = module.file.replace(/\.ts$/, "");
    const here = browserModuleState(slug);
    const customSettings = owner && module.enabled ? moduleSettingsSheet(slug) : null;
    const unknown = dropIn && galleryAvailable() && installed === undefined;
    const restrictEnable = unknown || installed?.revoked != null;
    const state = stateOf(module);
    const source = !dropIn
        ? "Built in"
        : installed
          ? "Gallery"
          : module.npm
            ? module.npm
            : installed === null
              ? "Local drop-in"
              : "Drop-in";
    const note = guard && data?.guard ? guardNote(module, data.guard) : null;
    const profileNote = !dropIn && NEW_PROFILE_NOTES[module.file];
    const settings = owner && module.enabled && (guard || pip || module.web?.settings);
    const showConfirm =
        confirm &&
        !galleryManaged &&
        owner &&
        !module.required &&
        (module.enabled || !restrictEnable) &&
        switchQuestion(module) !== null;

    useBack(showConfirm, () => setConfirm(false));
    useEffect(() => {
        if (confirm && !showConfirm) {
            setConfirm(false);
        }
    }, [confirm, showConfirm]);
    useLayoutEffect(() => {
        if (showConfirm) {
            cancel.current?.focus();
        } else if (!busy) {
            // A person who moved on while it ran keeps their place.
            if (focusLost()) {
                trigger.current?.focus({ preventScroll: true });
            }

            trigger.current = null;
        }
    }, [showConfirm, busy]);

    const mutate = (path, body) => {
        trigger.current ??= document.activeElement;
        setBusy(true);
        setConfirm(false);
        attempt(() => api(path, body))
            .finally(onChanged)
            .finally(() => setBusy(false));
    };

    const path = `extensions/${encodeURIComponent(module.file)}`;

    const toggle = (event) => {
        if (switchQuestion(module)) {
            trigger.current = event.currentTarget;
            setConfirm(!confirm);
        } else {
            mutate(path, { enabled: !module.enabled });
        }
    };

    const icon = iconOf(module);
    const entryPoints = module.enabled ? moduleEntryPoints(slug) : [];
    const openable = entryPoints.filter((each) => typeof each.open === "function");
    const commands =
        module.enabled && module.web?.commands?.length > 0
            ? module.web.commands.map((name) => (name.startsWith("/") ? name : `/${name}`))
            : [];
    // A settings sheet has its own button below, and a hidden panel is no route.
    const locations = entryPoints
        .filter(
            (point) => !point.open && !["menu", "rail", "panel", "launcher"].includes(point.kind),
        )
        .map((point) => point.where);

    return html`<div class="ext-inspector">
        ${
            !galleryManaged &&
            html`<header class="ext-inspector-hero">
            <span class="ext-inspector-icon" aria-hidden="true">
                ${icon ? html`<${Icon} name=${icon} size=${24} />` : module.title.charAt(0)}
            </span>
            ${
                !dropIn &&
                module.file === "agent-teams.ts" &&
                html`<svg class="ext-team-branches" viewBox="0 0 160 72" aria-hidden="true">
                <path stroke-dasharray="2 5" opacity=".45" d="M0 12h160M0 36h160M0 60h160" />
                <path
                    d="M8 36h28q9 0 17-9l5-6q8-9 17-9h48M8 36h142M37 36q9 0 17 9l5 6q8 9 17 9h47"
                />
                <g fill="var(--card)">
                    <circle cx="8" cy="36" r="4" />
                    <rect x="119" y="8" width="8" height="8" rx="2" />
                    <rect x="146" y="32" width="8" height="8" rx="2" />
                    <rect x="119" y="56" width="8" height="8" rx="2" />
                </g>
            </svg>`
            }
            <div class="ext-inspector-title">
                <h3>${module.title}</h3>
                <span class="muted small">${source}</span>
            </div>
            ${module.summary && html`<p>${description(module)}</p>`}
        </header>`
        }
        ${
            !galleryManaged &&
            html`<div class="ext-inspector-toggle setting">
            <div class="grow">
                <div>${module.required ? "Always enabled" : "Enable extension"}</div>
                <div class="small muted">All sessions.${owner ? "" : " Only the owner can change this."}</div>
            </div>
            <span class="small">${state}</span>
            ${
                !module.required &&
                html`<${Switch}
                on=${module.enabled}
                disabled=${!owner || busy || (!module.enabled && restrictEnable)}
                label=${`${module.title}: ${module.enabled ? "on" : "off"}`}
                onChange=${toggle}
            />`
            }
        </div>`
        }
        ${
            module.enabled &&
            (openable.length > 0 || locations.length > 0 || commands.length > 0) &&
            html`<div class="ext-inspector-open">
                ${openable.map(
                    (point, at) => html`<button
                        type="button"
                        class="button small"
                        key=${at}
                        onClick=${point.open}
                    >
                        ${point.action}
                    </button>`,
                )}
                ${
                    locations.length > 0 &&
                    html`<span class="small muted">Available in ${locations.join(" · ")}</span>`
                }
                ${
                    commands.length > 0 &&
                    html`<span class="small muted">Slash commands: ${commands.join(", ")}</span>`
                }
            </div>`
        }
        ${
            unknown &&
            !galleryManaged &&
            html`<div class="setting wrap">
            <p class="small muted grow">Gallery install information is unavailable. Refresh it before turning this extension on or sharing it.</p>
            <button class="button small" onClick=${() => attempt(onChanged)}>Refresh</button>
        </div>`
        }
        ${
            !galleryManaged &&
            installed?.revoked != null &&
            html`<p class="error-box small">The gallery revoked this version: ${installed.revoked}</p>`
        }
        <${Collapse} open=${showConfirm} ms=${130} className="ext-confirm-wrap">
            ${() => html`<${SwitchQuestion}
                module=${module}
                cancel=${cancel}
                busy=${busy}
                onKeep=${() => setConfirm(false)}
                onGo=${() =>
                    mutate(path, {
                        enabled: !module.enabled,
                        dependents: module.dependents,
                    })}
            />`}
        <//>
        ${
            edit &&
            html`<section class="ext-inspector-section">
            <h4>Built-in changes · ${edit.state}</h4>
            ${edit.trial && html`<p class="muted small">Waiting for a browser to confirm this version.</p>`}
            ${edit.summary && html`<p class="small">${edit.summary}</p>`}
            ${
                edit.conflicts &&
                html`<p class="small">The update changed files you edited. The installed version runs with your current data. Review the draft before you reapply it.</p>`
            }
            ${edit.error && (!edit.conflicts || edit.state === "failed") && html`<p class="error-box small">${edit.error}</p>`}
            ${edit.files.map(
                (file) => html`<${EditFile}
                key=${file}
                file=${file}
                conflict=${edit.conflicts?.find((each) => each.path === file)}
            />`,
            )}
            ${
                edit.revision &&
                edit.state !== "original" &&
                html`<div class="ext-inspector-open">
                ${
                    edit.conflicts &&
                    !module.editLocked &&
                    html`<button
                        class="button small"
                        disabled=${busy}
                        onClick=${() => attempt(() => reviewHeldEdit(module.file, edit.revision))}
                    >Review with Pi</button>`
                }
                ${
                    edit.undo &&
                    html`<button class="button small" disabled=${busy}
                    onClick=${() => mutate(path, { edit: "undo", revision: edit.revision })}
                >Undo</button>`
                }
                <button class="button small" disabled=${busy}
                    onClick=${() => mutate(path, { edit: "original", revision: edit.revision })}
                >Use original</button>
                <span class="small muted">Changes apply to everyone who uses this extension.</span>
            </div>`
            }
        </section>`
        }
        ${module.error && html`<div class="error-box small">${module.error}</div>`}
        ${module.enabled && here?.status === "failed" && html`<div class="error-box small">In this browser: ${here.error}. Edit the module or reload the page to try again.</div>`}
        ${claude && module.enabled && html`<p class="small warn">${CLAUDE_ON}</p>`}
        ${
            (note || profileNote) &&
            html`<section class="ext-inspector-section">
            <h4>What enabling does</h4>
            ${note && html`<p class=${`small ${note.warn ? "warn" : "muted"}`}>${note.text}</p>`}
            ${profileNote && html`<p class="small muted workflow-default-note">${profileNote}</p>`}
        </section>`
        }
        ${
            guard &&
            html`<${GuardModel}
            owner=${owner}
            busy=${busy}
            model=${store.state.guard?.model ?? data?.guard?.model}
            onStart=${() => mutate("guard/model", {})}
        />`
        }
        ${
            settings &&
            html`<details class="ext-inspector-details" open>
            <summary>
                <${Icon} name="sliders" size=${15} />
                ${customSettings ? "Owner-wide settings" : "Settings"}
            </summary>
            ${guard && html`<${ApprovalRule} owner=${owner} onChanged=${onChanged} />`}
            ${pip && html`<${PipCompactAt} owner=${owner} onChanged=${onChanged} />`}
            ${
                owner &&
                module.web?.settings &&
                (customSettings !== null
                    ? html`<button
                          type="button"
                          class="button wide"
                          data-part="ext-open-settings"
                          onClick=${customSettings.open}
                      >
                          <span>Open ${customSettings.title}</span>
                          <${Icon} name="chevron" size=${16} />
                      </button>`
                    : html`<${ModuleSettings} module=${slug} onChanged=${onChanged} />`)
            }
        </details>`
        }
        ${module.enabled && html`<${ExtensionPreferences} module=${slug} />`}
        ${owner && dropIn && !module.enabled && html`<${RecordRecovery} module=${slug} />`}
        ${owner && html`<${ModuleData} module=${slug} />`}
        <details class="ext-inspector-details">
            <summary><${Icon} name="terminal" size=${15} /> Technical details</summary>
            <div class="small mono">${
                module.path ? shortPath(module.path, store.state.server?.home) : module.file
            }</div>
            <${WebPart} module=${module} />
            ${
                module.enabled &&
                ["loading", "off"].includes(here?.status) &&
                html`<div class="small muted">Browser module: ${here.status} in this tab</div>`
            }
            ${module.pip && html`<div class="small muted">Its extensions run in PiP too.</div>`}
            ${(module.extensions ?? []).map(
                (ext) => html`<div class="small muted mono" key=${ext.name}>
                ${ext.name}
                ${["tools", "hooks", "sections", "wraps"]
                    .filter((key) => ext[key]?.length)
                    .map((key) => html`<div>${key}: ${ext[key].join(", ")}</div>`)}
            </div>`,
            )}
            <div class="ext-step-actions">
                ${
                    owner &&
                    module.enabled &&
                    html`<button
                        class="button small"
                        disabled=${busy}
                        onClick=${() => mutate(`${path}/reload`, {})}
                    >
                        <${Icon} name="reload" size=${14} /> Reload
                    </button>`
                }
                ${
                    owner &&
                    !galleryManaged &&
                    dropIn &&
                    installed === null &&
                    html`<button
                        class="button small"
                        onClick=${() => attempt(() => customizeExtension(module.file))}
                    >
                        <${Icon} name="sparkle" size=${14} /> Edit with Pi
                    </button>`
                }
                ${
                    owner &&
                    !galleryManaged &&
                    dropIn &&
                    installed === null &&
                    galleryAvailable() &&
                    html`<button
                        class="button small"
                        onClick=${() => openSheet({ type: "gallery-share", id: module.file })}
                    >
                        Share…
                    </button>`
                }
                ${
                    !galleryManaged &&
                    html`<a
                        class="link small"
                        href=${
                            dropIn
                                ? "https://tannermidd.github.io/pi-pocket/docs/extensions/modules/"
                                : "https://tannermidd.github.io/pi-pocket/docs/features/"
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        ${dropIn ? "Module guide" : "Feature guide"} <${Icon} name="external" size=${13} />
                    </a>`
                }
            </div>
        </details>
    </div>`;
}
