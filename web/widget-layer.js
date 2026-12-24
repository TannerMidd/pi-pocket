// The one layer that owns every open widget, over the app and outside its sessions (docs/plans/widgets-anywhere.md).
// A page in a frame starts again when its element moves in the document, so the layer never moves one: a place only
// changes the rectangle that the widget covers. The app's layout makes room with an empty slot (`WidgetSlots`).
import { render } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { canSteer, api, openSheet, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { html, Icon } from "./ui.js";
import { attachWidget } from "./widget-bridge.js";
import { watchWidget } from "./widget-live.js";
import {
    anchor,
    dockAt,
    dockRects,
    DOCKS,
    dockSize,
    docksThatFit,
    FLOAT,
    floatRect,
    readShort,
    resizeRect,
    snapRect,
    timeLeft,
} from "./widget-places.js";
import {
    activeIn,
    changeWidget,
    closeWidget,
    foldWidget,
    keepWidgetMemory,
    placeWidget,
    raiseWidget,
    sizeDock,
    widgetMemory,
    widgetOf,
    widgets,
} from "./widget-target.js";

const PHONE = matchMedia("(max-width: 699px), (pointer: coarse) and (max-height: 500px)");
const NAMES = {
    left: "Left",
    right: "Right",
    bottom: "Bottom",
    sidebar: "Sidebar",
    float: "Float",
    window: "Own window",
};
const SAID = {
    left: "docked at the left",
    right: "docked at the right",
    bottom: "docked at the bottom",
    sidebar: "docked in the sidebar",
    float: "floating",
    window: "in its own window",
};
/** Little pictures of the app with the place filled in. */
const PICTURES = {
    left: ["M4 5h16v14H4z", "M4 5h5v14H4z"],
    right: ["M4 5h16v14H4z", "M15 5h5v14h-5z"],
    bottom: ["M4 5h16v14H4z", "M4 14h16v5H4z"],
    sidebar: ["M4 5h16v14H4zM9 5v14", "M4 13h5v6H4z"],
    float: ["M4 5h16v14H4z", "M11 10h6v6h-6z"],
    window: ["M10 6H4v13h13v-6", "M13 4h7v7h-7z"],
};

/** What each open widget says of itself now (its title, its short value, whether it is connected). Not kept. */
const said = new Map();
/** The detached windows open now, by widget. */
const windows = new Map();
/** The phone's one open sheet. */
let sheetId = null;
let dragging = null;

const redraw = () => store.set({});
const still = () => motionLevel() === "reduced";

function say(id, patch) {
    said.set(id, { ...said.get(id), ...patch });
    redraw();
}

const nameOf = (id) => said.get(id)?.title || said.get(id)?.name || "Widget";

// ─── Where things are ────────────────────────────────────────────────────────────

const boxOf = (element) => {
    const box = element?.getBoundingClientRect();

    return box && box.width > 0 ? { x: box.left, y: box.top, w: box.width, h: box.height } : null;
};

/** The room that docks share: the app right of its sidebar, and the session list. */
function rooms() {
    const layout = boxOf(document.querySelector(".layout")) ?? {
        x: 0,
        y: 0,
        w: innerWidth,
        h: innerHeight,
    };
    const style = getComputedStyle(document.querySelector(".layout") ?? document.body);
    const pad = (side) => parseFloat(style[`padding${side}`]) || 0;
    const gap = parseFloat(style.columnGap) || 0;
    const side = boxOf(document.querySelector(".layout > .sidebar"));
    const x = side ? side.x + side.w + gap : layout.x + pad("Left");
    const main = {
        x,
        y: layout.y + pad("Top"),
        w: layout.x + layout.w - pad("Right") - x,
        h: layout.h - pad("Top") - pad("Bottom"),
    };
    const folded = document.documentElement.dataset.rail === "on";
    const list = folded
        ? null
        : boxOf(document.querySelector(".sidebar-clip > :is(.sessions, .sheet-host)"));
    const panel = document.querySelector(".layout:is(.filing, .browsing, .paneling)") ? 320 : 0;

    return {
        main,
        // The list's own height changes with the slot under it: use the sidebar's.
        list: list && side ? { ...list, y: side.y, h: side.h } : null,
        panel,
        gap,
        area: { x: 0, y: 0, w: innerWidth, h: innerHeight },
    };
}

/** What shows where: each widget's place now, which is a pill where its dock has no room. */
function shownNow(layout) {
    if (PHONE.matches) {
        return { docks: new Set(), place: (each) => (each.id === sheetId ? "sheet" : "pill") };
    }

    // The room of a widget that someone drags away goes back to the app at once.
    const wanted = new Set(
        layout.widgets
            .filter((each) => !each.folded && each.id !== dragging?.id)
            .map((each) =>
                each.place === "window" && !windows.has(each.id) ? each.back : each.place,
            ),
    );
    const docks = docksThatFit(layout, wanted, rooms());

    return {
        docks,
        place(each) {
            if (each.place === "window" && windows.has(each.id)) {
                return "window";
            }

            // Its window went with a reload: a browser opens one only for a click.
            const place = each.place === "window" ? each.back : each.place;

            return each.folded || (DOCKS.includes(place) && !docks.has(place)) ? "pill" : place;
        },
    };
}

/** The room that a dock at a side takes in the app's layout: an empty element, which the widget covers. */
export function WidgetSlot({ dock }) {
    const layout = widgets();

    return layout.widgets.length > 0 && shownNow(layout).docks.has(dock)
        ? html`<div class="widget-slot" data-dock=${dock}></div>`
        : null;
}

/** Publish the docks' sizes, for the slots and for the room that the bottom and the sidebar docks take (widgets.css). */
function publishDocks(layout) {
    const root = document.documentElement;
    const { docks } = layout.widgets.length > 0 ? shownNow(layout) : { docks: new Set() };
    const { main, list } = rooms();
    const room = { left: main.w, right: main.w, bottom: main.h, sidebar: list?.h ?? 0 };

    for (const dock of DOCKS) {
        if (docks.has(dock)) {
            root.style.setProperty(`--dock-${dock}`, `${dockSize(layout, dock, room[dock])}px`);
        } else {
            root.style.removeProperty(`--dock-${dock}`);
        }
    }

    const shown = [...docks].join(" ");

    if ((root.dataset.docks ?? "") !== shown) {
        root.dataset.docks = shown;
    }
}

// ─── The page ────────────────────────────────────────────────────────────────────

/** The sessions a message can go to, and the one on the screen when the widget asked. */
function ConfirmSend({ message, online }) {
    const [session, setSession] = useState(message.session ?? "");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const sessions = store.state.sessions.filter((each) => !each.archived && !each.parentId);

    const confirm = async () => {
        setBusy(true);

        try {
            await message.confirm(Number(session));
        } catch (reason) {
            setError(reason.message);
            setBusy(false);
        }
    };

    return html`<section class="widget-review" aria-label="Review widget message" aria-live="polite">
        <label class="widget-to">
            <span>Send to</span>
            <select value=${session} onChange=${(event) => setSession(event.target.value)}>
                <option value="" disabled>Choose a session</option>
                ${sessions.map((each) => html`<option key=${each.id} value=${each.id}>${each.title || `Session ${each.id}`}</option>`)}
            </select>
        </label>
        <pre dir="ltr" tabindex="0">${message.json}</pre>
        ${error && html`<p role="alert" class="warn">${error}</p>`}
        <div class="widget-row">
            <button class="button grow" disabled=${busy} onClick=${message.cancel}>Cancel</button>
            <button class="button primary" disabled=${busy || !online || session === ""} onClick=${confirm}>
                ${busy ? "Sending…" : "Send"}
            </button>
        </div>
    </section>`;
}

/** One widget's page and its connection. It lives as long as the widget is open in this window, wherever it is. */
function Page({ id, version, view, attempt }) {
    const box = useRef(null);
    const bridge = useRef(null);
    const live = useRef(null);
    const [state, setState] = useState({ online: false, people: [] });
    const [message, setMessage] = useState(null);
    const [error, setError] = useState("");
    const thing = state.detail?.thing;
    const shown = version ?? thing?.newestVersion;
    const ready = Boolean(state.snapshot && shown);

    useLayoutEffect(
        () =>
            watchWidget(id, (next) => {
                live.current = next;
                setState(next);
                say(id, {
                    name: next.detail?.thing.name,
                    online: next.online,
                    detail: next.detail,
                });

                if (next.error === "Widget deleted or access removed.") {
                    closeWidget(id);
                }
            }),
        [id, attempt],
    );

    // The frame is made here and not by Preact: nothing that draws again can take it out of the page.
    useLayoutEffect(() => {
        if (!ready) {
            return;
        }

        const request = new AbortController();

        setError("");
        api(`things/${id}/frame`, { version: shown }, { signal: request.signal })
            .then((data) => {
                const url = new URL(data.url, location.origin);

                if (
                    request.signal.aborted ||
                    url.origin !== location.origin ||
                    url.pathname !== `/widget/frame/${id}/${shown}`
                ) {
                    return;
                }

                const frame = box.current.ownerDocument.createElement("iframe");

                frame.className = "widget-frame";
                frame.title = nameOf(id);
                frame.setAttribute("sandbox", "allow-scripts allow-modals");
                frame.referrerPolicy = "no-referrer";
                frame.src = url.href;
                box.current.append(frame);
                bridge.current = attachWidget(frame, {
                    id,
                    version: shown,
                    url: url.href,
                    kept: widgetMemory(id),
                    current: () => widgetOf(id) !== undefined,
                    report: () => {},
                    review: (next) =>
                        setMessage(
                            next && { ...next, session: canSteer() && store.state.conversationId },
                        ),
                    loaded: () => frame.setAttribute("data-ready", ""),
                    failed: setError,
                    title: (text) => say(id, { title: text }),
                    short: (value) => say(id, { short: readShort(value) }),
                    memory: (json) => keepWidgetMemory(id, json),
                    key: (name) => (name === "Escape" ? focusBar(id) : nextWidget(id)),
                });
                bridge.current.show(view);
                bridge.current.update(live.current);
            })
            .catch((reason) => !request.signal.aborted && setError(reason.message));

        const holder = box.current;

        return () => {
            request.abort();
            bridge.current?.dispose();
            bridge.current = null;
            holder.replaceChildren();
        };
    }, [id, shown, ready, attempt]);
    useLayoutEffect(() => bridge.current?.update(state), [state]);
    useLayoutEffect(
        () => bridge.current?.show(view),
        [view.place, view.width, view.height, view.visible],
    );

    return html`<div class="widget-page">
        <div class="widget-hold" ref=${box}></div>
        ${error && html`<p class="widget-error" role="alert">${error}</p>`}
        ${message && html`<${ConfirmSend} message=${message} online=${state.online} />`}
    </div>`;
}

// ─── The detached window ─────────────────────────────────────────────────────────

/** Copy the look of the app into a window of ours: its style sheets, its colours, and what the theme set on the root. */
function dress(win) {
    const { documentElement: root, head } = document;
    const page = win.document;

    page.head.replaceChildren(
        ...[...head.querySelectorAll('style, link[rel="stylesheet"]')].map((each) =>
            page.importNode(each, true),
        ),
    );

    for (const { name, value } of root.attributes) {
        page.documentElement.setAttribute(name, value);
    }

    page.body.className = "widget-window";
}

/** Give a widget a real window. In a click only: browsers refuse it at another time. */
async function detach(id) {
    const old = widgetOf(id);
    const w = Math.round(old.window?.w ?? old.float?.w ?? FLOAT.w);
    const h = Math.round(old.window?.h ?? old.float?.h ?? FLOAT.h);
    const pip = window.documentPictureInPicture;
    let win = null;

    // The browser has one window that stays on top. A second widget must not take it from the first.
    if (pip && !pip.window) {
        win = await pip.requestWindow({ width: w, height: h }).catch(() => null);
    }

    win ??= window.open("", `pocket-widget-${id}`, `popup,width=${w},height=${h}`);

    if (!win) {
        store.set({});

        return;
    }

    dress(win);
    win.document.title = nameOf(id);
    windows.set(id, win);
    win.addEventListener("pagehide", () => {
        if (windows.get(id) === win) {
            windows.delete(id);

            const now = widgetOf(id);

            if (now?.place === "window") {
                changeWidget(id, {
                    place: now.back,
                    window: { ...now.window, w: win.innerWidth, h: win.innerHeight },
                });
            }
        }
    });
    changeWidget(id, { place: "window", folded: false });
}

function Detached({ id, version, win, attempt }) {
    useLayoutEffect(() => {
        const host = win.document.body;

        const draw = () =>
            render(
                html`<${Page}
                    id=${id}
                    version=${version}
                    attempt=${attempt}
                    view=${{ place: "window", width: win.innerWidth, height: win.innerHeight, visible: !win.document.hidden }}
                />`,
                host,
            );

        draw();
        win.addEventListener("resize", draw);
        win.document.addEventListener("visibilitychange", draw);

        return () => {
            win.removeEventListener("resize", draw);
            win.document.removeEventListener("visibilitychange", draw);
        };
    }, [id, version, win, attempt]);
    // Sign-out, or the widget goes: no window stays.
    useLayoutEffect(
        () => () => {
            render(null, win.document.body);
            windows.delete(id);
            win.close();
        },
        [win],
    );

    return null;
}

addEventListener("pagehide", () => {
    for (const win of windows.values()) {
        win.close();
    }
});

// ─── The bar and its menu ────────────────────────────────────────────────────────

const barOf = (id) =>
    document.querySelector(`.widget-box[data-id="${id}"] .widget-name[aria-current]`);
let cameFrom = null;

function focusBar(id) {
    barOf(id)?.focus();
}

/** Alt+W: the next widget's bar, and after the last one, back to where the person was. */
export function nextWidget(from = null) {
    const all = [
        ...document.querySelectorAll(
            ".widget-box:not([data-place=pill]) .widget-name[aria-current], .widget-pill",
        ),
    ];
    const active = document.activeElement;
    const box = from ?? active?.closest?.(".widget-box, .widget-pill")?.dataset.id ?? null;
    const at = all.findIndex((each) => (each.closest(".widget-box") ?? each).dataset.id === box);

    if (all.length === 0) {
        return false;
    }

    if (at === -1) {
        cameFrom = active;
    }

    const next = all[at + 1];

    if (next) {
        next.focus();
    } else {
        cameFrom?.focus?.();
    }

    return true;
}

function PlacePicture({ place }) {
    const [frame, fill] = PICTURES[place];

    return html`<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
        <path d=${frame} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
        <path d=${fill} fill="currentColor" />
    </svg>`;
}

function Menu({ id, place, close, reload }) {
    const ref = useRef(null);
    const { detail } = said.get(id) ?? {};
    const phone = PHONE.matches;

    useLayoutEffect(() => {
        const before = document.activeElement;

        ref.current.querySelector("button").focus({ preventScroll: true });

        const outside = (event) => {
            if (!ref.current?.contains(event.target)) {
                close();
            }
        };

        addEventListener("pointerdown", outside, true);
        addEventListener("blur", close);

        return () => {
            removeEventListener("pointerdown", outside, true);
            removeEventListener("blur", close);

            if (before?.isConnected) {
                before.focus({ preventScroll: true });
            }
        };
    }, []);

    const keys = (event) => {
        const items = [...ref.current.querySelectorAll("button")];
        const at = items.indexOf(document.activeElement);
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];

        if (step) {
            event.preventDefault();
            items[(at + step + items.length) % items.length].focus();
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    };

    const run = (action) => () => {
        close();
        action();
    };

    const thing = detail?.thing;
    const version = widgetOf(id)?.version ?? thing?.newestVersion;

    return html`<div class="widget-menu" role="menu" aria-label=${nameOf(id)} ref=${ref} onKeyDown=${keys}>
        ${
            !phone &&
            html`<div class="widget-where">
            ${Object.keys(PICTURES).map(
                (each) => html`<button
                    key=${each}
                    role="menuitemradio"
                    aria-checked=${place === each}
                    aria-label=${NAMES[each]}
                    title=${NAMES[each]}
                    onClick=${run(() => (each === "window" ? detach(id) : move(id, each)))}
                ><${PlacePicture} place=${each} /></button>`,
            )}
        </div>`
        }
        <button role="menuitem" onClick=${run(reload)}>Reload</button>
        ${thing && html`<button role="menuitem" onClick=${run(() => openSheet({ type: "widget-edit", thing, version, write: detail.access.capabilities.write }))}>Edit</button>`}
        ${thing && html`<button role="menuitem" onClick=${run(() => openSheet({ type: "widget-share", thing, version, admin: detail.access.capabilities.admin, pinned: widgetOf(id).version !== null }))}>Share</button>`}
        <button role="menuitem" onClick=${run(() => closeWidget(id))}>Close</button>
    </div>`;
}

/** Say a move aloud, for a screen reader. */
let announced = "";

function move(id, place) {
    announced = `${nameOf(id)}, ${SAID[place]}`;
    placeWidget(id, place);
}

/** The short value of a widget. The app counts down itself, so it is right while the page sleeps. */
function Short({ id }) {
    const [, tick] = useState(0);
    const short = said.get(id)?.short;
    const until = short?.until;

    useEffect(() => {
        if (until) {
            const timer = setInterval(() => tick((n) => n + 1), 500);

            return () => clearInterval(timer);
        }
    }, [until]);

    return short
        ? html`<span class="widget-short" data-tone=${short.tone}>${until ? timeLeft(until) : short.text}</span>`
        : null;
}

// ─── Drag and size ───────────────────────────────────────────────────────────────

/** Follow one pointer until it lets go. Escape, or a pointer the system takes, puts things back. */
function follow(event, { onMove, onDrop, onCancel }) {
    const { pointerId: pointer, currentTarget: grip } = event;
    const root = document.documentElement;

    grip.setPointerCapture(pointer);
    // Frames take the pointer from the page: while something is dragged, they do not.
    root.dataset.widgetDrag = "";

    const end = (finish) => (last) => {
        if (last.pointerId !== undefined && last.pointerId !== pointer) {
            return;
        }

        grip.removeEventListener("pointermove", moved);
        grip.removeEventListener("pointerup", drop);
        grip.removeEventListener("pointercancel", cancel);
        removeEventListener("keydown", escape, true);
        delete root.dataset.widgetDrag;
        finish(last);
    };

    const moved = (next) => next.pointerId === pointer && onMove(next);
    const drop = end(onDrop);
    const cancel = end(onCancel);

    const escape = (key) => {
        if (key.key === "Escape") {
            key.preventDefault();
            key.stopPropagation();
            cancel(key);
        }
    };

    grip.addEventListener("pointermove", moved);
    grip.addEventListener("pointerup", drop);
    grip.addEventListener("pointercancel", cancel);
    addEventListener("keydown", escape, true);
}

function startDrag(event, id, from) {
    if (event.button !== 0 || PHONE.matches || event.target.closest(".widget-do")) {
        return;
    }

    const start = { x: event.clientX, y: event.clientY };
    const kept = widgetOf(id).float;
    const size = { w: kept?.w ?? FLOAT.w, h: kept?.h ?? FLOAT.h };
    // Keep the pointer at the same part of the bar when a wide dock becomes a small float.
    const grab = {
        x: Math.min(((start.x - from.x) / from.w) * size.w, size.w - 20),
        y: start.y - from.y,
    };
    let frame = 0;

    follow(event, {
        onMove(next) {
            const point = { x: next.clientX, y: next.clientY };

            if (!dragging && Math.hypot(point.x - start.x, point.y - start.y) < 4) {
                return;
            }

            const { main, list, area } = rooms();
            const rect = { x: point.x - grab.x, y: point.y - grab.y, ...size };

            dragging = {
                id,
                main,
                list,
                dock: dockAt(point, main, list),
                rect: next.altKey ? rect : snapRect(rect, area),
            };
            frame ||= requestAnimationFrame(() => {
                frame = 0;
                redraw();
            });
        },
        onDrop() {
            const last = dragging;

            cancelAnimationFrame(frame);
            dragging = null;

            if (last) {
                if (last.dock) {
                    move(id, last.dock);
                } else {
                    announced = `${nameOf(id)}, ${SAID.float}`;
                    raiseWidget(id);
                    changeWidget(id, { place: "float", float: anchor(last.rect, rooms().area) });
                }
            }
        },
        onCancel() {
            cancelAnimationFrame(frame);
            dragging = null;
            redraw();
        },
    });
}

function startResize(event, id, edge, rect) {
    const start = { x: event.clientX, y: event.clientY };

    event.preventDefault();
    follow(event, {
        onMove(next) {
            const { area } = rooms();
            const size = resizeRect(
                rect,
                edge,
                next.clientX - start.x,
                next.clientY - start.y,
                area,
            );

            changeWidget(id, { float: anchor(size, area) });
        },
        onDrop() {},
        onCancel: () => changeWidget(id, { float: anchor(rect, rooms().area) }),
    });
}

const GROWS = { left: ["x", 1], right: ["x", -1], bottom: ["y", -1], sidebar: ["y", -1] };

/** The edge of a dock that faces the conversation. */
function DockEdge({ dock, rect }) {
    const [axis, sign] = GROWS[dock];
    const size = axis === "x" ? rect.w : rect.h;

    const drag = (event) => {
        const from = axis === "x" ? event.clientX : event.clientY;

        event.preventDefault();
        follow(event, {
            onMove: (next) =>
                sizeDock(dock, size + sign * ((axis === "x" ? next.clientX : next.clientY) - from)),
            onDrop() {},
            onCancel: () => sizeDock(dock, size),
        });
    };

    const keys = (event) => {
        const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];

        if (step) {
            event.preventDefault();
            sizeDock(dock, size + sign * step * 16);
        }
    };

    return html`<div
        class="widget-edge"
        role="separator"
        tabindex="0"
        aria-label="Widget size"
        aria-orientation=${axis === "x" ? "vertical" : "horizontal"}
        aria-valuenow=${Math.round(size)}
        onPointerDown=${drag}
        onKeyDown=${keys}
    ></div>`;
}

