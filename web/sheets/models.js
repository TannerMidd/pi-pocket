// Pocket Models: Pi Pocket's own local models in one sheet, each as a card with its state, version, size, and what can
// be done with it, under the Assistant's own group with "Get assistant ready". State and actions are in
// `pocket-models.js`; who may do what is the server's (each model's own routes).
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { openAssistant } from "../assistant-mode.js";
import { shortcutKeys } from "../assistant-shortcut.js";
import { Confirm } from "../model-confirm.js";
import { pipAvailable } from "../pip.js";
import { safeMode } from "../safe-mode.js";
import {
    downloadProgress,
    EXTENSION_MODELS,
    getAssistantReady,
    LOCAL_CLASSIFIER,
    modelSizeMb,
    modelsState,
    removeModel,
    removePulse,
    setHushTier,
    setModuleOn,
    setUpLancet,
    setUpModel,
    setUpPulse,
    subscribeModels,
    usePulse,
    watchModels,
} from "../pocket-models.js";
import { ownBody, replaces, screenRows } from "../screen-view.js";
import { speechAvailable } from "../speech.js";
import { SpeechSwitch } from "../pip-settings.js";
import { closeSheet, openSheet, store } from "../store.js";
import { renderView } from "../views.js";
import { html, Icon, Loader, Sheet, Switch } from "../ui.js";
import { moduleDictationAvailable } from "../voice.js";

/** Paths the app's icon set has not got, on its 24-unit grid. */
const PATHS = {
    speaker: "M4 9.5h3L12 5v14l-5-4.5H4z M15.5 8.5a5 5 0 0 1 0 7 M18.5 5.5a9 9 0 0 1 0 13",
    lock: "M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 0 1 7 0v3",
    alert: "M12 3.5 21.5 20h-19z M12 10v4 M12 17.2v.1",
    dot: "M12 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5",
    spin: "M12 3a9 9 0 1 0 9 9",
};

const ModelIcon = ({ name, size = 20 }) =>
    PATHS[name]
        ? html`<${Icon} path=${PATHS[name]} size=${size} stroke=${1.7} />`
        : html`<${Icon} name=${name} size=${size} stroke=${1.7} />`;

// Long text lives in strings: htm drops the space at a line break inside a template.
const ABOUT =
    "Hush (dictation) and Pippen voice run locally — no audio leaves this machine. Pippen voice supports English only for now; Hush adds 25 European languages on its Multilingual tier.";
const ASK_DICTATION = "Ask the owner to set up dictation in Pocket Models.";
const NOT_HERE_SAFE = "Safe mode disables dictation in this tab. Reopen without ?noext=1.";
const NOT_HERE_YET = "Hush isn't loaded in this tab yet. Reload the page.";
const NOT_HERE_INSECURE = "Microphone access requires HTTPS or localhost.";
const HIDDEN_WORDS =
    "Hush is for the owner and the people who can send messages here; you can view only.";
const PULSE_DOES =
    "Local classifier: run outcomes, stall checks, memory, PiP search, relay screening. English only for now. Images and custom schemas still need a cloud classifier.";
const PI_OFF =
    "Off in Pi's own settings (~/.pi/lancet-guard.json), so it does not run here either.";

/** Pulse Nano set up but not in use: which classifier the features use now, if any. */
const chooseWords = (chosen) =>
    chosen ? `Currently using ${chosen}.` : "No classifier selected yet.";
const CAN_CLOSE = "You can close this sheet; setup goes on.";
const NO_PIP = "Assistant mode also needs PiP, which is off here: turn it on in Menu → Extensions.";
const NOT_YOURS =
    "The mic in the message box uses Hush. Assistant mode talks to PiP, which is the owner's alone here.";
const removeWords = (sizeMb, multiple = false) =>
    `${multiple ? "All installed models are" : "Its files are"} deleted from this server. Setting it up again downloads about ${sizeMb} MB.`;
const REMOVE_PULSE =
    "Its files are deleted from this server, and the features that use it stop until another classifier is chosen.";
const GUARD_OFF =
    "bash, background, write, and edit calls run without its check in every session here until it is on again.";
const PIPPEN_CREDIT =
    "ONNX Runtime (MIT) runs the Pippen 18.2M FP16 voice model (about 38 MB) on the CPU. Its weights and tokenizer are licensed under CC-BY-4.0, derived from Kyutai's pocket-tts-without-voice-cloning and the Mimi decoder, fine-tuned on synthetic Pippen speech only: no real human voice was recorded or cloned. It comes from the TannerMidd/pippen-voice release on GitHub, checked against pinned SHA-256 sums.";
const HUSH_ACCURATE_CREDIT =
    "ONNX Runtime (MIT) runs NVIDIA's Parakeet TDT 0.6B v2 speech model on the CPU, quantized to 4 bits for Pi Pocket from the ONNX export at istupakov/parakeet-tdt-0.6b-v2-onnx. The model is by NVIDIA Corporation, licensed under CC-BY-4.0 (huggingface.co/nvidia/parakeet-tdt-0.6b-v2); NVIDIA does not endorse Pi Pocket. Silero VAD (MIT) finds where each phrase ends. The files come from the TannerMidd/hush-models release on GitHub, checked against pinned SHA-256 sums.";
