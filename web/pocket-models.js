// Pocket Models' state and actions: Pi Pocket's own local models (Hush, Pippen voice, Pulse Nano, LANCET Guard), what
// each one's API says of it, and "Get assistant ready", which turns on Hush and Pippen voice, downloads their models, and
// turns on Spoken replies. Its state lives here, not in the sheet: closing the sheet leaves the setup going, and the
// downloads go on on the server even when this tab closes. The sheet is `sheets/models.js`.
import { browserModuleState } from "./extension-ui.js";
import { safeMode } from "./safe-mode.js";
import { speechAvailable } from "./speech.js";
import { api, onExtensionEvent, store } from "./store.js";
import { setPrefs } from "./theme.js";
import { moduleDictationAvailable } from "./voice.js";

/** The two models that are extensions: their module file, browser module, and about what they weigh. */
export const EXTENSION_MODELS = {
    hush: { file: "hush.ts", module: "hush", name: "Hush", sizeMb: 74 },
    pippen: { file: "pippen-voice.ts", module: "pippen-voice", name: "Pippen voice", sizeMb: 38 },
};

export const LOCAL_CLASSIFIER = "local/pulse-nano";
/** How long a step waits for a module to load on the server, and in this browser. */
const LOAD_MS = 20_000;
/** How often a download's status is read while it runs. */
const POLL_MS = 1000;
/** How long a download's status may fail to come (the server restarting, a network blip) before the step gives up. */
const LOST_MS = 30_000;
/**
 * The longest a setup is followed, in minutes: the server stops one at 10 minutes, 30 for Hush's Accurate tier, or 60
 * for Multilingual.
 */
const setupMinutes = (id) =>
    id !== "hush"
        ? 12
        : statuses.hush?.tier === "multilingual"
          ? 62
          : statuses.hush?.tier === "accurate"
            ? 32
            : 12;

/** Extension modules on (true) or off (false) by file, from `GET /api/extensions`; null until read. */
let enabled = null;
/** Each extension model's last status from its own route, or `{ state: "off" }`, or `{ state: "hidden" }`. */
const statuses = { hush: null, pippen: null };
/** What a card's own action is doing, and its last error, by model id. */
const busy = {};
const errors = {};
/** Get assistant ready: `{ active, spoken, steps: { hush, pippen, speak }, failed, error }`, or null before it ran. */
let run = null;
let revision = 0;
/** How many times every status was read again: a sheet that opens waits for the next one before it trusts them. */
let refreshes = 0;
const listeners = new Set();
let watchers = 0;
let timer = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function changed() {
    // A failure of Get assistant ready that is mended since (its card's Retry, another tab) is no longer one.
    if (run?.active === false && run.failed !== null && statuses[run.failed]?.state === "ready") {
        run.failed = null;
        run.error = null;
    }

    revision++;

    for (const listener of listeners) {
        listener(revision);
    }
}

/** Hear every change; returns the way to stop. */
export function subscribeModels(listener) {
    listeners.add(listener);

    return () => listeners.delete(listener);
}

/** What the sheet draws from. */
export const modelsState = () => ({ enabled, statuses, busy, errors, run, revision, refreshes });

const owner = () => store.state.me?.role === "owner";

/** "Downloading the model: 31 of 74 MB…" as `{ done, total, percent }`, or null. */
export function downloadProgress(status) {
    const found = /(\d+) of (\d+) MB/.exec(status?.detail ?? "");

    if (status?.state !== "installing" || found === null) {
        return null;
    }

    const done = Number(found[1]);
    const total = Number(found[2]);

    return {
        done,
        total,
        percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0,
    };
}

/**
 * Keep a model's status. A model that becomes ready (set up here, in another tab, or by another owner) drops its card's
 * old error; one that stays ready keeps it, such as a failed update or remove.
 */
function setStatus(id, status) {
    if (status?.state === "ready" && statuses[id]?.state !== "ready" && !busy[id]) {
        errors[id] = null;
    }

    statuses[id] = status;
}

async function readStatus(id) {
    const { file, module } = EXTENSION_MODELS[id];

    if (enabled !== null && enabled[file] === false) {
        statuses[id] = { state: "off" };

        return statuses[id];
    }

    try {
        setStatus(id, await api(`x/${module}/status`));
    } catch (error) {
        // The owner may use every route: theirs is a module just turned off. Anyone else may not use it.
        if (error?.status === 404) {
            statuses[id] = { state: enabled?.[file] && !owner() ? "hidden" : "off" };
        } else if (!transient(error) || statuses[id] === null) {
            statuses[id] = { state: "error", detail: error?.message ?? String(error) };
        }

        // A blip keeps the status shown: the next read says more.
    }

    return statuses[id];
}

/** A failed read that a moment later may not fail: no answer, or the server restarting. */
const transient = (error) => error?.status === 0 || error?.status >= 500;

