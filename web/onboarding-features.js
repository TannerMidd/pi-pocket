// The walkthrough's feature screens: a row for each feature with its switch, and what it is under a tap. A switch acts at
// once, through the route and the questions the Extensions library uses.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { featureDetails } from "./feature-details.js";
import { featureRows, inWords, missingNeeds } from "./onboarding-model.js";
import {
    GuardModel,
    guardNote,
    switchQuestion,
    SwitchQuestion,
} from "./sheets/extension-inspector.js";
import { iconOf, summaryOf } from "./sheets/extension-library-model.js";
import { api, attempt, notify, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { Collapse, focusLost, html, Icon, Loader, Switch } from "./ui.js";

/** How long a row takes to open: `.inline-collapse` in style.css, and a little more. */
const OPEN_MS = 220;

const without = (map, key) => {
    const { [key]: gone, ...rest } = map;

    return rest;
};

const moduleIn = (list, file) => list?.modules.find((each) => each.file === file);

/**
 * The features and their switches: `modules` as the server lists them (null until it answers), with a switch on its way
 * shown where it goes (`running` says that it is). After each one the list is read again, as a change that failed can
 * have reached the server all the same. `failed` has what the person wanted and why it failed, by module file.
 */
export function useFeatures() {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [asked, setAsked] = useState({});
    const [failed, setFailed] = useState({});
    const requests = useRef(0);
    const shown = useRef(0);
    // A switch in another tab, or while this one was away: the next `hello` has it, also when the module did not load.
    const choices = JSON.stringify(store.state.server?.choices);
    const serverExtensions = store.state.server?.extensions?.join("\n");
    const guardModel = store.state.guard?.model?.state;
    const { connection } = store.state;

    /** Every state shown comes from here: an answer to an older request never takes the place of a newer one's. */
    const load = async () => {
        const request = ++requests.current;
        let answer = null;
        let problem = null;

        try {
            answer = await api("extensions");
        } catch (failure) {
            problem = failure.message;
        }

        if (request > shown.current) {
            shown.current = request;
            setError(problem);

            if (answer) {
                setData(answer);
                // A switch that failed, or lost its answer, and is where the person wanted it after all.
                setFailed((was) =>
                    Object.fromEntries(
                        Object.entries(was).filter(
                            ([file, { enabled }]) => moduleIn(answer, file)?.enabled !== enabled,
                        ),
                    ),
                );
            }
        }

        return answer;
    };

    useEffect(() => {
        load();
    }, [choices, serverExtensions, guardModel]);
    useEffect(() => {
        if (error && connection === "open") {
            load();
        }
    }, [connection]);

    const change = async (module, enabled) => {
        const { file, title } = module;

        if (asked[file] !== undefined) {
            return;
        }

        setAsked((was) => ({ ...was, [file]: enabled }));
        setFailed((was) => without(was, file));
        const problem = await api(`extensions/${encodeURIComponent(file)}`, { enabled }).then(
            () => null,
            (failure) => failure.message,
        );
        // Not the answer's own list: another tab can have changed it since.
        const now = moduleIn(await load(), file);

        if (problem !== null) {
            const text =
                now?.enabled !== enabled
                    ? `Could not turn ${enabled ? "on" : "off"} ${title}. ${problem}`
                    : now.error && `${title} is on, but it did not load: ${now.error}`;

            // One that did not load is on: its row says that by itself (`module.error`).
            if (now?.enabled !== enabled) {
                setFailed((was) => ({ ...was, [file]: { enabled, text } }));
            }

            // The person went on meanwhile: a switch never holds them back.
            if (
                text &&
                !document.querySelector(`.setup-feature[data-file="${CSS.escape(file)}"]`)
            ) {
                notify("error", text);
            }
        }

        setAsked((was) => without(was, file));
    };

    const modules =
        data?.modules.map((module) => ({
            ...module,
            enabled: asked[module.file] ?? module.enabled,
        })) ?? null;

    const running = (file) => asked[file] !== undefined;

    return { modules, guard: data?.guard, error, failed, running, load, change };
}

/** What Lancet Guard does not do here while it is on, in words, or null when it checks. */
export function guardWarning(module, guard) {
    const note = module.file === "guard.ts" && module.enabled && guard && guardNote(module, guard);

    return note && note.warn ? note.text : null;
}

/** What a feature is, once its row is open: from feature-details.js, or its own summary. */
function Details({ module, modules }) {
    const { does, helps, note, needs } = featureDetails.get(module.file) ?? {
        does: summaryOf(module),
    };
    const titles = (needs ?? []).map((file) => {
        const need = modules.find((each) => each.file === file);

        return `${need?.title ?? file.replace(/\.ts$/, "")} (${need?.enabled ? "on" : "off"})`;
    });

    return html`<div class="setup-details">
        <p>${does}</p>
        ${helps && html`<p>${helps}</p>`}
        ${
            note &&
            html`<p>
                <span class="setup-details-label">Good to know</span>
                ${note}
            </p>`
        }
        ${
            titles.length > 0 &&
            html`<p>
                <span class="setup-details-label">Needs</span>
                ${inWords(titles)}
            </p>`
        }
    </div>`;
}

/** Lancet Guard once it is on: why it does not run here, and its model to set up. */
function GuardSetup({ module, guard }) {
    const model = store.state.guard?.model ?? guard?.model;
    const [busy, setBusy] = useState(false);

    if (!module.enabled || !guard) {
        return null;
    }

    const warning = guardWarning(module, guard);

    return html`${warning && html`<p class="setup-aside warn">${warning}</p>`}
    ${
        model &&
        model.state !== "ready" &&
        html`<div class="setup-aside">
            <${GuardModel}
                owner=${true}
                busy=${busy}
                model=${model}
                onStart=${() => {
                    setBusy(true);
                    attempt(() => api("guard/model", {})).finally(() => setBusy(false));
                }}
            />
        </div>`
    }`;
}

function Feature({ row, features }) {
    const { module, title, line, file } = row;
    const { modules, guard, failed, running, change } = features;
    const [open, setOpen] = useState(false);
    const [asking, setAsking] = useState(false);
    const cancel = useRef(null);
    const item = useRef(null);
    const question = asking && switchQuestion(module) !== null;
    const missing = missingNeeds(featureDetails.get(file)?.needs, modules);
    const names = inWords(missing.map((each) => each.title));
    // One that asks first is turned on at its own row.
    const offered = missing.filter(({ module }) => module && switchQuestion(module) === null);
    const detailId = `setup-${file.replace(/\W/g, "-")}`;

    useBack(question, () => {
        setAsking(false);
        keepFocus();
    });
    useLayoutEffect(() => {
        if (question) {
            cancel.current?.focus();
        }
    }, [question]);

    // What opens under a low row opens out of sight: once it is as tall as it gets, bring it up.
    useEffect(() => {
        if (!open && !question) {
            return undefined;
        }

        const timer = setTimeout(
            () =>
                item.current?.scrollIntoView({
                    block: "nearest",
                    behavior: motionLevel() === "reduced" ? "auto" : "smooth",
                }),
            OPEN_MS,
        );

        return () => clearTimeout(timer);
    }, [open, question]);

    // The answer or the button just used is gone: the keys stay at this row.
    const keepFocus = () =>
        requestAnimationFrame(
            () =>
                focusLost() &&
                item.current?.querySelector(".switch")?.focus({ preventScroll: true }),
        );

    const flip = () => {
        if (switchQuestion(module)) {
            setAsking(!asking);
        } else {
            change(module, !module.enabled);
        }
    };

    return html`<li class="setup-feature" data-file=${file} ref=${item}>
        <div class="setup-feature-row">
            <button
                type="button"
                class="setup-feature-open"
                aria-expanded=${open}
                aria-controls=${open ? detailId : undefined}
                onClick=${() => setOpen(!open)}
            >
                <${Icon} name=${iconOf(module)} size=${20} stroke=${1.65} />
                <span class="setup-feature-words">
                    <span class="setup-feature-name">
                        ${title}<${Icon} name="down" size=${14} class="setup-chevron" />
                    </span>
                    <span class="setup-feature-line">${line}</span>
                    ${
                        missing.length > 0 &&
                        !module.enabled &&
                        html`<span class="setup-feature-need">Needs ${names}</span>`
                    }
                </span>
            </button>
            <${Switch}
                on=${module.enabled}
                disabled=${running(file)}
                label=${title}
                onChange=${flip}
            />
        </div>
        ${failed[file] && html`<p class="setup-aside err" role="alert">${failed[file].text}</p>`}
        ${
            module.enabled &&
            module.error &&
            html`<p class="setup-aside err" role="alert">It is on, but it did not load: ${module.error}</p>`
        }
        <div role="status">
            ${
                module.enabled &&
                missing.length > 0 &&
                html`<div class="setup-aside setup-need">
                    <span>It does nothing without ${names}.</span>
                    ${offered.map(
                        (need) => html`<button
                            type="button"
                            class="button small"
                            key=${need.file}
                            disabled=${running(need.file)}
                            onClick=${() => {
                                change(need.module, true);
                                keepFocus();
                            }}
                        >
                            Turn on ${need.title}
                        </button>`,
                    )}
                </div>`
            }
        </div>
        ${file === "guard.ts" && html`<${GuardSetup} module=${module} guard=${guard} />`}
        <${Collapse} open=${question} ms=${130} className="ext-confirm-wrap setup-question">
            ${() => html`<${SwitchQuestion}
                module=${module}
                cancel=${cancel}
                onKeep=${() => {
                    setAsking(false);
                    keepFocus();
                }}
                onGo=${() => {
                    setAsking(false);
                    change(module, !module.enabled);
                    keepFocus();
                }}
            />`}
        <//>
        <${Collapse} open=${open} id=${detailId}>
            ${() => html`<${Details} module=${module} modules=${modules} />`}
        <//>
    </li>`;
}

/** Over the features: that the list could not be read, or, before there is one, that it loads. */
export function FeaturesStatus({ features: { modules, error, load } }) {
    if (error) {
        return html`<div class="error-box setup-list-error" role="alert">
            <p>
                ${modules ? "This list can be out of date." : "The features could not be loaded."} ${error}
            </p>
            <button class="button" onClick=${load}>Try again</button>
        </div>`;
    }

    return modules === null && html`<${Loader} label="Loading features" />`;
}

export function FeatureGroup({ group, features }) {
    return html`<${FeaturesStatus} features=${features} />
        <ul class="setup-list">
            ${featureRows(features.modules ?? [])
                .filter((row) => row.group === group)
                .map((row) => html`<${Feature} key=${row.file} row=${row} features=${features} />`)}
        </ul>`;
}