const HUSH_MULTILINGUAL_CREDIT =
    "ONNX Runtime (MIT) runs NVIDIA's Parakeet TDT 0.6B v3 speech model (25 European languages) on the CPU, using the INT8 ONNX export from huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx. The model is by NVIDIA Corporation, licensed under CC-BY-4.0 (huggingface.co/nvidia/parakeet-tdt-0.6b-v3); NVIDIA does not endorse Pi Pocket. Silero VAD (MIT) finds where each phrase ends. The files come from the TannerMidd/hush-models release on GitHub, checked against pinned SHA-256 sums.";
/** A setup's failure in words: the server's own, but a timeout says how long it ran. */
const failureText = (detail) =>
    /aborted due to timeout/i.test(detail ?? "")
        ? "Setup failed: the download ran past the server's time limit (10 minutes, 30 for Hush's Accurate model, or 60 for Multilingual). Try again."
        : detail;

/** Each state's chip: its tone, icon, and word. */
const CHIPS = {
    loading: ["", "dot", "Checking"],
    off: ["", "dot", "Off"],
    "pi-off": ["warn", "alert", "Off in Pi"],
    missing: ["", "dot", "Not set up"],
    waiting: ["", "clock", "Waiting"],
    installing: ["busy", "spin", "Setting up"],
    ready: ["ok", "check", "Ready"],
    update: ["warn", "up", "Update"],
    failed: ["err", "alert", "Failed"],
    unavailable: ["", "lock", "Unavailable"],
    locked: ["", "lock", "Owner only"],
};

/** Open App settings with its Shortcut field in view, and focused once it shows (a few frames at most). */
function changeShortcut() {
    openSheet({ type: "menu", section: "settings" });

    let frames = 30;

    const find = () => {
        const field = document.querySelector(".shortcut-field");

        if (field !== null && field.offsetParent !== null) {
            field.scrollIntoView({ block: "center" });
            field.focus({ preventScroll: true });
        } else if (--frames > 0) {
            requestAnimationFrame(find);
        }
    };

    requestAnimationFrame(find);
}

function Chip({ kind, id }) {
    const [tone, icon, word] = CHIPS[kind];

    return html`<span class=${`models-chip ${tone}`} data-part=${`${id}-state`} data-state=${kind}>
        <${ModelIcon} name=${icon} size=${12} />
        ${word}
    </span>`;
}

/** A model's progress: a bar from "X of Y MB" when its status gives it, else a moving bar and its step. */
function Progress({ name, line, percent = null }) {
    const known = percent !== null;

    return html`<div class="models-progress">
        <div
            class=${`models-bar ${known ? "" : "indeterminate"}`}
            role="progressbar"
            aria-label=${`${name} setup`}
            aria-valuemin=${known ? 0 : undefined}
            aria-valuemax=${known ? 100 : undefined}
            aria-valuenow=${known ? percent : undefined}
        >
            <i style=${known ? `width:${percent}%` : undefined}></i>
        </div>
        <div class="models-progress-line">
            <span>${line}</span>
            ${known && html`<b>${percent}%</b>`}
        </div>
    </div>`;
}

/** One model's card. `foot` holds its buttons and switch, or the ask-the-owner line. */
function ModelCard({
    id,
    name,
    icon,
    tag = null,
    does,
    kind,
    facts,
    progress = null,
    note = null,
    noteWarn = false,
    error = null,
    choice = null,
    credit = null,
    confirm = null,
    foot = null,
}) {
    const tone = { installing: "busy", update: "warn", failed: "err" }[kind] ?? "";
    const live = kind === "ready" || kind === "update";

    return html`<article
        class=${`models-card ${kind === "locked" ? "locked" : ""}`}
        data-model=${id}
        data-state=${kind}
        data-tone=${tone}
        aria-labelledby=${`model-${id}-name`}
    >
        <div class="models-card-head">
            <span class=${`models-card-icon ${live ? "live" : ""}`} aria-hidden="true">
                <${ModelIcon} name=${kind === "locked" ? "lock" : icon} />
            </span>
            <div class="models-card-title">
                <h4 id=${`model-${id}-name`} tabindex="-1">${name}</h4>
                ${tag && html`<span class="models-tag">${tag}</span>`}
                <${Chip} kind=${kind} id=${id} />
            </div>
            <p class="models-card-does">${does}</p>
        </div>
        <div class="models-card-main">
            ${
                facts &&
                html`<dl class="models-facts">
                    ${facts.map(
                        ([label, value]) => html`<div key=${label}>
                            <dt>${label}</dt>
                            <dd class=${value ? "" : "none"}>${value || "—"}</dd>
                        </div>`,
                    )}
                </dl>`
            }
            ${choice}
            ${progress && html`<${Progress} name=${name} ...${progress} />`}
            ${error && html`<div class="error-box small" role="alert">${error}</div>`}
            ${
                (note || credit) &&
                html`<div class="models-info small">
                    ${note && html`<p class=${noteWarn ? "warn" : "muted"}>${note}</p>`}
                    ${
                        credit &&
                        html`<details class="models-credit">
                            <summary>Credits and licence</summary>
                            <p class="muted">${credit}</p>
                        </details>`
                    }
                </div>`
            }
            ${confirm}
        </div>
        ${foot && html`<div class="models-card-foot">${foot}</div>`}
    </article>`;
}