/** Read the modules' switches and both extension models' status again. */
export async function refreshModels() {
    try {
        const list = await api("extensions");

        enabled = Object.fromEntries(list.modules.map((each) => [each.file, each.enabled]));
    } catch {
        // Keep what was known: the statuses below still say what they can.
    }

    await Promise.all(Object.keys(EXTENSION_MODELS).map(readStatus));
    refreshes++;
    changed();
}

const installing = () =>
    run?.active === true ||
    Object.values(statuses).some((status) => status?.state === "installing") ||
    Object.values(busy).some(Boolean);

/** Keep the statuses fresh while a sheet shows them: every second while something sets up. Returns the way to stop. */
export function watchModels() {
    watchers++;

    if (watchers === 1) {
        const tick = async () => {
            if (installing()) {
                await Promise.all(Object.keys(EXTENSION_MODELS).map(readStatus));
                changed();
            }

            if (watchers > 0) {
                timer = setTimeout(tick, POLL_MS);
            }
        };

        void refreshModels().then(() => {
            if (watchers > 0 && timer === null) {
                timer = setTimeout(tick, POLL_MS);
            }
        });
    }

    return () => {
        watchers--;

        if (watchers === 0) {
            clearTimeout(timer);
            timer = null;
        }
    };
}

// Each model's own status event, sent to every tab that may see it as its setup goes: another tab, or another owner,
// shows the same download as it happens.
const MODULE_IDS = Object.fromEntries(
    Object.entries(EXTENSION_MODELS).map(([id, { module }]) => [module, id]),
);

onExtensionEvent(({ module, event, data }) => {
    const id = MODULE_IDS[module];

    if (id !== undefined && event === "status" && typeof data?.state === "string") {
        setStatus(id, data);
        changed();
    }
});

// The server says again which browser modules this person loads after a module goes on or off: read the switches again.
let lastUi = store.state.server?.ui;

store.subscribe((state) => {
    if (state.server?.ui !== lastUi) {
        lastUi = state.server?.ui;

        if (watchers > 0) {
            void refreshModels();
        }
    }
});

/** Wait until `check` gives something other than null or undefined, or throw `message` after `ms`. */
async function waitFor(check, ms, message) {
    const until = Date.now() + ms;

    for (;;) {
        const value = await check();

        if (value !== null && value !== undefined) {
            return value;
        }

        if (Date.now() > until) {
            if (message === null) {
                return undefined;
            }

            throw new Error(message);
        }

        await sleep(250);
    }
}

/**
 * Turn an extension model on, wait until its routes answer and its browser module loaded, start its download when its
 * model is missing or failed (or, with `update`, out of date), and follow it to its end. Safe to call again: each part
 * that is done is left as it is. `phase` hears each step: enabling, loading, downloading, done.
 */
async function setUpExtensionModel(id, phase = () => {}, options = {}) {
    try {
        return await setUpOnce(id, phase, options);
    } catch (error) {
        // Its routes went part-way: another tab, or another owner, turned it off.
        if (error?.status === 404) {
            throw new Error(`${EXTENSION_MODELS[id].name} was turned off during setup.`);
        }

        throw error;
    }
}

async function setUpOnce(id, phase, { update = false }) {
    const { file, module, name } = EXTENSION_MODELS[id];

    phase("enabling");

    if (enabled?.[file] !== true) {
        const list = await api(`extensions/${encodeURIComponent(file)}`, { enabled: true });

        enabled = Object.fromEntries(list.modules.map((each) => [each.file, each.enabled]));
        changed();
    }

    phase("loading");

    let status = await waitFor(
        async () => {
            try {
                return await api(`x/${module}/status`);
            } catch (error) {
                if (error?.status === 404) {
                    return null;
                }

                throw error;
            }
        },
        LOAD_MS,
        `${name} did not start on the server.`,
    );

    // Its browser module is what gives the mic or the voice to this tab. One that never loads (safe mode) is no reason
    // to stop: the model on the server still sets up.
    await waitFor(
        () => {
            const here = browserModuleState(module);

            if (here?.status === "failed") {
                throw new Error(`${name} did not load in this browser: ${here.error}`);
            }

            return safeMode() || (here !== undefined && here.status !== "loading") ? true : null;
        },
        LOAD_MS,
        null,
    );
    statuses[id] = status;
    changed();

    if (status.state === "unavailable") {
        throw new Error(status.detail);
    }

    const updating = status.state === "ready" && status.updateAvailable === true && update;

    if (status.state === "missing" || status.state === "failed" || updating) {
        phase("downloading");
        status = await api(`x/${module}/setup`, {});
        statuses[id] = status;
        changed();
    }

    status = await follow(id, status, phase);

    if (status.state !== "ready") {
        throw new Error(status.detail);
    }

    // A failed update leaves the model before it working, and says so in `updateError`.
    if (updating && status.updateError) {
        throw new Error(`Update failed: ${status.updateError}`);
    }

    errors[id] = null;
    phase("done");

    return status;
}

/**
 * Follow a download to its end. A status that does not come for a while (the server restarting, a network blip) is
 * waited for; a module turned off, a download gone (the server restarted), and one that never ends say so.
 */
