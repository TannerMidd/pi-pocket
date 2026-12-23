// The first-run walkthrough: what Pi Pocket can do, a screen at a time, with everything off until its owner turns it on.
// Each choice applies as it is made, so leaving at any screen loses nothing. `onboarding.js` says when it shows.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { hostCan } from "./host.js";
import { install, installWay } from "./install.js";
import { notificationsPossible, NotificationsUnread, useDeviceNotifications } from "./notify.js";
import { endWalkthrough, keepStep, keptStep, reopened } from "./onboarding.js";
import { FeatureGroup, FeaturesPending, guardWarning, useFeatures } from "./onboarding-features.js";
import { featureDetails } from "./feature-details.js";
import { featureRows, inWords, missingNeeds, placeOf, stepsFor } from "./onboarding-model.js";
import { ThemeCard } from "./sheets/appearance.js";
import { iconOf } from "./sheets/extension-library-model.js";
import { ProviderList, useProviders } from "./sheets/providers.js";
import { attempt, collab, dismiss, store } from "./store.js";
import { folderPaletteIds, paletteOf, prefs, preview, setPrefs, themeIds } from "./theme.js";
import { focusLost, html, Icon, Loader, Switch, useScrollMore } from "./ui.js";

const GROUP_LEADS = {
    "Agents & automation":
        "Let Pi share out its work, run it in the background, or start it later.",
    Communication: "How Pi asks you things, and where else you can reach it.",
    Workspace: "What Pi can use while it works, and what keeps it in check.",
    "Creation & display": "What Pi can show you besides text.",
    "Tools & system": "How Pi uses its tools, and how Pi Pocket looks after itself.",
    "Other features": "The rest of what comes with Pi Pocket.",
};

/** The server's word on a switch, for people elsewhere: "Owner turned Browser on." */
const SWITCHED = / turned .+ (on|off)\.$/;

const RECONNECTED = "Connected again. Setup is not saved yet.";

/**
 * The walkthrough closed: the keys go on in the message box, or on the start screen. On a touch screen they go on at the
 * top of what shows, so that no keyboard pops up.
 */
function focusApp() {
    const pane = document.querySelector(".pane");
    const start = matchMedia("(pointer: coarse)").matches
        ? null
        : pane?.querySelector(".composer textarea, .splash-launcher");

    if (focusLost()) {
        (start ?? pane?.querySelector("button"))?.focus({ preventScroll: true });
    }
}

/** A step's heading, which takes the focus as the step shows: a screen reader says where the person is. */
function Heading({ title, children }) {
    const heading = useRef(null);

    useLayoutEffect(() => heading.current.focus({ preventScroll: true }), []);

    return html`<h1 id="setup-title" tabindex="-1" aria-describedby="setup-step" ref=${heading}>
            ${title}
        </h1>
        ${children && html`<p class="setup-lead">${children}</p>`}`;
}