const Ask = ({ text = "Ask the owner to set this up." }) =>
    html`<span class="models-ask small muted">
        <${ModelIcon} name="lock" size=${14} />
        ${text}
    </span>`;

const FootSwitch = ({ text, label = text, on, disabled, onChange }) =>
    html`<span class="models-switch small">
        <span aria-hidden="true">${text}</span>
        <${Switch} on=${on} disabled=${disabled} label=${label} onChange=${onChange} />
    </span>`;

/** The state word of an extension model, from its status and Get assistant ready's plan. */
function extensionKind(id, status, run) {
    if (run?.active && run.steps[id] === "next") {
        return "waiting";
    }

    const state = status?.state;

    if (state === undefined) {
        return "loading";
    }

    if (state === "ready") {
        return status.updateAvailable ? "update" : "ready";
    }

    if (state === "error") {
        return "failed";
    }

    if (state === "hidden") {
        return "unavailable";
    }

    return state;
}

/**
 * Hush's tier: Lite, Accurate, or Multilingual, each with its engine, what it downloads, and the memory it uses while
 * dictating. The owner's choice; a tier whose model is on disk says so.
 */
function TierChoice({ status, disabled }) {
    const tiers = Array.isArray(status?.tiers) ? status.tiers : [];

    if (tiers.length < 2) {
        return null;
    }

    return html`<div class="models-tiers" role="group" aria-label="Hush model">
        ${tiers.map((tier) => {
            const on = tier.id === status.tier;

            return html`<button
                key=${tier.id}
                type="button"
                class=${`models-tier ${on ? "on" : ""}`}
                data-tier=${tier.id}
                aria-label=${`${tier.label}${tier.installed && !on ? ", on disk" : ""}: ${tierFacts(tier)}`}
                aria-pressed=${on ? "true" : "false"}
                disabled=${disabled}
                onClick=${() => !on && setHushTier(tier.id)}
            >
                <span class="models-tier-name">
                    ${tier.label}
                    ${tier.installed && !on && html`<span class="models-tier-disk">On disk</span>`}
                </span>
                <span class="models-tier-facts">${tierFacts(tier)}</span>
            </button>`;
        })}
    </div>`;
}

const tierFacts = (tier) => `${tier.engine} · ${tier.sizeMb} MB · about ${tier.ramMb} MB of memory`;

/** Hush or Pippen voice: the extension's switch, its model's status, and Set up, Update, Remove. */
function ExtensionCard({ id, owner, confirm, setConfirm }) {
    const { statuses, enabled, busy, errors, run } = modelsState();
    const status = statuses[id];
    const { file, name } = EXTENSION_MODELS[id];
    const sizeMb = modelSizeMb(id);
    const tier = status?.tiers?.find((each) => each.id === status.tier);
    const kind = extensionKind(id, status, run);
    const on = enabled?.[file] === true;
    const ready = kind === "ready" || kind === "update";
    const progress = downloadProgress(status);
    const working = busy[id] === true || (run?.active && run.steps[id] !== "skip");
    const facts = [
        ["Version", status?.version ? `v${status.version}` : ""],
        [ready ? "On disk" : "Size", ready ? `${status.sizeMb ?? sizeMb} MB` : `≈${sizeMb} MB`],
        id === "hush" ? ["Engine", tier?.engine ?? "Moonshine"] : ["Licence", "CC-BY-4.0"],
    ];
    const note =
        kind === "waiting"
            ? "Starts when Hush is set up."
            : kind === "off"
              ? owner
                  ? `Downloads ~${sizeMb} MB and enables the extension.`
                  : null
              : kind === "update"
                ? owner
                    ? null
                    : `Update to v${status.latestVersion} available.`
                : kind === "missing" || kind === "unavailable"
                  ? status?.state === "hidden"
                      ? "Only people who can send messages use it."
                      : status.detail
                  : null;
    const asking = confirm === `remove:${id}`;
    let foot = null;

    if (!owner) {
        foot = ["off", "missing", "failed"].includes(kind) && html`<${Ask} />`;
    } else if (kind !== "installing" && kind !== "waiting" && kind !== "loading") {
        foot = html`${
            ["off", "missing", "failed"].includes(kind) &&
            html`<button
                type="button"
                class="button small primary"
                disabled=${working}
                onClick=${() => setUpModel(id)}
            >
                ${kind === "failed" ? "Retry" : "Set up"}
            </button>`
        }
        ${
            kind === "update" &&
            html`<button
                type="button"
                class="button small primary"
                disabled=${working}
                onClick=${() => setUpModel(id)}
            >
                Update to v${status.latestVersion}
            </button>`
        }
        ${
            ready &&
            html`<button
                type="button"
                class="button small ghost"
                disabled=${working}
                aria-expanded=${asking}
                onClick=${() => setConfirm(asking ? null : `remove:${id}`)}
            >
                Remove
            </button>`
        }
        <${FootSwitch}
            text=${on ? "On" : "Off"}
            label=${name}
            on=${on}
            disabled=${working}
            onChange=${() => setModuleOn(id, file, !on)}
        />`;
    }

    return html`<${ModelCard}
        id=${id}
        name=${name}
        icon=${id === "hush" ? "mic" : "speaker"}
        does=${
            id === "hush"
                ? "Local dictation: speech to text on this server. English on Lite and Accurate; 25 European languages on Multilingual."
                : "Spoken replies: PiP reads its answers aloud. English only for now."
        }
        kind=${kind}
        facts=${facts}
        progress=${
            kind === "installing" &&
            (progress
                ? { line: status.detail, percent: progress.percent }
                : { line: status.detail })
        }
        note=${note}
        noteWarn=${kind === "update"}
        error=${
            errors[id] ??
            (kind === "failed"
                ? failureText(status?.detail)
                : status?.updateError
                  ? `Update failed: ${failureText(status.updateError)}`
                  : null)
        }
        choice=${
            id === "hush" &&
            owner &&
            html`<${TierChoice}
                status=${status}
                disabled=${working || ["installing", "loading", "unavailable"].includes(kind)}
            />`
        }
        credit=${
            id === "pippen"
                ? PIPPEN_CREDIT
                : status?.tier === "accurate"
                  ? HUSH_ACCURATE_CREDIT
                  : status?.tier === "multilingual"
                    ? HUSH_MULTILINGUAL_CREDIT
                    : null
        }
        confirm=${html`<${Confirm}
            open=${asking}
            title=${`Remove ${name}'s model?`}
            text=${
                asking
                    ? removeWords(
                          sizeMb,
                          (status?.tiers?.filter((each) => each.installed).length ?? 0) > 1,
                      )
                    : ""
            }
            yes="Remove"
            onYes=${() => {
                setConfirm(null);
                removeModel(id);
            }}
            onNo=${() => setConfirm(null)}
        />`}
        foot=${foot}
    />`;
}

