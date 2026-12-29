// The Browser panel: the session's page in the server's browser, the same one Pi uses with its browser tool. Frames
// come as JPEGs by long polling (which passes any tunnel); taps, drags, scrolls, and keys go back as input events. Wide
// screens show it as a window beside the conversation; phones show it full screen.

import { Screen, TypeBar, useFrames, useSender, dismissOnEscape } from "./screen.js";
import { attempt, displayUrl, navigate } from "./navigation.js";

const WIDTH_KEY = "pocket.browserWidth";

function sizePreset(sizes, id, icon, name) {
    const { width, height } = sizes[id];

    return { id, icon, label: `${name} ${width}×${height}` };
}

/** Sizes the size button steps through. Fit makes the page the panel's size, as a browser window is. */
const presets = (sizes) => [
    { id: "fit", icon: "fit", label: "Fit the panel" },
    sizePreset(sizes, "desktop", "monitor", "Desktop"),
    sizePreset(sizes, "mobile", "phone", "Phone"),
    sizePreset(sizes, "tablet", "tablet", "Tablet"),
];

/** The panel's own size as a viewport, pixel for pixel. */
function fitViewport(stage) {
    const width = Math.round(stage.clientWidth);
    const height = Math.round(stage.clientHeight);

    if (width < 240 || height < 240) {
        return undefined;
    }

    const touch = matchMedia("(pointer: coarse)").matches;

    return {
        width,
        height,
        scale: Math.min(2, Math.max(1, Math.round(devicePixelRatio * 4) / 4)),
        mobile: touch && width < 820,
    };
}

/** Whether this tab is in front: hidden tabs fetch no frames. */
function useVisible({ useEffect, useState }) {
    const [visible, setVisible] = useState(document.visibilityState === "visible");

    useEffect(() => {
        const update = () => setVisible(document.visibilityState === "visible");

        document.addEventListener("visibilitychange", update);

        return () => document.removeEventListener("visibilitychange", update);
    }, []);

    return visible;
}

/** The page's console: logs, errors, failed loads, and dialogs, with a line where each page began. */
function ConsolePane({ pocket, conversationId, logs, steer, onClose, leaving }) {
    const { html, Icon, useState, useRef, useEffect } = pocket;
    const [entries, setEntries] = useState();
    const following = useRef(true);
    const list = useRef(null);
    const pending = useRef(null);
    const mounted = useRef(true);

    useEffect(
        () => () => {
            mounted.current = false;
            clearTimeout(pending.current);
        },
        [],
    );
    // A page that logs all the time changes this often: fetch at most every 400 ms, never waiting for it to stop.
    useEffect(() => {
        if (pending.current) {
            return;
        }

        pending.current = setTimeout(
            () => {
                pending.current = null;
                pocket
                    .use("core:browser")
                    .console(conversationId)
                    .then(
                        (lines) => mounted.current && setEntries(lines),
                        () => mounted.current && setEntries(null),
                    );
            },
            entries === undefined ? 0 : 400,
        );
    }, [conversationId, logs]);
    useEffect(() => {
        const element = list.current;

        if (element && following.current) {
            element.scrollTop = element.scrollHeight;
        }
    }, [entries]);
    const source = (text) => text?.replace(/^https?:\/\/[^/]+/, "");
    const status =
        entries === undefined
            ? "Loading…"
            : entries === null
              ? "Could not read the console."
              : "No console output yet.";

    return html`<section
        class=${`browser-console ${leaving ? "closing" : ""}`}
        inert=${leaving}
        aria-label="Console"
        onKeyDown=${dismissOnEscape(onClose)}
    >
        <header>
            <strong>Console</strong>
            <span class="muted small">
                ${entries ? `${entries.filter((entry) => entry.level !== "nav").length} lines` : ""}
            </span>
            <span class="spacer"></span>
            ${
                steer &&
                html`<button
                    class="link"
                    onClick=${() => attempt(pocket, () => pocket.use("core:browser").control(conversationId, "clear"))}
                >
                    Clear
                </button>`
            }
            <button class="icon-button small" aria-label="Close the console" onClick=${onClose}>
                <${Icon} name="close" size=${14} />
            </button>
        </header>
        <div
            class="browser-console-lines mono"
            ref=${list}
            onScroll=${({ currentTarget: box }) => {
                following.current = box.scrollHeight - box.clientHeight - box.scrollTop < 12;
            }}
        >
            ${
                !entries?.length
                    ? html`<div class="muted small" role="status">${status}</div>`
                    : entries.map((entry) =>
                          entry.level === "nav"
                              ? html`<div key=${entry.seq} class="console-nav">
                                    ${displayUrl(entry.text) || entry.text}
                                </div>`
                              : html`<div key=${entry.seq} class=${`console-line ${entry.level}`}>
                                    <span class="console-text">${entry.text}</span>
                                    ${
                                        entry.source &&
                                        html`<span class="console-source" title=${entry.source}>
                                            <bdi>${source(entry.source)}</bdi>
                                        </span>`
                                    }
                                </div>`,
                      )
            }
        </div>
    </section>`;
}