async function follow(id, first, phase) {
    const { module, name } = EXTENSION_MODELS[id];
    const started = Date.now();
    let status = first;
    let heard = Date.now();

    while (status.state === "installing") {
        phase("downloading");
        await sleep(POLL_MS);

        if (Date.now() - started > setupMinutes(id) * 60_000) {
            throw new Error(
                `${name}'s setup did not end in ${setupMinutes(id)} minutes. Try again.`,
            );
        }

        let next;

        try {
            next = await api(`x/${module}/status`);
        } catch (error) {
            if (error?.status === 404) {
                throw new Error(`${name} was turned off during setup.`);
            }

            if (transient(error) && Date.now() - heard < LOST_MS) {
                continue;
            }

            throw error;
        }

        heard = Date.now();
        status = next;
        statuses[id] = status;
        changed();
    }

    if (status.state === "missing" && first.state === "installing") {
        throw new Error(
            `${name}'s download stopped before it finished: the server may have restarted. Try again.`,
        );
    }

    return status;
}

/** Whether this tab runs the model's browser module: not in safe mode, nor one that failed. */
const loadsHere = (id) =>
    !safeMode() && browserModuleState(EXTENSION_MODELS[id].module)?.status === "ready";

/**
 * Get assistant ready: Hush, then (with `spoken`) Pippen voice and Spoken replies, in order. Owner only. Running it
 * again does only what is still needed; a second press while it runs does nothing.
 */
export async function getAssistantReady({ spoken }) {
    if (!owner() || run?.active) {
        return;
    }

    run = {
        active: true,
        spoken,
        steps: { hush: "next", pippen: spoken ? "next" : "skip", speak: spoken ? "next" : "skip" },
        failed: null,
        error: null,
    };
    changed();

    const step = (id) => (phase) => {
        run.steps[id] = phase;
        changed();
    };

    let at = "hush";

    try {
        await setUpExtensionModel("hush", step("hush"));

        // The mic is Hush's once its browser module heard that the model is ready; a tab in safe mode has none.
        if (loadsHere("hush")) {
            await waitFor(() => moduleDictationAvailable() || null, 10_000, null);
        }

        if (spoken) {
            at = "pippen";
            await setUpExtensionModel("pippen", step("pippen"));
            at = "speak";
            step("speak")("enabling");

            if (loadsHere("pippen")) {
                await waitFor(() => speechAvailable() || null, 10_000, null);
            }

            setPrefs({ assistantSpeak: true });
            step("speak")("done");
        }
    } catch (error) {
        run.steps[at] = "failed";
        run.failed = at;
        run.error = error?.message ?? String(error);
    }

    run.active = false;
    await Promise.all(Object.keys(EXTENSION_MODELS).map(readStatus));
    changed();
}

/** A card's own action: runs `work`, keeps its error for the card, and reads the statuses again after. */
async function cardAction(id, work) {
    if (busy[id]) {
        return;
    }

    busy[id] = true;
    errors[id] = null;

    // The card's own setup takes the place of a failed Get assistant ready's step for the same model.
    if (run?.active === false && run.failed === id) {
        run.failed = null;
        run.error = null;
    }

    changed();

    try {
        await work();
    } catch (error) {
        errors[id] = error?.message ?? String(error);
    }

    busy[id] = false;
    await refreshModels();
}

/** Set up, retry, or update one extension model from its card. */
export const setUpModel = (id) =>
    cardAction(id, () => setUpExtensionModel(id, () => {}, { update: true }));

/** About what a model downloads: its status's size (for Hush, the chosen tier's), else the size above. */
export const modelSizeMb = (id) => statuses[id]?.sizeMb ?? EXTENSION_MODELS[id]?.sizeMb;

/** Choose Hush's tier (Lite, Accurate, or Multilingual): the server downloads its model when Hush was set up before. */
export const setHushTier = (tier) =>
    cardAction("hush", () => api("extension-settings/hush", { tier }, { method: "PUT" }));

/** Delete an extension model's files; the module stays on. */
export const removeModel = (id) =>
    cardAction(id, () =>
        api(`x/${EXTENSION_MODELS[id].module}/setup`, undefined, { method: "DELETE" }),
    );

/** Turn an extension module on or off: Hush, Pippen voice, or Lancet Guard (`guard.ts`). */
export const setModuleOn = (id, file, on) =>
    cardAction(id, () => api(`extensions/${encodeURIComponent(file)}`, { enabled: on }));

/** Pulse Nano: set up or update, remove, and whether it is the classifier the features use. */
export const setUpPulse = () => cardAction("pulse", () => api("classifier/local/setup", {}));

export const removePulse = () =>
    cardAction("pulse", () => api("classifier/local", undefined, { method: "DELETE" }));

export const usePulse = (on) =>
    cardAction("pulse", () => api("settings", { classifierModel: on ? LOCAL_CLASSIFIER : null }));

/** LANCET Guard: install the package and download its model. */
export const setUpLancet = () => cardAction("lancet", () => api("guard/model", {}));