/** Pulse Nano, the local classifier: the owner's alone (its routes and status are). */
function PulseCard({ owner, confirm, setConfirm }) {
    const { busy, errors } = modelsState();
    const status = owner ? store.state.server?.localClassifier : undefined;
    const name = "Pulse Nano";
    const does = PULSE_DOES;
    const chosen = store.state.server?.classifierModel ?? null;

    if (status === undefined) {
        return html`<${ModelCard}
            id="pulse"
            name=${name}
            icon="pulse"
            does="Managed by the owner."
            kind="locked"
        />`;
    }

    const kind =
        status.state === "downloading"
            ? "installing"
            : status.state === "ready" && status.updateAvailable
              ? "update"
              : status.state;
    const ready = kind === "ready" || kind === "update";
    const working = busy.pulse === true;
    const used = store.state.server?.classifierModel === LOCAL_CLASSIFIER;
    const asking = confirm === "remove:pulse";

    return html`<${ModelCard}
        id="pulse"
        name=${name}
        icon="pulse"
        tag="Experimental"
        does=${does}
        kind=${kind}
        facts=${[
            ["Version", status.version ? `v${status.version}` : ""],
            [ready ? "On disk" : "Size", ready ? `${status.sizeMb ?? 123} MB` : "≈123 MB"],
            ["Runs on", "CPU"],
        ]}
        progress=${kind === "installing" && { line: status.detail }}
        note=${
            kind === "missing" || kind === "unavailable"
                ? status.detail
                : ready && !used
                  ? chooseWords(chosen)
                  : null
        }
        noteWarn=${kind === "update"}
        error=${errors.pulse ?? (kind === "failed" ? failureText(status.detail) : null)}
        confirm=${html`<${Confirm}
            open=${asking}
            title="Remove Pulse Nano's model?"
            text=${REMOVE_PULSE}
            yes="Remove"
            onYes=${() => {
                setConfirm(null);
                removePulse();
            }}
            onNo=${() => setConfirm(null)}
        />`}
        foot=${
            kind !== "installing" &&
            kind !== "unavailable" &&
            html`${
                (kind === "missing" || kind === "failed") &&
                html`<button
                    type="button"
                    class="button small primary"
                    disabled=${working}
                    onClick=${setUpPulse}
                >
                    ${kind === "failed" ? "Retry" : "Set up"}
                </button>`
            }
            ${
                kind === "update" &&
                html`<button
                    type="button"
                    class="button small primary"
                    disabled=${working}
                    onClick=${setUpPulse}
                >
                    Update to v${status.latestVersion}
                </button>`
            }
            ${
                ready &&
                html`<button
                    type="button"
                    class="button small ghost"
                    disabled=${working}
                    aria-expanded=${asking}
                    onClick=${() => setConfirm(asking ? null : "remove:pulse")}
                >
                    Remove
                </button>`
            }
            ${
                ready &&
                html`<${FootSwitch}
                    text="Use as classifier"
                    on=${used}
                    disabled=${working}
                    onChange=${() => usePulse(!used)}
                />`
            }`
        }
    />`;
}