/** What shows on a blank page: where to go, with the web servers running on this machine. */
export function StartScreen({ pocket, steer }) {
    const { html, Icon, Spinner, useState, useEffect } = pocket;
    const [servers, setServers] = useState(null);
    const { id, owner } = pocket.use("core:sessions").get();

    useEffect(() => {
        if (!owner) {
            return;
        }

        pocket
            .use("core:browser")
            .servers(id)
            .then(setServers, () => setServers([]));
    }, []);

    const enterAddress = (event) => {
        const panel = event.currentTarget.closest(".browser");

        panel.querySelector(".browser-address input").focus();
    };

    return html`<div class="browser-start">
        ${
            steer
                ? html`<button type="button" class="panel-prompt" onClick=${enterAddress}>
                      <${Icon} name="globe" size=${20} />
                      <span><strong>Open a page</strong>Enter an address or ask Pi to browse</span>
                      <${Icon} name="chevron" size=${16} />
                  </button>`
                : html`<h2>Browser</h2>
                      <p>Nothing open yet. Someone who can steer can open a page.</p>`
        }
        ${owner && servers === null && html`<${Spinner} label="Looking for servers" />`}
        ${
            servers?.length > 0 &&
            html`<div class="browser-servers">
                <div class="browser-servers-label">Running on this machine</div>
                <div class="browser-server-list">
                    ${servers.slice(0, 8).map(
                        (server) =>
                            html`<button
                                key=${server.port}
                                class="browser-server"
                                onClick=${() => navigate(pocket, id, server.url)}
                            >
                                <span class="browser-live" aria-hidden="true"></span>
                                <span class="mono">localhost:${server.port}</span>
                                ${server.title && html`<span class="browser-server-title">${server.title}</span>`}
                            </button>`,
                    )}
                </div>
            </div>`
        }
    </div>`;
}

/** Drag the panel's left edge to resize it on wide screens; double-click goes back to half. */
function ResizeEdge({ pocket }) {
    const { html, dragWidth } = pocket;

    const start = (event) => {
        if (event.button !== 0) {
            return;
        }

        event.preventDefault();
        const panel = event.currentTarget.parentElement;
        const right = panel.getBoundingClientRect().right;

        dragWidth(event, {
            element: panel,
            property: "flex-basis",
            widthAt: (each) =>
                Math.round(Math.min(innerWidth - 420, Math.max(360, right - each.clientX))),
            done: (width) => {
                panel.style.setProperty("--browser-w", `${width}px`);
                localStorage.setItem(WIDTH_KEY, String(width));
            },
        });
    };

    const reset = (event) => {
        localStorage.removeItem(WIDTH_KEY);
        event.currentTarget.parentElement.style.removeProperty("--browser-w");
    };

    return html`<div
        class="resize-handle browser-resize"
        role="separator"
        aria-orientation="vertical"
        title="Drag to resize · double-click to reset"
        onPointerDown=${start}
        onDblClick=${reset}
    ></div>`;
}

/** The page may close again after it opens (a crash, a long while unused): open it by itself at most this often. */
const REOPEN_MS = 2 * 60_000;

export function BrowserPanel({ pocket, beside, leaving, close }) {
    // Never reuse the last frame or queued input after a session switch.
    const id = pocket.conversationId();

    return id === null
        ? null
        : pocket.h(Page, { key: id, pocket, conversationId: id, beside, leaving, close });
}