// ─── One widget ──────────────────────────────────────────────────────────────────

function Box({ entry, place, rect, tabs, depth }) {
    const { id } = entry;
    const [menu, setMenu] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const last = useRef({ place, rect });
    const [moving, setMoving] = useState(false);
    const held = dragging?.id === id;
    const visible = place !== "pill" && place !== "tab";
    const win = windows.get(id);

    // A pill or a hidden tab keeps the size it had, so its page does not lay itself out for nothing.
    const box = visible ? rect : last.current.rect;

    useLayoutEffect(() => {
        const before = last.current.place;

        last.current = { place, rect: box };

        // Glide to a new place, but follow a drag or a window's edge at once.
        if (before !== place && visible && before !== "tab" && !still()) {
            setMoving(true);
            const timer = setTimeout(() => setMoving(false), 260);

            return () => clearTimeout(timer);
        }
    }, [place]);
    last.current.rect = box;

    if (win && place === "window") {
        return html`<${Detached} id=${id} version=${entry.version} win=${win} attempt=${attempt} />`;
    }

    const keys = (event) => {
        const step = {
            ArrowLeft: [-16, 0],
            ArrowRight: [16, 0],
            ArrowUp: [0, -16],
            ArrowDown: [0, 16],
        }[event.key];

        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setMenu(true);
        } else if (
            event.key.toLowerCase() === "f" &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey
        ) {
            event.preventDefault();
            fold(id);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cameFrom?.focus?.();
        } else if (step && place === "float") {
            event.preventDefault();
            const { area } = rooms();
            const next = event.shiftKey
                ? resizeRect(rect, "se", ...step, area)
                : { ...rect, x: rect.x + step[0], y: rect.y + step[1] };

            changeWidget(id, { float: anchor(next, area) });
        } else if (step && tabs.length > 1) {
            event.preventDefault();
            const at = tabs.findIndex((each) => each.id === id);
            const next =
                tabs[(at + (step[0] + step[1] > 0 ? 1 : -1) + tabs.length) % tabs.length].id;

            changeWidget(next, {});
            requestAnimationFrame(() => focusBar(next));
        }
    };

    return html`<section
        class="widget-box"
        data-id=${id}
        data-place=${place}
        data-held=${held || undefined}
        data-moving=${moving || undefined}
        aria-label=${nameOf(id)}
        inert=${!visible}
        style=${`transform:translate(${box.x}px,${box.y}px);width:${box.w}px;height:${box.h}px;z-index:${held ? 90 : place === "float" ? 20 + depth : 1}`}
        onPointerDownCapture=${() => place === "float" && raiseWidget(id)}
    >
        <header class="widget-bar" onPointerDown=${(event) => (place === "sheet" ? startSwipe(event) : startDrag(event, id, rect))}>
            <div class="widget-names" role=${tabs.length > 1 ? "tablist" : undefined}>
                ${(tabs.length > 1 ? tabs : [entry]).map(
                    (each) => html`<button
                        key=${each.id}
                        class="widget-name"
                        role=${tabs.length > 1 ? "tab" : undefined}
                        aria-selected=${tabs.length > 1 ? each.id === id : undefined}
                        aria-current=${each.id === id ? "true" : undefined}
                        aria-haspopup="menu"
                        onKeyDown=${keys}
                        onClick=${() => each.id !== id && changeWidget(each.id, {})}
                    >${said.get(each.id)?.online === false && html`<span class="widget-off" title="Not connected"></span>`}<span>${nameOf(each.id)}</span>${each.id !== id && html`<${Short} id=${each.id} />`}</button>`,
                )}
            </div>
            <div class="widget-do">
                <button aria-label="Fold" title="Fold (F)" onClick=${() => fold(id)}>
                    <${Icon} path="M6 12h12" size=${15} />
                </button>
                ${
                    place !== "sheet" &&
                    html`<button aria-label="Open in its own window" title="Open in its own window" onClick=${() => detach(id)}>
                    <${Icon} path="M14 5h5v5M19 5l-8 8M11 6H5v13h13v-6" size=${15} />
                </button>`
                }
                <button aria-label="More" title="More" aria-haspopup="menu" aria-expanded=${menu} onClick=${() => setMenu(!menu)}>
                    <${Icon} name="more" size=${15} />
                </button>
            </div>
            ${menu && html`<${Menu} id=${id} place=${entry.place} close=${() => setMenu(false)} reload=${() => setAttempt((n) => n + 1)} />`}
        </header>
        <${Page}
            id=${id}
            version=${entry.version}
            attempt=${attempt}
            view=${{ place: visible ? place : entry.place, width: Math.round(box.w), height: Math.round(box.h - 30), visible }}
        />
        ${
            place === "float" &&
            !held &&
            ["n", "e", "s", "w", "ne", "nw", "se", "sw"].map(
                (edge) =>
                    html`<i key=${edge} class="widget-grip" data-edge=${edge} onPointerDown=${(event) => startResize(event, id, edge, rect)}></i>`,
            )
        }
        ${DOCKS.includes(place) && !held && html`<${DockEdge} dock=${place} rect=${rect} />`}
    </section>`;
}