/**
 * LANCET Guard: set up from here, and turned on and off. Its model has no update or remove route; Manage in Extensions
 * opens its inspector, with its approval rule and details. Ready means all three: the model, Pi Pocket's module, and Pi's
 * own setting (`~/.pi/lancet-guard.json`); a guard that is on but cannot check (its classifier did not load) fails.
 */
function LancetCard({ owner, confirm, setConfirm }) {
    const { enabled, busy, errors } = modelsState();
    const guard = store.state.guard;
    const model = guard?.model;
    const moduleOn = enabled?.["guard.ts"] ?? guard?.enabled === true;
    const working = busy.lancet === true;
    const base = model?.state ?? (guard?.available ? "ready" : "unavailable");
    const kind =
        guard === undefined || guard === null
            ? "loading"
            : base === "downloading"
              ? "installing"
              : base === "ready" && !moduleOn
                ? "off"
                : base === "ready" && !guard.enabled
                  ? "pi-off"
                  : base === "ready" && !guard.available
                    ? "failed"
                    : base;
    const ready = base === "ready";
    const asking = confirm === "guard-off";
    const manage = () =>
        openSheet({
            type: "extension-detail",
            file: "guard.ts",
            tab: "installed",
            origin: "extensions",
        });

    const toggle = () => {
        if (moduleOn) {
            setConfirm(asking ? null : "guard-off");
        } else {
            setModuleOn("lancet", "guard.ts", true);
        }
    };

    return html`<${ModelCard}
        id="lancet"
        name="Lancet Guard"
        icon="shield"
        does="Checks risky tool calls before they run."
        kind=${kind}
        facts=${[
            ["Version", ""],
            [ready ? "On disk" : "Size", "≈113 MB"],
            ["Model", "LANCET Nano"],
        ]}
        progress=${kind === "installing" && { line: model?.detail }}
        note=${
            kind === "missing" || kind === "unavailable"
                ? (model?.detail ?? guard?.detail)
                : kind === "pi-off"
                  ? PI_OFF
                  : kind === "off"
                    ? "Off in Pi Pocket: tool calls run unchecked here."
                    : null
        }
        noteWarn=${kind === "off" || kind === "pi-off"}
        error=${
            errors.lancet ??
            (kind === "failed" ? (base === "ready" ? guard.detail : model?.detail) : null)
        }
        confirm=${html`<${Confirm}
            open=${asking}
            title="Turn off Lancet Guard?"
            text=${GUARD_OFF}
            yes="Turn off"
            onYes=${() => {
                setConfirm(null);
                setModuleOn("lancet", "guard.ts", false);
            }}
            onNo=${() => setConfirm(null)}
        />`}
        foot=${
            owner
                ? (ready || kind === "missing" || base === "failed") &&
                  html`${
                      (kind === "missing" || base === "failed") &&
                      html`<button
                          type="button"
                          class="button small primary"
                          disabled=${working}
                          onClick=${setUpLancet}
                      >
                          ${base === "failed" ? "Retry" : "Set up"}
                      </button>`
                  }
                  ${
                      ready &&
                      html`<button type="button" class="button small ghost" onClick=${manage}>
                          Manage in Extensions →
                      </button>`
                  }
                  ${
                      ready &&
                      html`<${FootSwitch}
                          text=${moduleOn ? "Guard on" : "Guard off"}
                          label="Lancet Guard"
                          on=${moduleOn}
                          disabled=${working}
                          onChange=${toggle}
                      />`
                  }`
                : (kind === "missing" || kind === "failed") && html`<${Ask} />`
        }
    />`;
}

/** The steps of Get assistant ready, from its run, or from the statuses when it ran in another tab or before a reload. */
function assistantSteps(statuses, run, busy) {
    if (run?.active) {
        return Object.entries(run.steps)
            .filter(([, phase]) => phase !== "skip")
            .map(([id, phase]) => ({ id, phase }));
    }

    // A card's own Set up, or a download another tab or owner started.
    return Object.keys(EXTENSION_MODELS)
        .map((id) => ({
            id,
            phase:
                statuses[id]?.state === "installing"
                    ? "downloading"
                    : busy[id] === true && statuses[id]?.state !== "ready"
                      ? "enabling"
                      : null,
        }))
        .filter(({ phase }) => phase !== null);
}

const STEP_NAMES = { hush: "Hush", pippen: "Pippen voice", speak: "Spoken replies" };
const PHASE_WORDS = { enabling: "turning on", loading: "starting", downloading: "downloading" };

function stepValue(id, phase, statuses) {
    const size = modelSizeMb(id);
    const progress = downloadProgress(statuses[id]);

    switch (phase) {
        case "next":
            return size ? `Next · ${size} MB` : "Next";
        case "enabling":
            return "Turning on…";
        case "loading":
            return "Starting…";
        case "downloading":
            return progress ? `${progress.done} of ${progress.total} MB` : "Preparing…";
        case "done":
            return "Done";
        case "failed":
            return "Failed";
        default:
            return "";
    }
}