function Page({ pocket, conversationId, beside, leaving, close }) {
    const { html, Icon, Spinner, useMemo, useState, useRef, useEffect, usePresence, useBack } =
        pocket;
    const { drives: steer, canSteer } = pocket.use("core:sessions").get();
    const browser = pocket.use("core:browser");
    const state = browser.get(conversationId);
    const sizes = useMemo(() => presets(browser.sizes), [browser]);
    const Start = pocket.usePoint(`${pocket.module}.start`);
    const visible = useVisible(pocket);
    const open = state?.open === true;
    const frame = useFrames(pocket, conversationId, open && visible && !leaving);
    const send = useSender(pocket, conversationId);
    const [address, setAddress] = useState(null);
    const [showConsole, setShowConsole] = useState(false);
    const [typing, setTyping] = useState(false);
    const [consoleVisible, consoleClosing] = usePresence(showConsole || null, 220);
    const consoleButton = useRef(null);
    const typeButton = useRef(null);
    const [problem, setProblem] = useState(null);
    const [tries, setTries] = useState(0);
    const opened = useRef(0);
    const wasOpen = useRef(false);
    const stageRef = useRef(null);
    const typeInput = useRef(null);
    /** The size this tab last fitted the page to: the page follows the panel only while it still has it. */
    const fittedHere = useRef(null);
    const retrying = useRef(null);
    const panel = useRef(null);

    pocket.useLayoutEffect(() => {
        const width = Number(localStorage.getItem(WIDTH_KEY));

        if (width > 0) {
            panel.current.style.setProperty("--browser-w", `${width}px`);
        }
    }, []);

    const closeConsole = () => {
        setShowConsole(false);
        consoleButton.current?.focus({ preventScroll: true });
    };

    const closeType = () => {
        setTyping(false);
        typeButton.current?.focus({ preventScroll: true });
    };

    const touch = matchMedia("(pointer: coarse)").matches;
    const covering = !beside && !leaving;

    useBack(covering, close);
    useBack(covering && showConsole, closeConsole);
    useBack(covering && typing && touch && steer && open, closeType);

    if (open) {
        wasOpen.current = true;
    }

    // Open the page when the panel shows in a tab in front, and again after it closed (a restart), but not over and over:
    // a page that closes again soon after waits for a tap.
    const waiting = !open && wasOpen.current && Date.now() - opened.current < REOPEN_MS;

    useEffect(() => {
        if (!state || open || !steer || !state.available || !visible || leaving) {
            return;
        }

        if (Date.now() - opened.current < REOPEN_MS) {
            return;
        }

        opened.current = Date.now();
        setProblem(null);
        // The size of a page that has none yet: a phone's, or the panel's.
        const phone = matchMedia("(max-width: 700px)").matches;
        const viewport = phone ? "mobile" : stageRef.current && fitViewport(stageRef.current);

        fittedHere.current = phone ? null : viewport;

        browser
            .control(conversationId, "open", viewport ? { viewport } : {})
            .catch((error) => setProblem(error.message));
    }, [conversationId, open, state?.available, steer, visible, tries, leaving]);

    const retry = () => {
        opened.current = 0;
        wasOpen.current = false;
        setProblem(null);
        retrying.current = state;
        setTries(tries + 1);
    };

    const go = (event) => {
        event.preventDefault();
        const url = (address ?? "").trim();

        if (url === "") {
            return;
        }

        setAddress(null);
        event.currentTarget.querySelector("input")?.blur();
        navigate(pocket, conversationId, url);
    };

    const run = (action, body = {}) =>
        attempt(pocket, () => pocket.use("core:browser").control(conversationId, action, body));
    // A size that is no preset is a fitted (or Pi's own) one.
    const preset = sizes.find((each) => each.id === (state?.preset ?? "fit"));
    const nextPreset = sizes[(sizes.indexOf(preset) + 1) % sizes.length];
    const sizeLabel =
        preset.id === "fit" && state?.viewport?.width && state?.viewport?.height
            ? `${state.viewport.width}×${state.viewport.height}`
            : preset.label;

    const resize = () => {
        const viewport =
            nextPreset.id === "fit"
                ? stageRef.current && fitViewport(stageRef.current)
                : nextPreset.id;

        fittedHere.current = nextPreset.id === "fit" ? viewport : null;

        if (viewport) {
            run("viewport", { viewport });
        }
    };

    // Fitted here, the page follows the panel's size (a dragged edge, a folded sidebar, a resized window) once it
    // settles; not a size Pi or another tab chose since, which reads as "fit" too.
    const fitted = open && steer && !leaving && preset.id === "fit";
    const shown = useRef(state?.viewport);

    shown.current = state?.viewport;

    useEffect(() => {
        const element = stageRef.current;

        if (!fitted || !element) {
            return;
        }

        let timer = 0;
        let size = `${element.clientWidth}×${element.clientHeight}`;
        const observer = new ResizeObserver(() => {
            const now = `${element.clientWidth}×${element.clientHeight}`;

            if (now === size) {
                return;
            }

            size = now;
            clearTimeout(timer);
            timer = setTimeout(() => {
                const viewport = fitViewport(element);
                const { width, height } = shown.current ?? {};
                const mine = fittedHere.current;

                if (
                    viewport &&
                    mine?.width === width &&
                    mine?.height === height &&
                    (viewport.width !== width || viewport.height !== height)
                ) {
                    fittedHere.current = viewport;
                    run("viewport", { viewport });
                }
            }, 300);
        });

        observer.observe(element);

        return () => {
            clearTimeout(timer);
            observer.disconnect();
        };
    }, [fitted, conversationId]);

    const blank = open && (state.url === "" || state.url === "about:blank");
    const why = problem ?? (retrying.current === state ? null : state?.problem);

    let stage;

    if (!state) {
        stage = html`<div class="browser-note"><${Spinner} /></div>`;
    } else if (!state.available) {
        stage = html`<div class="browser-note">
            <${Icon} name="globe" size=${28} />
            <p>
                No browser found on the server. Install Chromium or Chrome (or set
                <code>PI_POCKET_BROWSER</code>), then restart.
            </p>
        </div>`;
    } else if (!open && why) {
        stage = html`<div class="browser-note">
            <p>${why}</p>
            ${steer && html`<button class="button small" onClick=${retry}>Try again</button>`}
        </div>`;
    } else if (!open && !steer) {
        stage = html`<div class="browser-note"><${Start} steer=${false} /></div>`;
    } else if (waiting) {
        stage = html`<div class="browser-note">
            <p>The page closed.</p>
            <button class="button small" onClick=${retry}>Open it again</button>
        </div>`;
    } else if (!open || !frame) {
        stage = html`<div class="browser-note">
            <${Spinner} label="Starting the browser" />
            <span class="muted small">Starting the browser…</span>
        </div>`;
    } else {
        stage = html`<div class="browser-frame">
            <${Screen} pocket=${pocket} frame=${frame} interactive=${steer} send=${send} />
            ${blank && html`<${Start} steer=${steer} />`}
            ${
                state.problem &&
                html`<div class="browser-crashed">
                    <span>${state.problem}</span>
                    ${
                        steer &&
                        html`<button class="button small" onClick=${() => run("reload")}>
                            Reload
                        </button>`
                    }
                </div>`
            }
        </div>`;
    }

    return html`<section
        class=${`browser window ${leaving ? "leaving" : ""}`}
        ref=${panel}
        data-dock=""
        data-part="browser-panel"
        data-state=${leaving ? "closing" : undefined}
        role=${beside ? undefined : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label="Browser"
        tabindex="-1"
        inert=${leaving}
    >
        <${ResizeEdge} pocket=${pocket} />
        <header class="browser-bar">
            ${
                !beside &&
                html`<button
                    class="button small browser-leave"
                    type="button"
                    aria-label="Done: back to the conversation"
                    title=${`Back to the conversation${pocket.keyHint("browser")}`}
                    onClick=${close}
                >
                    Done
                </button>`
            }
            <button
                class="icon-button"
                aria-label="Page back"
                title="Page back"
                disabled=${!steer || !state?.canGoBack}
                onClick=${() => run("back")}
            >
                <${Icon} name="back" size=${18} />
            </button>
            <button
                class="icon-button browser-forward"
                aria-label="Page forward"
                title="Page forward"
                disabled=${!steer || !state?.canGoForward}
                onClick=${() => run("forward")}
            >
                <${Icon} name="chevron" size=${18} />
            </button>
            ${
                state?.loading && open
                    ? html`<button
                          class="icon-button"
                          aria-label="Stop loading"
                          title="Stop"
                          disabled=${!steer}
                          onClick=${() => run("stop")}
                      >
                          <${Icon} name="close" size=${18} />
                      </button>`
                    : html`<button
                          class="icon-button"
                          aria-label="Reload"
                          title="Reload"
                          disabled=${!steer || !open}
                          onClick=${() => run("reload")}
                      >
                          <${Icon} name="reload" size=${18} />
                      </button>`
            }
            <form class="browser-address" onSubmit=${go}>
                ${open && !blank && html`<span class="browser-live" aria-hidden="true"></span>`}
                <input
                    aria-label="Address"
                    value=${address ?? displayUrl(state?.url)}
                    placeholder=${steer ? "Address or localhost:5173" : ""}
                    title=${state?.title || state?.url || ""}
                    readonly=${!steer}
                    autocapitalize="off"
                    autocomplete="off"
                    autocorrect="off"
                    spellcheck="false"
                    enterkeyhint="go"
                    inputmode="url"
                    onFocus=${(event) => {
                        setAddress(event.currentTarget.value);
                        event.currentTarget.select();
                    }}
                    onInput=${(event) => setAddress(event.currentTarget.value)}
                    onBlur=${(event) => {
                        const input = event.currentTarget;

                        setTimeout(() => {
                            if (document.activeElement !== input) {
                                setAddress(null);
                            }
                        }, 150);
                    }}
                    onKeyDown=${(event) => {
                        if (event.key === "Escape") {
                            event.preventDefault();
                            event.currentTarget.blur();
                        }
                    }}
                />
            </form>
            <button
                class="icon-button"
                aria-label=${`Size: ${sizeLabel}. Switch to ${nextPreset.label}`}
                title=${`${sizeLabel} · next: ${nextPreset.label}`}
                disabled=${!steer || !open}
                onClick=${resize}
            >
                <${Icon} name=${preset.icon} size=${18} />
            </button>
            <button
                class=${`icon-button badge-host ${showConsole ? "on" : ""}`}
                ref=${consoleButton}
                aria-label="Console"
                aria-expanded=${String(showConsole)}
                title="Console"
                onClick=${() => setShowConsole(!showConsole)}
                onKeyDown=${showConsole ? dismissOnEscape(closeConsole) : undefined}
            >
                <${Icon} name="terminal" size=${18} />
                ${
                    state?.errors > 0 &&
                    html`<span class="badge err">${state.errors > 99 ? "99+" : state.errors}</span>`
                }
            </button>
            ${
                steer &&
                touch &&
                open &&
                html`<button
                    class=${`icon-button ${typing ? "on" : ""}`}
                    ref=${typeButton}
                    aria-label="Type into the page"
                    aria-expanded=${String(typing)}
                    title="Type into the page"
                    onClick=${() => {
                        setTyping(!typing);

                        // Focused in the tap itself, so the phone's keyboard opens; let go of, so it closes.
                        if (typing) {
                            typeInput.current?.blur();
                        } else {
                            typeInput.current?.focus();
                        }
                    }}
                >
                    <${Icon} name="keyboard" size=${18} />
                </button>`
            }
            ${
                beside &&
                html`<button
                    class="icon-button browser-close"
                    aria-label="Close the browser"
                    title=${`Close the browser${pocket.keyHint("browser")}`}
                    onClick=${close}
                >
                    <${Icon} name="close" size=${18} />
                </button>`
            }
        </header>
        <div class=${`browser-progress ${state?.loading ? "on" : ""}`}></div>
        <div class="browser-stage" ref=${stageRef}>${stage}</div>
        ${
            steer &&
            touch &&
            open &&
            html`<div class="browser-keys">
                <${TypeBar}
                    pocket=${pocket}
                    send=${send}
                    input=${typeInput}
                    shown=${typing}
                    onClose=${closeType}
                />
            </div>`
        }
        ${
            consoleVisible &&
            html`<${ConsolePane}
                pocket=${pocket}
                leaving=${consoleClosing}
                conversationId=${conversationId}
                logs=${state?.logs ?? 0}
                steer=${steer}
                onClose=${closeConsole}
            />`
        }
        ${
            !steer &&
            open &&
            html`<div class="browser-foot muted small">
                ${canSteer ? "View only — the driver controls the browser." : "View only."}
            </div>`
        }
    </section>`;
}