function fold(id) {
    if (PHONE.matches) {
        sheetId = null;
        redraw();
    } else {
        foldWidget(id, true);
        requestAnimationFrame(() =>
            document.querySelector(`.widget-pill[data-id="${id}"]`)?.focus({ preventScroll: true }),
        );
    }
}

/** The phone's sheet follows the finger down, and folds when it goes far enough. */
function startSwipe(event) {
    const box = event.currentTarget.closest(".widget-box");
    const from = event.clientY;

    if (event.target.closest(".widget-do")) {
        return;
    }

    const by = (next) => Math.max(0, next.clientY - from);

    follow(event, {
        onMove: (next) => box.style.setProperty("--pull", `${by(next)}px`),
        onDrop(next) {
            box.style.removeProperty("--pull");

            if (by(next) > 80) {
                sheetId = null;
                redraw();
            }
        },
        onCancel: () => box.style.removeProperty("--pull"),
    });
}

function Pill({ entry }) {
    const { id } = entry;
    const short = said.get(id)?.short;

    const open = () => {
        if (PHONE.matches) {
            sheetId = id;
            redraw();
        } else if (entry.folded) {
            changeWidget(id, { folded: false });
        } else {
            // Its dock has no room: it opens over the app and keeps its dock for later.
            changeWidget(id, { place: "float" });
        }
    };

    return html`<button
        class="widget-pill"
        data-id=${id}
        data-tone=${short?.tone}
        style=${short?.progress === null || !short ? undefined : `--done:${short.progress}`}
        onClick=${open}
    ><i></i><span>${nameOf(id)}</span><${Short} id=${id} /></button>`;
}