/** How far the whole setup is, by the size of each model. */
function overallPercent(steps, statuses) {
    let total = 0;
    let done = 0;

    for (const { id, phase } of steps) {
        const size = modelSizeMb(id);

        if (size === undefined) {
            continue;
        }

        total += size;
        done +=
            phase === "done"
                ? size
                : phase === "downloading"
                  ? (size * (downloadProgress(statuses[id])?.percent ?? 0)) / 100
                  : 0;
    }

    return total > 0 ? Math.round((done / total) * 100) : 0;
}

/** What the live region says: one line per step change, never each percent. */
function announcement(steps, run, failedAt) {
    if (failedAt) {
        return `${STEP_NAMES[failedAt]} did not set up.`;
    }

    const now = steps.find(({ phase }) => phase !== "done" && phase !== "next");

    if (now) {
        return `${STEP_NAMES[now.id]}: ${PHASE_WORDS[now.phase] ?? now.phase}.`;
    }

    return run && !run.active ? "The assistant is ready." : "";
}

function Steps({ steps, statuses }) {
    return html`<ol class="models-steps">
        ${steps.map(({ id, phase }, index) => {
            const progress = phase === "downloading" ? downloadProgress(statuses[id]) : null;
            const state =
                phase === "done"
                    ? "done"
                    : phase === "failed"
                      ? "failed"
                      : phase === "next"
                        ? ""
                        : "now";

            return html`<li
                class=${`models-step ${state}`}
                key=${id}
                data-step=${id}
                data-phase=${phase}
            >
                <span class="models-step-mark" aria-hidden="true">
                    ${
                        phase === "done"
                            ? html`<${ModelIcon} name="check" size=${13} />`
                            : phase === "failed"
                              ? "!"
                              : index + 1
                    }
                </span>
                <span class="models-step-name">${STEP_NAMES[id]}</span>
                <span class="models-step-value">${stepValue(id, phase, statuses)}</span>
                ${
                    progress &&
                    html`<div
                        class="models-bar"
                        role="progressbar"
                        aria-label=${STEP_NAMES[id]}
                        aria-valuemin="0"
                        aria-valuemax="100"
                        aria-valuenow=${progress.percent}
                    >
                        <i style=${`width:${progress.percent}%`}></i>
                    </div>`
                }
            </li>`;
        })}
    </ol>`;
}

/** Why the group shows its failure, and where the reason is. */
const failedWords = (failedAt, inCard) =>
    [
        failedAt === "hush"
            ? "Hush stopped partway."
            : "Dictation is ready. Pippen voice stopped partway.",
        inCard && "The reason is in its card below.",
    ]
        .filter(Boolean)
        .join(" ");

/** Why the model the server has does not talk in this tab: a page that is not secure, safe mode, or a module not loaded. */
const whyNotHere = () => {
    if (globalThis.isSecureContext === false) {
        return NOT_HERE_INSECURE;
    }

    return safeMode() ? NOT_HERE_SAFE : NOT_HERE_YET;
};

/** What Get assistant ready downloads: `spoken` true, false, or "ready" (Pippen voice is set up already). */
const downloadWords = (spoken, hush = modelSizeMb("hush"), voice = modelSizeMb("pippen")) =>
    spoken === "ready"
        ? `Downloads about ${hush} MB: Hush. Pippen voice is set up already.`
        : spoken
          ? `Downloads about ${hush + voice} MB: Hush ${hush} MB, Pippen voice ${voice} MB.`
          : `Downloads about ${hush} MB: Hush only.`;

