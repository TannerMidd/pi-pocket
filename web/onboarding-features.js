// The walkthrough's feature screens: a row for each feature with its switch, and what it is under a tap. A switch acts at
// once, through the route and the questions the Extensions library uses.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { featureDetails } from "./feature-details.js";
import { featureRows, inWords, missingNeeds } from "./onboarding-model.js";
import {
    GuardModel,
    guardNote,
    switchQuestion,
    SwitchQuestion,
} from "./sheets/extension-inspector.js";
import { iconOf, summaryOf } from "./sheets/extension-library-model.js";
import { api, attempt, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { Collapse, focusLost, html, Icon, Loader, Switch } from "./ui.js";

/** How long a row takes to open: `.inline-collapse` in style.css, and a little more. */
const OPEN_MS = 220;

const without = (map, key) => {
    const { [key]: gone, ...rest } = map;

    return rest;
};

/**
 * The features and their switches: `modules` as the server lists them (null until it answers), with a switch on its way
 * shown where it goes. One that fails goes back, and `failed` says why, by module file.
 */
export function useFeatures() {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [asked, setAsked] = useState({});
    const [failed, setFailed] = useState({});
    const latest = useRef(0);
    const serverExtensions = store.state.server?.extensions?.join("\n");
    const guardModel = store.state.guard?.model?.state;

    const load = async () => {
        const request = ++latest.current;

        try {
            const answer = await api("extensions");

            if (request === latest.current) {
                setData(answer);
                setError(null);
            }
        } catch (failure) {
            if (request === latest.current) {
                setError(failure.message);
            }
        }
    };

    useEffect(() => {
        load();
    }, [serverExtensions, guardModel]);

    const change = async (module, enabled) => {
        const { file, title } = module;

        if (asked[file] !== undefined) {
            return;
        }

        setAsked((was) => ({ ...was, [file]: enabled }));
        setFailed((was) => without(was, file));

        try {
            const answer = await api(`extensions/${encodeURIComponent(file)}`, { enabled });
            const now = answer.modules.find((each) => each.file === file);

            // This switch's own row alone: another one may be on its way still.
            setData((was) => ({
                ...answer,
                modules: (was ?? answer).modules.map((each) => (each.file === file ? now : each)),
            }));
        } catch (failure) {
            setFailed((was) => ({
                ...was,
                [file]: `${title} is still ${enabled ? "off" : "on"}. ${failure.message}`,
            }));
        } finally {
            setAsked((was) => without(was, file));
        }
    };

    const modules =
        data?.modules.map((module) => ({
            ...module,
            enabled: asked[module.file] ?? module.enabled,
        })) ?? null;

    return { modules, guard: data?.guard, error, failed, load, change };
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

/** Lancet Guard once it is on: its model to set up, or why it does not run here. */
function GuardSetup({ module, guard }) {
    const model = store.state.guard?.model ?? guard?.model;
    const [busy, setBusy] = useState(false);

    if (!module.enabled || !guard) {
        return null;
    }

    if (model && model.state !== "ready") {
        return html`<div class="setup-aside">
            <${GuardModel}
                owner=${true}
                busy=${busy}
                model=${model}
                onStart=${() => {
                    setBusy(true);
                    attempt(() => api("guard/model", {})).finally(() => setBusy(false));
                }}
            />
        </div>`;
    }

    const note = guardNote(module, guard);

    return note.warn && html`<p class="setup-aside warn">${note.text}</p>`;
}

function Feature({ row, features }) {
    const { module, title, line, file } = row;
    const { modules, guard, failed, change } = features;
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
            <${Switch} on=${module.enabled} label=${title} onChange=${flip} />
        </div>
        ${failed[file] && html`<p class="setup-aside err" role="alert">${failed[file]}</p>`}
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

export function FeatureGroup({ group, features }) {
    const { modules, error, load } = features;

    if (modules === null) {
        return error
            ? html`<div class="error-box" role="alert">
                  <p>The features could not be loaded. ${error}</p>
                  <button class="button" onClick=${load}>Try again</button>
              </div>`
            : html`<${Loader} label="Loading features" />`;
    }

    return html`<ul class="setup-list">
        ${featureRows(modules)
            .filter((row) => row.group === group)
            .map((row) => html`<${Feature} key=${row.file} row=${row} features=${features} />`)}
    </ul>`;
}