// ─── The layer ───────────────────────────────────────────────────────────────────

/** Where a drag can let go: a soft strip at each place, and the whole place under the pointer. */
function Places({ layout }) {
    const { main, list, dock } = dragging;
    const rects = dockRects(layout, main, list);
    const strip = {
        left: { ...rects.left, w: 56 },
        right: { ...rects.right, x: rects.right.x + rects.right.w - 56, w: 56 },
        bottom: { x: main.x + 68, y: main.y + main.h - 56, w: main.w - 136, h: 56 },
        ...(rects.sidebar && {
            sidebar: { ...rects.sidebar, y: rects.sidebar.y + rects.sidebar.h - 96, h: 96 },
        }),
    };

    return Object.keys(strip).map((each) => {
        const { x, y, w, h } = each === dock ? rects[each] : strip[each];

        return html`<div
            key=${each}
            class="widget-place"
            data-on=${each === dock || undefined}
            style=${`left:${x}px;top:${y}px;width:${w}px;height:${h}px`}
        ></div>`;
    });
}

/** Frames keep their place in the page for life: the order they first opened in, which nothing sorts again. */
const pageOrder = [];

export function WidgetLayer() {
    const layout = widgets();
    const [, tick] = useState(0);
    const open = layout.widgets.length > 0;

    useLayoutEffect(() => publishDocks(layout));
    // The app's own layout says where the slots are, after it drew.
    useLayoutEffect(() => {
        if (!open) {
            return;
        }

        const again = () => tick((n) => n + 1);
        const observer = new ResizeObserver(again);

        for (const each of document.querySelectorAll(
            ".layout, .layout > .sidebar, .layout > .pane, .composer-wrap",
        )) {
            observer.observe(each);
        }

        addEventListener("resize", again);
        PHONE.addEventListener("change", again);

        return () => {
            observer.disconnect();
            removeEventListener("resize", again);
            PHONE.removeEventListener("change", again);
        };
    }, [open, store.state.conversationId, store.state.board, layout]);

    const sheet = PHONE.matches && widgetOf(sheetId, layout) !== undefined;

    useBack(sheet, () => {
        sheetId = null;
        redraw();
    });

    if (!open) {
        return null;
    }

    for (const { id } of layout.widgets) {
        if (!pageOrder.includes(id)) {
            pageOrder.push(id);
        }
    }

    const { place: placeOf } = shownNow(layout);
    const { main, list, area } = rooms();
    const rects = dockRects(layout, main, list);
    const places = new Map(layout.widgets.map((each) => [each.id, placeOf(each)]));
    const pills = layout.widgets.filter((each) => places.get(each.id) === "pill");
    const pane = boxOf(document.querySelector(".layout > .pane")) ?? main;
    const composer = boxOf(document.querySelector(".pane > .composer-wrap .composer"));
    const right = innerWidth - (composer ? composer.x + composer.w : pane.x + pane.w - 16);
    const bottom = innerHeight - (composer ? composer.y - 10 : pane.y + pane.h - 16);
    const high = Math.round(innerHeight * 0.6);

    return html`<div class="widget-layer" data-part="widgets">
        ${sheet && html`<div class="widget-scrim" onClick=${() => fold(sheetId)}></div>`}
        ${dragging && html`<${Places} layout=${layout} />`}
        ${
            pills.length > 0 &&
            !sheet &&
            html`<div class="widget-pills" style=${`right:${right}px;bottom:${bottom}px;max-width:${pane.w - 32}px`}>
            ${pills.map((each) => html`<${Pill} key=${each.id} entry=${each} />`)}
        </div>`
        }
        <div class="widget-boxes">
            ${pageOrder
                .map((id) => widgetOf(id, layout))
                .filter(Boolean)
                .map((entry) => {
                    const { id } = entry;
                    let place = places.get(id);
                    const tabs = DOCKS.includes(place)
                        ? layout.widgets.filter((each) => places.get(each.id) === place)
                        : [];
                    let rect;

                    if (dragging?.id === id) {
                        rect = dragging.rect;
                        place = "float";
                    } else if (place === "sheet") {
                        rect = { x: 0, y: innerHeight - high, w: innerWidth, h: high };
                    } else if (DOCKS.includes(place)) {
                        rect = rects[place];

                        // The bottom dock starts after the left one, and ends before the right one.
                        if (place === "bottom") {
                            const left = document.querySelector('.widget-slot[data-dock="left"]');
                            const end = document.querySelector('.widget-slot[data-dock="right"]');
                            const gap = rooms().gap;
                            const x = left ? rects.left.x + rects.left.w + gap : main.x;

                            rect = {
                                ...rect,
                                x,
                                w: (end ? rects.right.x - gap : main.x + main.w) - x,
                            };
                        }

                        const front = tabs.filter((each) => each.id !== dragging?.id);

                        if (activeIn(place, { ...layout, widgets: front }) !== id) {
                            place = "tab";
                        }
                    } else {
                        rect = floatRect(entry.float, area);
                    }

                    return html`<${Box}
                        key=${id}
                        entry=${entry}
                        place=${place}
                        rect=${rect}
                        tabs=${tabs}
                        depth=${layout.widgets.indexOf(entry)}
                    />`;
                })}
        </div>
        <p class="widget-said" role="status">${announced}</p>
    </div>`;
}
