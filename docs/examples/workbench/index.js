// Workbench's browser module, in 1 file with no imports. The session in front is the app's own, with the one message box.
// The others stand beside it, live and read-only. Under them is a place that other modules can fill: `workbench.panel`.
// On a phone, and wherever Workbench draws nothing of its own, the app shows its own parts.
//
// The window is 1 tree of ordinary elements for each client that can draw it. Where things stand is in the elements;
// looks are in workbench.css. What a client does not have, the tree does without: a stylesheet, a store, a width to
// measure, an edge to drag, points. Pi Pocket Desktop does not give a view several sessions yet, and until then opens
// Workbench in the web app.
export const pocketApi = 2;

const MOST_TABS = 8;
/** The widths that the front session and the side column need, in px. A narrower window shows no column. */
const FRONT = 420;
const SIDE = 300;
/** A window with a column at its right. */
const COLUMN = "M4 5h16v14H4zM14 5v14";
const LIST = "M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2";

const WORDS = {
    waiting: "waits for you",
    failed: "stopped with an error",
    done: "is done",
    limited: "waits for a usage limit",
    working: "is working",
    idle: "",
};

const NONE = { front: null, tabs: [], beside: [], open: true, side: null, panel: null };

// ─── Where things stand, for each client. What the mouse, fingers and themes change is in workbench.css ──────────