/** The Assistant's group: what it needs, Get assistant ready, its progress, and the person's own settings. */
function AssistantHero({ owner, focus }) {
    const { statuses, run, refreshes, busy } = modelsState();
    const [spoken, setSpoken] = useState(true);
    const headRef = useRef(null);
    const goRef = useRef(null);
    const pip = pipAvailable();
    const hush = statuses.hush;
    const voice = statuses.pippen;
    const hushReady = hush?.state === "ready";
    const voiceReady = voice?.state === "ready";
    const steps = assistantSteps(statuses, run, busy);
    // A step that failed and is not set up since (a card's Retry may have done it), or Hush failing on its own.
    const stillFailed = run?.failed && statuses[run.failed]?.state !== "ready" ? run.failed : null;
    const failedAt =
        run?.active === true
            ? null
            : (stillFailed ??
              (hush?.state === "failed"
                  ? "hush"
                  : voice?.state === "failed" && run?.spoken
                    ? "pippen"
                    : null));
    // A failure of the last run shows before a download it left going; a run, or a download alone, before the rest.
    const working = run?.active === true || (failedAt === null && steps.length > 0);
    // The server's model is ready, and this tab's mic is Hush's: only then can it talk here.
    const talksHere = hushReady && moduleDictationAvailable();

    const heading = () => headRef.current?.querySelector("#models-hero-title") ?? headRef.current;

    const go = (withVoice) => {
        if (
            store.state.me?.role !== "owner" ||
            store.state.me.id !== me?.id ||
            store.state.sheet !== sheet
        ) {
            return;
        }

        heading()?.focus({ preventScroll: true });
        getAssistantReady({ spoken: withVoice });
    };

    // Opened from the overlay, App settings, or the launcher: the group's first control has focus, once the statuses
    // read on opening came (those kept from before may be old).
    const focused = useRef(focus !== "assistant");
    const opened = useRef(refreshes);

    useLayoutEffect(() => {
        if (!focused.current && refreshes > opened.current) {
            focused.current = true;
            // A frame later: the app under Assistant mode's overlay stays inert until the overlay's own effects end.
            requestAnimationFrame(() => (goRef.current ?? heading())?.focus());
        }
    }, [refreshes]);

    const state = !hush
        ? "checking"
        : hush.state === "hidden" || hush.state === "unavailable"
          ? "unavailable"
          : working
            ? "working"
            : failedAt
              ? "failed"
              : !hushReady
                ? "missing"
                : pip && !talksHere
                  ? "local"
                  : "ready";
    const percent = state === "working" ? overallPercent(steps, statuses) : 0;
    const { me, sheet } = store.state;
    const current = () =>
        me?.role === "owner" &&
        store.state.me?.role === "owner" &&
        store.state.me.id === me.id &&
        store.state.sheet === sheet &&
        pipAvailable();
    const parts = {};
    const actions = {};

    // A module places these controls, never starts a download, changes consent or sees a raw status or failure.
    if (state === "unavailable") {
        parts.Issue = () => html`<p>${hush.state === "hidden" ? HIDDEN_WORDS : hush.detail}</p>`;
    } else if (state === "working") {
        parts.Steps = () => html`<${Steps} steps=${steps} statuses=${statuses} />`;
    } else if (state === "failed") {
        const inCard = statuses[failedAt]?.state === "failed";

        parts.Issue = () => html`<p>${failedWords(failedAt, inCard)}</p>
            ${!inCard && run?.error && html`<div class="error-box small" role="alert">${run.error}</div>`}`;

        if (owner) {
            parts.Setup = () => html`<button
                type="button"
                class="button primary models-go"
                ref=${goRef}
                onClick=${() => go(run?.spoken ?? failedAt !== "hush")}
            >
                Try again
            </button>`;
        }
    } else if (state === "local") {
        parts.Issue = () => html`<p class="warn">${whyNotHere()}</p>`;
    } else if (state === "ready" && owner && !voiceReady) {
        parts.Setup = () => html`<button
            type="button"
            class="button models-add"
            ref=${goRef}
            onClick=${() => go(true)}
        >
            Set up spoken replies (≈38 MB)
        </button>`;
    } else if (state === "missing" && owner) {
        parts.Setup = () => html`
            ${
                !voiceReady &&
                html`<label class="check">
                    <input
                        type="checkbox"
                        checked=${spoken}
                        onChange=${(event) => setSpoken(event.currentTarget.checked)}
                    />
                    <span>Include spoken replies (≈38 MB)</span>
                </label>`
            }
            <button
                type="button"
                class="button primary models-go"
                ref=${goRef}
                onClick=${() => go(voiceReady || spoken)}
            >
                Get assistant ready
            </button>
            <p class="small muted">${downloadWords(voiceReady ? "ready" : spoken)}</p>
            ${!pip && html`<p class="small warn">${NO_PIP}</p>`}
        `;
    }

    if (pip && hushReady && state !== "working") {
        parts.Speech = SpeechSwitch;
    }

    if (pip && hush && state !== "unavailable") {
        actions.change = () => current() && changeShortcut();

        if (talksHere && !working) {
            actions.try = () => current() && moduleDictationAvailable() && openAssistant();
        }
    }

    const describe = () => ({
        model: {
            state,
            hush: hushReady,
            voice: voiceReady,
            percent,
            failed: failedAt,
            update: hush?.updateAvailable ? hush.latestVersion : null,
            speech: speechAvailable(),
            keys: Object.freeze(shortcutKeys()),
        },
        parts,
        actions,
        required: Object.keys(parts).filter((part) => part !== "Speech"),
    });

    // A viewer, a guest or a server without PiP still has Pocket Models. Show the same independent setup and
    // progress, also in safe mode or while the provider is unavailable. Never draw two download buttons.
    const plain = () => {
        let title = "Assistant";
        let summary;

        if (state === "checking") {
            summary = html`<${Loader} label="Checking" />`;
        } else if (state === "unavailable") {
            title =
                hush.state === "hidden"
                    ? "Dictation is not for viewers"
                    : "Dictation is not available here";
        } else if (state === "working") {
            title = html`Getting ready${" "}<span class="models-hero-num">${percent}%</span>`;
        } else if (state === "failed") {
            title =
                failedAt === "hush" ? "Dictation did not set up" : "Spoken replies did not set up";
        } else if (state === "local") {
            title = "Dictation is ready on the server";
        } else if (state === "ready") {
            title = "Dictation is ready";
            summary = html`<p>${pip ? "Dictation runs locally." : owner ? NO_PIP : NOT_YOURS}</p>`;
        } else {
            title = owner ? "Talk to PiP, on this server" : "Dictation is not set up";
            summary = html`<p>${owner ? ABOUT : ASK_DICTATION}</p>`;
        }

        return html`<div class="models-hero-summary">
            <div class="models-hero-top">
                <div class="models-duo" aria-hidden="true">
                    <span class=${hushReady ? "" : "off"}>
                        <${ModelIcon} name="mic" size=${16} />
                    </span>
                    <span class=${voiceReady ? "" : "off"}>
                        <${ModelIcon} name="speaker" size=${16} />
                    </span>
                </div>
                <div>
                    <div class="models-kicker">Assistant</div>
                    <h3 id="models-hero-title" tabindex="-1">${title}</h3>
                </div>
            </div>
            ${summary}
            ${parts.Issue?.()}
        </div>
        ${
            (parts.Steps || parts.Setup || parts.Speech || state === "failed") &&
            html`<div class="models-hero-controls">
                ${parts.Steps?.()}
                ${parts.Steps && html`<p class="small muted">${owner ? CAN_CLOSE : "The owner is setting it up."}</p>`}
                ${parts.Setup?.()}
                ${!owner && state === "failed" && html`<p class="small muted">${ASK_DICTATION}</p>`}
                ${parts.Speech && html`<div class="models-hero-row">Spoken replies <${parts.Speech} /></div>`}
            </div>`
        }
        ${
            actions.change &&
            html`<div class="models-hero-shortcut small muted">
            Hold ${shortcutKeys().map((key) => html`<kbd key=${key}>${key}</kbd>`)} to talk
            <button type="button" class="models-link" onClick=${actions.change}>Change</button>
        </div>`
        }`;
    };

    return html`<section
        class="models-hero"
        data-tone=${state === "failed" ? "err" : ""}
        aria-labelledby="models-hero-title"
        data-part="assistant-hero"
        ref=${headRef}
        tabindex="-1"
    >
        <div class="models-sr" role="status" aria-live="polite" aria-atomic="true">
            ${announcement(steps, run, failedAt)}
        </div>
        ${owner && pip ? renderView("core:assistant-setup", plain, describe) : plain()}
    </section>`;
}