function Welcome() {
    return html`<div class="setup-center">
        <div class="setup-mark" aria-hidden="true">π</div>
        ${
            reopened()
                ? html`<${Heading} title="Set up features">
                      See everything Pi Pocket can do, and change what is on.
                  <//>`
                : html`<${Heading} title="Welcome to Pi Pocket">
                      Pi Pocket starts bare. You choose what it does, one feature at a time.
                  <//>`
        }
    </div>`;
}

function Provider({ listed, signedIn }) {
    const [adding, setAdding] = useState(false);
    const done = signedIn.length > 0 && !adding && !store.state.auth;

    // One more signed in: the list has done its work.
    useEffect(() => setAdding(false), [signedIn.length]);
    // The button just used went with the list, or brought it: the keys go on from the top of the screen.
    useLayoutEffect(() => {
        if (focusLost()) {
            document.getElementById("setup-title").focus({ preventScroll: true });
        }
    }, [done]);

    return html`<${Heading} title="Connect a model provider">
            Pi needs one to answer. Sign in with a subscription, or use an API key.
        <//>
        ${
            done &&
            html`<div class="setup-done" role="status">
                <${Icon} name="check" size=${18} />
                <span>
                    Signed in to ${inWords(signedIn.map((provider) => provider.name))}.
                </span>
            </div>`
        }
        ${
            done
                ? html`<button class="button ghost setup-more" onClick=${() => setAdding(true)}>
                      Add another provider
                  </button>`
                : html`<div class="providers-main"><${ProviderList} ...${listed} /></div>`
        }`;
}

/** A few of Appearance's colors, dark and light, and then all of them. */
const FEW_COLORS = [
    "pocket-neutral",
    "pocket-neutral-light",
    "tokyo-night",
    "catppuccin-latte",
    "gruvbox",
    "rose-pine",
];

function Look() {
    const [all, setAll] = useState(false);
    const colors = useRef(null);
    const desktop = store.state.desktopTheme !== null;
    // The one in use shows too, whichever it is.
    const current = paletteOf().id;
    const few = [...new Set([...FEW_COLORS, ...(current === "desktop" ? [] : [current])])];
    const { text } = prefs();

    useEffect(() => () => preview(null), []);
    // "Show all colors" is gone: the keys go on from the colors in use.
    useLayoutEffect(() => {
        if (all && focusLost()) {
            colors.current.querySelector('[aria-pressed="true"]')?.focus();
        }
    }, [all]);

    return html`<${Heading} title="Choose a look">
            For this browser only. Appearance has more themes and settings.
        <//>
        <div class="theme-grid setup-colors" role="group" aria-label="Colors" ref=${colors}>
            ${desktop && html`<${ThemeCard} id="desktop" desktop=${true} />`}
            ${(all ? [...themeIds(), ...folderPaletteIds()] : few).map(
                (id) => html`<${ThemeCard} key=${id} id=${id} />`,
            )}
        </div>
        ${
            !all &&
            html`<button class="button ghost setup-more" onClick=${() => setAll(true)}>
                Show all colors
            </button>`
        }
        <div class="setup-choice">
            <span id="setup-text-size">Text size</span>
            <div class="segmented" role="group" aria-labelledby="setup-text-size">
                ${[13, 15, 17, 20].map(
                    (size) => html`<button
                        class=${text === size ? "on" : ""}
                        aria-pressed=${text === size}
                        onClick=${() => setPrefs({ text: size })}
                    >
                        ${size}
                    </button>`,
                )}
            </div>
        </div>`;
}

const notificationsHere = () => collab() && notificationsPossible() && !hostCan("notify");

/** Something on the device step works in this browser, at this address. */
const deviceHelps = () => installWay() !== null || notificationsHere();

function Install({ way }) {
    return html`<li class="setup-option">
        <${Icon} name="phone" size=${20} stroke=${1.65} />
        <div class="setup-feature-words">
            <span class="setup-feature-name">Install the app</span>
            <span class="setup-feature-line" role="status">
                ${
                    way === "installed"
                        ? "Pi Pocket is installed on this device."
                        : way === "share"
                          ? `Tap Share in your browser, then Add to Home Screen.${isSecureContext && !notificationsPossible() ? " Notifications work once you open it from there." : ""}`
                          : "Its own icon and window, without the browser around it."
                }
            </span>
        </div>
        ${way === "installed" && html`<${Icon} name="check" size=${18} class="setup-check" />`}
        ${
            way === "offer" &&
            html`<button class="button" onClick=${() => attempt(install)}>Install</button>`
        }
    </li>`;
}

function Notifications() {
    const { checking, on, busy, failed, loadError, load, problem, enable, disable } =
        useDeviceNotifications();

    if (loadError) {
        return html`<li class="setup-option">
            <${NotificationsUnread} error=${loadError} onRetry=${load} />
        </li>`;
    }

    return html`<li class="setup-option">
        <${Icon} name="unread" size=${20} stroke=${1.65} />
        <div class="setup-feature-words">
            <span class="setup-feature-name">Notifications</span>
            <span class="setup-feature-line">
                ${problem ?? "Hear from this device when Pi finishes, or waits for your answer."}
            </span>
            ${failed && !problem && html`<span class="setup-feature-line err" role="alert">${failed}</span>`}
        </div>
        ${
            checking
                ? html`<${Loader} label="Checking" />`
                : html`<${Switch}
                      on=${on}
                      disabled=${busy || (!on && problem !== null)}
                      label="Notifications on this device"
                      onChange=${on ? disable : enable}
                  />`
        }
    </li>`;
}

function Device() {
    const way = installWay();

    return html`<${Heading} title="On this device">
            Only for the device you are on now. It can wait.
        <//>
        ${
            deviceHelps()
                ? html`<ul class="setup-list">
                      ${way !== null && html`<${Install} way=${way} />`}
                      ${notificationsHere() && html`<${Notifications} />`}
                  </ul>`
                : html`<p class="setup-note">There is nothing to set up in this browser.</p>`
        }`;
}

/** What a feature that is on still lacks, in a few words, or nothing. */
function lacks({ file, module }, { modules, guard }) {
    const missing = missingNeeds(featureDetails.get(file)?.needs, modules);

    return module.error
        ? `did not load: ${module.error}`
        : missing.length > 0
          ? `needs ${inWords(missing.map((each) => each.title))}`
          : guardWarning(module, guard);
}

function Finish({ features, connect }) {
    const { modules } = features;
    const on = featureRows(modules ?? []).filter((row) => row.enabled);
    const count = on.length;

    return html`<${Heading} title="All set">
            ${
                modules === null
                    ? null
                    : count === 0
                      ? "Every feature is off. Pi Pocket stays bare until you change that."
                      : count === 1
                        ? "1 feature is on. The rest stay off."
                        : `${count} features are on. The rest stay off.`
            }
        <//>
        ${modules === null && html`<${FeaturesPending} features=${features} />`}
        ${
            count > 0 &&
            html`<ul class="setup-summary" aria-label="Features that are on">
                ${on.map((row) => {
                    const lack = lacks(row, features);

                    return html`<li key=${row.file}>
                        <${Icon} name=${iconOf(row.module)} size=${17} stroke=${1.65} />
                        <span>
                            ${row.title}
                            ${lack && html`<small>${lack}</small>`}
                        </span>
                    </li>`;
                })}
            </ul>`
        }
        ${
            // Also when every sign-in there is has expired.
            store.state.models.every((model) => model.signIn) &&
            html`<p class="setup-note">
                ${"Pi cannot answer yet: no model provider is signed in. "}
                <button class="link" onClick=${connect}>Connect one</button>
            </p>`
        }
        <p class="setup-note">
            To change any of this later, choose <strong>Set up features</strong> in the menu or in Tools.
        </p>`;
}

/**
 * Back, the system's or the browser's, goes one step back rather than out of the app. One for each step passed, by its
 * number: a screen that comes in late (the server's own list has more groups) adds the newest, and keeps their order.
 */
function BackStep({ close }) {
    useBack(true, close);

    return null;
}

export function Walkthrough() {
    const [step, setStep] = useState(() => keptStep() ?? "welcome");
    const [ending, setEnding] = useState(false);
    const [failed, setFailed] = useState(null);
    const features = useFeatures();
    const listed = useProviders();
    const more = useScrollMore();
    const again = reopened();
    const steps = stepsFor(features.modules, deviceHelps(), step);
    const at = placeOf(steps, step);
    const { id, group } = steps[at];
    const signedIn = (listed.providers ?? []).filter(
        (provider) => provider.configured && !provider.needsSignIn,
    );

    const go = (index) => {
        const next = steps[index].id;

        keepStep(next);
        setFailed(null);
        setStep(next);
    };

    const end = async () => {
        if (ending) {
            return;
        }

        setEnding(true);
        setFailed(null);

        try {
            await endWalkthrough();
        } catch (failure) {
            setEnding(false);
            setFailed(`This could not be saved. ${failure.message}`);
        }
    };

    useEffect(() => () => requestAnimationFrame(focusApp), []);
    useEffect(() => {
        if (store.state.connection === "open") {
            setFailed((was) => was && RECONNECTED);
        }
    }, [store.state.connection]);

    // Here the switch itself says it.
    useLayoutEffect(() => {
        for (const notice of store.state.notices) {
            if (SWITCHED.test(notice.message)) {
                dismiss(notice.id);
            }
        }
    }, [store.state.notices]);

    useEffect(() => {
        const escape = (event) => {
            if (again && event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
                event.preventDefault();
                end();
            }
        };

        addEventListener("keydown", escape);

        return () => removeEventListener("keydown", escape);
    });

    let body;

    if (group) {
        body = html`<${Heading} title=${group}>${GROUP_LEADS[group]}<//>
            <${FeatureGroup} group=${group} features=${features} />`;
    } else if (id === "provider") {
        body = html`<${Provider} listed=${listed} signedIn=${signedIn} />`;
    } else if (id === "look") {
        body = html`<${Look} />`;
    } else if (id === "device") {
        body = html`<${Device} />`;
    } else if (id === "finish") {
        body = html`<${Finish}
            features=${features}
            connect=${() => go(placeOf(steps, "provider"))}
        />`;
    } else {
        body = html`<${Welcome} />`;
    }

    const last = at === steps.length - 1;
    // What a new profile has on by itself is no choice of anyone.
    const bare = !store.state.server?.choices?.on.some((file) => file !== "updates.ts");
    // Signing in is what that screen is for: going on without it is the quiet way.
    const passing = id === "provider" && signedIn.length === 0;
    const forward = last
        ? again
            ? "Done"
            : "Open Pi Pocket"
        : at === 0
          ? again
              ? "Continue"
              : "Get started"
          : passing
            ? "Skip for now"
            : "Continue";

    return html`<div class="setup">
        ${again && html`<${BackStep} key="open" close=${end} />`}
        ${steps.slice(1, at + 1).map((_, index) => html`<${BackStep} key=${index} close=${() => go(index)} />`)}
        <main class="setup-panel" aria-labelledby="setup-title">
            <header class="setup-head">
                <div>
                    ${
                        at > 0 &&
                        html`<button
                            class="icon-button"
                            aria-label="Back"
                            title="Back"
                            onClick=${() => go(at - 1)}
                        >
                            <${Icon} name="back" size=${20} />
                        </button>`
                    }
                </div>
                <div class="setup-progress">
                    <span id="setup-step">Step ${at + 1} of ${steps.length}</span>
                    ${steps.map(
                        (each, index) =>
                            html`<i key=${each.id} class=${index === at ? "on here" : index < at ? "on" : ""}></i>`,
                    )}
                </div>
                <div>
                    ${
                        !last &&
                        (at > 0 || again) &&
                        html`<button class="setup-skip" aria-disabled=${ending || undefined} onClick=${end}>
                            ${again ? "Close" : "Skip the rest"}
                        </button>`
                    }
                </div>
            </header>
            <div class="setup-body" key=${id} ref=${more}>
                <div class="setup-content">${body}</div>
            </div>
            <footer class=${`setup-foot ${at === 0 ? "first" : ""}`}>
                ${
                    failed &&
                    html`<p class=${failed === RECONNECTED ? "muted" : "err"} role="alert">${failed}</p>`
                }
                ${
                    store.state.connection === "closed" &&
                    !failed &&
                    html`<p class="muted" role="status">
                        Not connected to the server. Changes cannot be saved until it is back.
                    </p>`
                }
                ${
                    at === 0 &&
                    !again &&
                    html`<button
                        class="button ghost"
                        aria-disabled=${ending || undefined}
                        onClick=${end}
                    >
                        ${bare ? "Skip, keep it bare" : "Skip"}
                    </button>`
                }
                <button
                    class=${`button ${passing ? "" : "primary"}`}
                    aria-disabled=${(last && ending) || undefined}
                    onClick=${() => (last ? end() : go(at + 1))}
                >
                    ${last && ending ? "Saving…" : forward}
                </button>
            </footer>
        </main>
    </div>`;
}