const EDGE = "1px solid var(--hair)";
const FILL = { display: "flex", flex: 1, minWidth: 0, minHeight: 0 };
const STACK = { ...FILL, flexDirection: "column" };
const TABS = { display: "flex", flex: "none", alignItems: "stretch", padding: "0 8px" };
const TAB = { display: "flex", flex: "0 1 220px", alignItems: "center", minWidth: 0 };
/** A button with a state and a title that ends in "…". */
const ROW = {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "8px",
    minWidth: 0,
    padding: "0 8px",
};
const TITLE = { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const SIDES = { ...STACK, flex: "none", borderInlineStart: EDGE, background: "var(--bg)" };
const PANE = { ...FILL, flex: "1 1 0" };
const PANELS = { ...STACK, flex: "0 1 auto", minHeight: "120px" };
const SCROLL = { minHeight: 0, overflowY: "auto", padding: "4px 8px 16px" };
/** A state's color and shape. What a client cannot draw, such as a turned square, only its stylesheet says. */
const MARKS = {
    waiting: { background: "var(--warn)" },
    failed: { background: "var(--err)" },
    done: { background: "var(--ok)", borderRadius: "4px" },
    working: { border: "2px solid var(--accent)", borderRadius: "4px" },
    limited: { border: "2px solid var(--accent)", borderRadius: "4px" },
};

// ─── The bench: which sessions have a tab, and which stand beside the one in front. No drawing here ───────────────

/** Keeps the newest tabs, each one that shows, and the one that the person just left. */
function few(bench, left) {
    const used = [bench.front, left, ...bench.beside];
    const spare = bench.tabs.filter((id) => !used.includes(id));
    const gone = new Set(spare.slice(0, Math.max(0, bench.tabs.length - MOST_TABS)));

    return gone.size === 0 ? bench : { ...bench, tabs: bench.tabs.filter((id) => !gone.has(id)) };
}

const withTab = (tabs, id) => (tabs.includes(id) ? tabs : [...tabs, id]);

/** A session comes to the front. One that stood beside changes places with the one that was there. */
export function toFront(bench, id) {
    if (id === null || id === bench.front) {
        return bench;
    }

    const beside = bench.beside
        .map((each) => (each === id ? bench.front : each))
        .filter((each) => each !== null);

    return few({ ...bench, front: id, tabs: withTab(bench.tabs, id), beside }, bench.front);
}

/** Puts a session beside the one in front, or takes it away. Past `most`, the one that is there longest goes. */
export function toggleBeside(bench, id, most) {
    if (id === bench.front) {
        return bench;
    }

    const beside = bench.beside.includes(id)
        ? bench.beside.filter((each) => each !== id)
        : [...bench.beside, id].slice(-most);

    return few({ ...bench, tabs: withTab(bench.tabs, id), beside });
}

/** Takes a tab away. `next` is the session to open when it was the one in front. */
export function closeTab(bench, id) {
    const at = bench.tabs.indexOf(id);
    const tabs = bench.tabs.filter((each) => each !== id);
    const beside = bench.beside.filter((each) => each !== id);

    return id === bench.front
        ? { bench: { ...bench, tabs, beside, front: null }, next: tabs[at] ?? tabs.at(-1) ?? null }
        : { bench: { ...bench, tabs, beside }, next: null };
}

export default function setup(pocket) {
    // An app from before points and personal preferences: nothing to add, and nothing to break.
    if (typeof pocket.contribute !== "function" || typeof pocket.preferences !== "function") {
        return;
    }

    const { html, Icon, useEffect, useLayoutEffect, useRef, useState } = pocket;
    /** Forms, the Files bar and the cards of Pi's steps need the browser's own elements. */
    const browser = pocket.host?.runtime !== "desktop";

    pocket.style?.("workbench.css");

    // ─── What this client keeps, and what the person chose ───────────────────

    const key = "x.workbench.bench";

    /** The browser's store. A client that keeps nothing after its window has the window's. Reading either can throw. */
    const store = () => globalThis.localStorage ?? globalThis.sessionStorage;

    function kept() {
        const ids = (list) => (Array.isArray(list) ? list.filter(Number.isSafeInteger) : []);

        try {
            const bench = JSON.parse(store().getItem(key)) ?? {};

            return { ...NONE, ...bench, tabs: ids(bench.tabs), beside: ids(bench.beside) };
        } catch {
            return NONE;
        }
    }

    let state = { bench: kept(), beside: 2, list: false };
    /** This window has room for a session beside. Else, "Open beside" opens the session itself. */
    let shows = false;
    const listeners = new Set();
    const briefs = new Set();

    function change(some) {
        const { bench } = state;

        state = { ...state, ...some };

        if (state.bench !== bench) {
            try {
                store().setItem(key, JSON.stringify(state.bench));
            } catch {
                // The store is full, off, or not there: the bench stays as it is until the page goes.
            }
        }

        for (const listener of listeners) {
            listener(state);
        }
    }

    const turn = (step) => change({ bench: step(state.bench) });

    function useBench() {
        const [current, setCurrent] = useState(state);

        useLayoutEffect(() => {
            setCurrent(state);
            listeners.add(setCurrent);

            return () => listeners.delete(setCurrent);
        }, []);

        return current;
    }

    const read = () =>
        pocket.preferences().then(
            ({ values }) => change({ beside: values.beside ?? 2, list: values.list === true }),
            () => {
                // Offline, or signed out: what shows now stays.
            },
        );

    function besideFront(id, open = pocket.openConversation) {
        if (shows) {
            turn((bench) => ({ ...toggleBeside(bench, id, state.beside), open: true }));
        } else {
            open?.(id);
        }
    }

    // ─── Pieces ──────────────────────────────────────────────────────────────

    /** A state is a shape first, then a color. */
    function Mark({ session }) {
        const state = session.needsYou === "ask" ? "waiting" : session.state;

        return html`<span
            class="workbench-mark"
            data-state=${state}
            aria-hidden=${true}
            style=${{ flex: "none", width: "8px", height: "8px", ...MARKS[state] }}
        />`;
    }

    const said = (session) => WORDS[session.needsYou === "ask" ? "waiting" : session.state] ?? "";

    /** `beside` puts it at the side, or takes it away. Without it, this client cannot draw the session there. */
    function Tab({ session, front, standsBeside, open, beside, close }) {
        const words = [session.title, said(session)].filter(Boolean).join(" ");

        return html`<div
            class="workbench-tab"
            data-place=${front ? "front" : standsBeside ? "beside" : ""}
            style=${TAB}
        >
            <button
                type="button"
                class="workbench-name"
                aria-current=${front ? "page" : undefined}
                aria-label=${words}
                title=${words}
                style=${{ ...ROW, flex: 1, alignSelf: "stretch" }}
                onClick=${open}
            >
                ${said(session) !== "" && html`<${Mark} session=${session} />`}
                <span style=${TITLE}>${session.title}</span>
            </button>
            ${
                beside &&
                html`<button
                    type="button"
                    class="workbench-tool"
                    aria-pressed=${standsBeside}
                    aria-label=${`Show ${session.title} beside`}
                    title=${standsBeside ? "Take it from the side" : "Open beside"}
                    onClick=${beside}
                >
                    <${Icon} name="sidebar" path=${COLUMN} size=${14} />
                </button>`
            }
            ${
                close &&
                html`<button
                    type="button"
                    class="workbench-tool"
                    aria-label=${`Close the tab of ${session.title}`}
                    title="Close the tab"
                    onClick=${close}
                >
                    <${Icon} name="close" size=${14} />
                </button>`
            }
        </div>`;
    }

    /** Nothing stands beside yet: the sessions that could, the latest first. */
    function Choose({ sessions, beside }) {
        return html`<section
            class="workbench-choose"
            aria-label="Open a session beside"
            style=${{ padding: "14px 8px" }}
        >
            <h2 style=${{ padding: "0 8px" }}>Open beside</h2>
            ${sessions.map(
                (session) =>
                    html`<button
                        type="button"
                        class="workbench-row"
                        key=${session.id}
                        style=${{ ...ROW, width: "100%" }}
                        onClick=${() => beside(session.id)}
                    >
                        <${Mark} session=${session} />
                        <span style=${TITLE}>${session.title}</span>
                    </button>`,
            )}
        </section>`;
    }

    // ─── The point: what stands under the sessions at the side ───────────────

    const panel = pocket.definePoint?.("panel", {
        mode: "list",
        title: "Workbench panel",
        validate: ({ draws }) => draws || "a panel needs a component",
    });

    /** One panel at a time, each under its title. A panel gets `model` { front, sessions } and `actions` { open, beside }. */
    function Panels({ panels, model, actions, chosen, panes, first }) {
        const shown = panels.find(({ id }) => id === chosen) ?? panels[0];

        return html`<section
            class="workbench-panel"
            aria-label=${shown.title}
            style=${{
                ...PANELS,
                borderTop: first ? undefined : EDGE,
                maxHeight: panes ? "50%" : "none",
            }}
        >
            <header style=${{ display: "flex", flex: "none", gap: "4px", padding: "8px 8px 0" }}>
                ${panels.map(
                    ({ id, title }) =>
                        html`<button
                            type="button"
                            key=${id}
                            aria-pressed=${id === shown.id}
                            style=${{ padding: "4px 8px" }}
                            onClick=${() => turn((bench) => ({ ...bench, panel: id }))}
                        >
                            ${title}
                        </button>`,
                )}
            </header>
            <div class="workbench-scroll" style=${SCROLL}>
                <${shown.Component} key=${shown.id} model=${model} actions=${actions} />
            </div>
        </section>`;
    }

    // ─── The brief of a session ──────────────────────────────────────────────

    function Brief({ id }) {
        const [brief, setBrief] = useState(null);
        const [error, setError] = useState(null);
        /** The goal as the person writes it. The app draws again when any session changes: the words must stay. */
        const [goal, setGoal] = useState(null);

        useEffect(() => {
            const stop = new AbortController();

            const load = () =>
                pocket.api(`briefs/${id}`, undefined, { signal: stop.signal }).then(
                    (next) => {
                        setBrief(next);
                        setError(null);
                    },
                    (failure) => !stop.signal.aborted && setError(failure.message),
                );

            setBrief(null);
            void load();
            const quiet = pocket.on("brief", (event) => event.id === id && load());

            return () => {
                stop.abort();
                quiet();
            };
        }, [id]);

        const save = (some) =>
            pocket.api(`briefs/${id}`, some, { method: "PATCH" }).then(
                (next) => {
                    setBrief(next);
                    // Saved, and nothing newer is in the field: it shows the saved words again.
                    setGoal((now) => (now === some.goal ? null : now));
                },
                (failure) => pocket.notify("error", failure.message),
            );

        const add = (event) => {
            event.preventDefault();
            const field = event.currentTarget.elements.point;

            void save({ add: field.value });
            field.value = "";
        };

        if (error) {
            return html`<div class="error-box">${error}</div>`;
        }

        if (brief === null) {
            return html`<${pocket.Loader} />`;
        }

        return html`<div class="workbench-brief">
            <textarea
                rows="2"
                maxlength="500"
                aria-label="Goal"
                placeholder="What is this session for?"
                value=${goal ?? brief.goal}
                onInput=${(event) => setGoal(event.currentTarget.value)}
                onChange=${(event) => save({ goal: event.currentTarget.value })}
            ></textarea>
            ${brief.points.map(
                ({ id: point, text, done }) =>
                    html`<div class="workbench-point" key=${point}>
                        <label>
                            <input
                                type="checkbox"
                                checked=${done}
                                onChange=${(event) =>
                                    save({ point, done: event.currentTarget.checked })}
                            />
                            <span>${text}</span>
                        </label>
                        <button
                            type="button"
                            class="workbench-tool"
                            aria-label=${`Remove ${text}`}
                            title="Remove"
                            onClick=${() => save({ remove: point })}
                        >
                            <${Icon} name="close" size=${14} />
                        </button>
                    </div>`,
            )}
            <form onSubmit=${add}>
                <input
                    name="point"
                    maxlength="500"
                    autocomplete="off"
                    aria-label="Add to what done means"
                    placeholder="Done when…"
                />
            </form>
        </div>`;
    }

    if (browser && panel) {
        pocket.contribute(panel.id, {
            id: "brief",
            title: "Brief",
            component: ({ model }) => html`<${Brief} key=${model.front} id=${model.front} />`,
        });
    }

    /** Where the bench has no column, such as on a phone, the brief is a panel of the app. */
    let place = null;

    function setPlace(on) {
        if (!browser) {
            return;
        }

        if (!on) {
            place?.remove();
            place = null;
        } else {
            place ??= pocket.panel({
                id: "brief",
                title: "Brief",
                iconPath: LIST,
                component: () => {
                    const id = pocket.conversationId();

                    return id !== null && html`<${Brief} key=${id} id=${id} />`;
                },
            });
        }
    }

    setPlace(true);

    // ─── The window ──────────────────────────────────────────────────────────

    const measures = typeof ResizeObserver === "function";

    /**
     * How wide the split is, as it changes. 0 until it is known: then nothing is mounted only to go again. Null where
     * this client cannot measure: then the app's own word, `model.wide`, is enough.
     */
    function useWidth(box, on) {
        const [width, setWidth] = useState(measures ? 0 : null);

        useLayoutEffect(() => {
            if (!on || !measures) {
                return undefined;
            }

            const measure = () => setWidth(Math.round(box.current.getBoundingClientRect().width));
            const watch = new ResizeObserver(measure);

            measure();
            watch.observe(box.current);

            return () => watch.disconnect();
        }, [on]);

        return width;
    }

    /**
     * Between the front session and the side: drag it, or use the arrow keys. A double click puts it back. The drag sets
     * the column's basis, which goes when the drag ends: the width itself is always the one that the bench draws.
     */
    function Grip({ box, column, width, side }) {
        const most = width - FRONT;
        const fit = (each) => Math.round(Math.min(most, Math.max(SIDE, each)));
        const set = (each) => turn((bench) => ({ ...bench, side: each }));

        const onKeyDown = (event) => {
            const step = { ArrowLeft: 24, ArrowRight: -24 }[event.key];

            if (step) {
                event.preventDefault();
                set(fit(side + step));
            }
        };

        return html`<div
            class="workbench-grip"
            role="separator"
            tabindex="0"
            aria-orientation="vertical"
            aria-label="Width of the side"
            aria-valuemin=${SIDE}
            aria-valuemax=${most}
            aria-valuenow=${side}
            onKeyDown=${onKeyDown}
            onDblClick=${() => set(null)}
            onPointerDown=${(event) =>
                pocket.dragWidth(event, {
                    element: column.current,
                    property: "flex-basis",
                    widthAt: ({ clientX }) =>
                        fit(box.current.getBoundingClientRect().right - clientX),
                    done: set,
                })}
        />`;
    }

    function Bench({ model, actions, parts }) {
        const { bench, beside: most } = useBench();
        const panels = (panel && pocket.usePoint(panel.id)) ?? [];
        const box = useRef(null);
        const column = useRef(null);
        const { conversationId: front } = model;
        const inSession = model.route === "session" && front !== null;
        const width = useWidth(box, inSession);

        // The app opened another session: from a tab, the list, a link, or a key.
        useLayoutEffect(() => {
            if (inSession) {
                turn((current) => toFront(current, front));
            }
        }, [inSession, front]);

        // The store has only ids: what shows is what the app lets this person see now.
        const sessions = model.panes ?? [];
        const find = (id) =>
            sessions.find((each) => each.id === id && (!each.archived || id === front));
        const draws = (id) => id !== front && parts[`pane:${id}`] !== undefined;
        const tabs = withTab(bench.tabs, front).map(find).filter(Boolean);
        const fits = inSession && (width === null || width >= FRONT + SIDE);
        const beside = bench.beside.filter(draws).map(find).filter(Boolean).slice(0, most);
        const others = sessions
            .filter(({ id, archived, parentId }) => draws(id) && !archived && parentId === null)
            .slice(0, 5);
        // A client that draws no panel and no other session has no side, and no button for one.
        const useful = panels.length + beside.length + others.length > 0;
        // Without tabs there is no button to open the side again.
        const room = fits && useful && (bench.open || tabs.length === 0);
        const side =
            width !== null &&
            Math.round(Math.min(width - FRONT, Math.max(SIDE, bench.side ?? width * 0.4)));

        useLayoutEffect(() => {
            shows = fits;

            return () => {
                shows = false;
            };
        }, [fits]);

        useLayoutEffect(() => {
            setPlace(!room);

            return () => setPlace(true);
        }, [room]);

        const putBeside = (id) => besideFront(id, actions.open);

        const close = (id) => {
            const seen = { ...state.bench, tabs: tabs.map((each) => each.id) };
            const { next } = closeTab(seen, id);

            change({ bench: closeTab(state.bench, id).bench });

            if (next !== null) {
                actions.open(next);
            }
        };

        // Main is always at this place in the tree: the conversation keeps its scroll and its draft.
        return html`<div class="workbench" style=${STACK}>
            ${
                inSession &&
                tabs.length > 0 &&
                html`<nav
                    class="workbench-tabs"
                    key="tabs"
                    aria-label="Open sessions"
                    style=${{ ...TABS, borderBottom: EDGE }}
                >
                    ${tabs.map(
                        (session) =>
                            html`<${Tab}
                                key=${session.id}
                                session=${session}
                                front=${session.id === front}
                                standsBeside=${beside.includes(session)}
                                open=${() => actions.open(session.id)}
                                beside=${draws(session.id) && (() => putBeside(session.id))}
                                close=${tabs.length > 1 && (() => close(session.id))}
                            />`,
                    )}
                    <div key="space" style=${{ flex: 1 }}></div>
                    ${
                        useful &&
                        html`<button
                            type="button"
                            key="toggle"
                            class="workbench-tool"
                            aria-pressed=${bench.open}
                            aria-label="Show the side"
                            title=${bench.open ? "Hide the side" : "Show the side"}
                            style=${{ alignSelf: "center" }}
                            onClick=${() => turn((each) => ({ ...each, open: !each.open }))}
                        >
                            <${Icon} name="sidebar" path=${COLUMN} size=${16} />
                        </button>`
                    }
                </nav>`
            }
            <div class="workbench-split" key="split" ref=${box} style=${FILL}>
                <div class="workbench-front" key="front" style=${FILL}><${parts.Main} /></div>
                ${
                    room &&
                    width !== null &&
                    html`<${Grip}
                        key="grip"
                        box=${box}
                        column=${column}
                        width=${width}
                        side=${side}
                    />`
                }
                ${
                    room &&
                    html`<aside
                        class="workbench-side"
                        key="side"
                        ref=${column}
                        aria-label="Beside"
                        style=${{
                            ...SIDES,
                            width: width === null ? "40%" : `${side}px`,
                            minWidth: `${SIDE}px`,
                        }}
                    >
                        ${beside.map(
                            ({ id, title }, at) =>
                                html`<section
                                    class="workbench-pane"
                                    key=${id}
                                    aria-label=${title}
                                    style=${{ ...PANE, borderTop: at > 0 ? EDGE : undefined }}
                                >
                                    <${parts[`pane:${id}`]} />
                                </section>`,
                        )}
                        ${
                            beside.length === 0 &&
                            others.length > 0 &&
                            html`<${Choose} key="choose" sessions=${others} beside=${putBeside} />`
                        }
                        ${
                            panels.length > 0 &&
                            html`<${Panels}
                                key="panels"
                                panels=${panels}
                                model=${{ front, sessions }}
                                actions=${{ open: actions.open, beside: putBeside }}
                                chosen=${bench.panel}
                                panes=${beside.length > 0}
                                first=${beside.length + others.length === 0}
                            />`
                        }
                    </aside>`
                }
            </div>
        </div>`;
    }

    function Workspace({ model, actions, parts, BuiltIn }) {
        const { list } = useBench();

        // A phone shows one thing at a time already.
        if (!model.wide) {
            return html`<${BuiltIn} />`;
        }

        // In a session the tabs do the list's work. Sessions in the rail, and Ctrl/⌘+B, still open it over the window.
        return [
            html`<${parts.Navigation} key="navigation" />`,
            (list || model.route !== "session") && html`<${parts.Sessions} key="list" />`,
            html`<${Bench} key="bench" model=${model} actions=${actions} parts=${parts} />`,
            html`<${parts.Panel} key="panel" />`,
        ];
    }

    pocket.contribute("workspace", {
        id: "bench",
        title: "Workbench",
        data: { panes: true },
        component: Workspace,
    });

    // ─── Small pieces in other places of the app ─────────────────────────────

    /** Home: the way back to the sessions as they stood, over the app's own welcome. */
    function Welcome({ model, actions, BuiltIn }) {
        const { bench } = useBench();
        const [first, ...rest] = [bench.front, ...bench.beside]
            .map((id) => model.sessions.find((each) => each.id === id && !each.archived))
            .filter(Boolean);

        return [
            first &&
                html`<button
                    type="button"
                    class="workbench-resume"
                    key="resume"
                    onClick=${() => actions.open(first.id)}
                >
                    <span>Back to <strong>${first.title}</strong></span>
                    ${rest.length > 0 && html`<span class="muted">with ${rest.length} beside</span>`}
                </button>`,
            html`<${BuiltIn} key="welcome" />`,
        ];
    }

    pocket.contribute("pocket-home.welcome", {
        id: "resume",
        title: "Back to the workbench",
        component: Welcome,
    });

    void read();
    pocket.onPreferences(read);

    if (!browser) {
        return;
    }

    pocket.contribute("pocket-files.action", {
        id: "check",
        title: "Add to the brief",
        data: { iconPath: LIST },
        async run({ file }) {
            await pocket.api(
                `briefs/${pocket.conversationId()}`,
                { add: `${file.display} is right` },
                { method: "PATCH" },
            );
            pocket.notify("info", "Added to the brief.");
        },
    });

    pocket.sessionAction({
        id: "beside",
        label: "Open beside",
        iconPath: COLUMN,
        row: true,
        run: ([id]) => besideFront(id),
    });

    pocket.toolCall({
        tool: "workbench_brief",
        icon: "check",
        label: () => "read the brief",
        summary: () => ({ verb: "read the brief" }),
        outcome: ({ details }) =>
            details?.points?.length
                ? `${details.points.filter(({ done }) => done).length} of ${details.points.length} done`
                : undefined,
        component: ({ call, BuiltIn }) =>
            Array.isArray(call.details?.points) && call.details.points.length > 0
                ? html`<div class="workbench-brief">
                      ${call.details.goal && html`<p>${call.details.goal}</p>`}
                      <ul>
                          ${call.details.points.map(
                              ({ id, text, done }) =>
                                  html`<li key=${id} data-done=${done}>
                                      ${text}${done && html` <span class="muted">done</span>`}
                                  </li>`,
                          )}
                      </ul>
                  </div>`
                : html`<${BuiltIn} />`,
    });

    // ─── Pi's steps: a command and an edit are 1 line each, also in earlier history ──

    const SIGNS = { bash: "$", edit: "±" };

    /** The words, the output, and the diff are the app's own parts: this module never gets them. */
    function Step({ model, actions, parts }) {
        const { tool, state: how, open, changes, compact } = model;

        return html`<div class="workbench-step" data-state=${how}>
            ${
                !compact &&
                html`<button
                    type="button"
                    class="workbench-line"
                    aria-expanded=${open}
                    onClick=${actions.toggle}
                >
                    <b aria-hidden="true">${SIGNS[tool]}</b>
                    <span class="workbench-sr"><${parts.Label} /></span>
                    <span class="workbench-what"><${parts.Subject} /></span>
                    ${
                        changes
                            ? html`<small>+${changes.added} −${changes.removed}</small>`
                            : parts.Outcome && html`<small><${parts.Outcome} /></small>`
                    }
                </button>`
            }
            ${parts.Beside && html`<${parts.Beside} />`}
            ${parts.Extras && html`<${parts.Extras} />`}
            ${open && parts.Body && html`<${parts.Body} />`}
        </div>`;
    }

    pocket.contribute("pocket-transcript.tool", {
        id: "step",
        title: "Workbench step",
        key: Object.keys(SIGNS),
        component: Step,
    });

    /** Under a command that failed: what must be true before the work is done. */
    pocket.contribute("pocket-transcript.step-extra", {
        id: "must-pass",
        title: "Add to the brief",
        key: "bash",
        component: ({ model }) =>
            model.state === "error" &&
            html`<button
                type="button"
                class="button small"
                style=${{ alignSelf: "flex-start" }}
                onClick=${() =>
                    pocket
                        .api(
                            `briefs/${model.conversationId}`,
                            { add: "The command that failed passes" },
                            { method: "PATCH" },
                        )
                        .then(
                            () => pocket.notify("info", "Added to the brief."),
                            (failure) => pocket.notify("error", failure.message),
                        )}
            >
                Must pass
            </button>`,
    });

    /** For other modules: which sessions stand where, and a way to put one beside. Ask for it with `use` each time. */
    pocket.provide({
        get: () => {
            const { front, tabs, beside } = state.bench;

            return Object.freeze({ front, tabs: [...tabs], beside: [...beside], shows });
        },
        beside: besideFront,
        onBrief(run) {
            briefs.add(run);

            return () => briefs.delete(run);
        },
    });

    pocket.on("brief", ({ id }) => {
        for (const run of briefs) {
            run(id);
        }
    });
}