/** The sheet: the Assistant's group, then every model as a card. `focus: "assistant"` puts the group's control first. */
export function ModelsSheet({ focus = null }) {
    const [, setRevision] = useState(0);
    const [confirm, setConfirm] = useState(null);
    const owner = store.state.me?.role === "owner";
    const { statuses } = modelsState();

    useEffect(() => {
        const stop = subscribeModels(setRevision);
        const unwatch = watchModels();

        return () => {
            stop();
            unwatch();
        };
    }, []);

    const pulse = owner ? store.state.server?.localClassifier : undefined;
    const guardModel =
        store.state.guard?.model?.state ?? (store.state.guard?.available ? "ready" : null);
    const count = [
        statuses.hush?.state === "ready",
        statuses.pippen?.state === "ready",
        pulse?.state === "ready",
        guardModel === "ready",
    ].filter(Boolean).length;
    const cards = { owner, confirm, setConfirm };
    // It turns the guard on and off: with a person's own view of the rest, it stays the app's, after the view.
    const own = ownBody("models");
    const custom = replaces("models");
    const [details, setDetails] = useState(null);
    // A replacement may pick and organize engines. Setup and the actual decision stay
    // in a host card. A pending confirmation pins its target until the person answers.
    const active = custom && (confirm?.startsWith("remove:") ? confirm.slice(7) : details);

    const replace = () => {
        const rows = screenRows(
            "engine",
            [
                ["hush", "Hush", statuses.hush],
                ["pippen", "Pippen voice", statuses.pippen],
                ["pulse", "Pulse Nano", pulse],
            ],
            ([id, label, status]) => ({
                id,
                label,
                ready: status?.state === "ready",
                current: id === active,
            }),
        );

        return {
            model: { engines: rows.list },
            actions: {
                details(id) {
                    if (!confirm && rows.find(id)) {
                        setDetails(id === details ? null : id);
                    }
                },
            },
        };
    };

    const lancet = html`<${LancetCard} ...${cards} />`;

    const heading = html`<div class="models-head">
            <h3>Models</h3>
            <span class="small muted">
                ${owner ? `${count} of 4 set up · on this server` : "The owner sets these up"}
            </span>
        </div>`;
    const models = html`<section class="models-cards" aria-label="Models">
            <${ExtensionCard} id="hush" ...${cards} />
            <${ExtensionCard} id="pippen" ...${cards} />
            <${PulseCard} ...${cards} />
            ${!own && lancet}
        </section>`;

    return html`<${Sheet}
        title="Pocket Models"
        replace=${replace}
        eyebrow="App settings"
        onClose=${closeSheet}
        className="models-sheet"
        sections=${[
            ["Assistant", html`<${AssistantHero} owner=${owner} focus=${focus} />`],
            ["Heading", heading],
            custom
                ? [
                      null,
                      active &&
                          html`<section class="models-cards" aria-label="Model details">
                ${
                    active === "pulse"
                        ? html`<${PulseCard} ...${cards} />`
                        : html`<${ExtensionCard} id=${active} ...${cards} />`
                }
            </section>`,
                  ]
                : ["Models", models],
            [
                null,
                own &&
                    html`<section class="models-cards" aria-label="Lancet Guard">${lancet}</section>`,
            ],
        ]}
    />`;
}
