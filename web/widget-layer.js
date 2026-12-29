// The one layer that owns every open widget, over the app and outside its sessions (docs/plans/widgets-anywhere.md).
// A page in a frame starts again when its element moves in the document, so the layer never moves one: a place only
// changes the rectangle that the widget covers. The app's layout makes room with an empty slot (`WidgetSlots`).
import { render } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { featureOn } from "./store-state.js";
import { canAskForWidget } from "./media.js";
import { renderView } from "./views.js";
import { api, canSteer, notify, openSheet, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { copyText, html, Icon } from "./ui.js";
import { alertWidget, allowAlerts, mayAlert, ringAt, stopAlerts } from "./widget-alert.js";
import { ChangeWidget } from "./widget-card.js";
import { carryOf } from "./widget-bridge.js";
import { keepDrafts, keptDrafts } from "./widget-copies.js";
import { mountWidget } from "./widget-frame.js";
import { followLive, watchWidget } from "./widget-live.js";
import { openCamera, takePicture } from "./widget-picture.js";
import { say, saidOf, Short, unsay, wants } from "./widget-said.js";
import { isFavorite, toggleFavorite } from "./widget-open.js";
import {
    anchor,
    AWAKE,
    besideRect,
    dockAt,
    dockRects,
    DOCKS,
    dockSize,
    docksThatFit,
    FLOAT,
    floatRect,
    outside,
    readShort,
    resizeRect,
    sheetRect,
    snapRect,
    toSleep,
} from "./widget-places.js";
import {
    activeIn,
    boxKey,
    changeWidget,
    closeWidget,
    draftOf,
    foldWidget,
    keepWidgetMemory,
    liftVeil,
    openWidget,
    PHONE,
    placeNow,
    placeWidget,
    raiseWidget,
    sizeDock,
    veilOf,
    widgetMemory,
    widgetOf,
    widgets,
    windows,
} from "./widget-target.js";
import { changing } from "./widget-work.js";
import { TOUCH_WIDE } from "./wide.js";

const SAID = {
    left: "docked at the left",
    right: "docked at the right",
    bottom: "docked at the bottom",
    sidebar: "docked in the sidebar",
    float: "floating",
    window: "in its own window",
};
/** The pages that run now, by widget: what `mountWidget` gave. */
const pages = new Map();
/** What the last page of a widget had that nothing saved, for its next one: after a move to a window, or a sleep. */
const carries = new Map();

/** The drafts of a widget as its page last told them: they outlive a reload of the app, in this tab only. */
function draftsOnDevice(id) {
    const kept = keptDrafts(store.state.me?.id, id);

    return kept ? carryOf(kept) : undefined;
}

const NOTHING_TYPED = { drafts: [], aside: [] };

/** The widgets whose page is closed because too many run. */
const asleep = new Set();
/** When each widget was last in view. */
const seen = new Map();
let dragging = null;
/** The room that the app makes for a widget held over a dock, before the person lets go. */
const PEEK = 28;

/** Open a widget as the phone's sheet, or close that with null: a phone that unfolds shows it only while it is open. */
function openSheetOf(id) {
    const shown = id ?? store.state.widgetSheet;

    if (shown !== null) {
        changeWidget(shown, { folded: id === null });
    }

    store.set({ widgetSheet: id });
}

const redraw = () => store.set({});
const still = () => motionLevel() === "reduced";

const nameOf = (id) =>
    draftOf(id)?.name || saidOf(id).title || saidOf(id).name || veilOf(id)?.name || "Widget";

// ─── Where things are ────────────────────────────────────────────────────────────

const boxOf = (element) => {
    const box = element?.getBoundingClientRect();

    return box && box.width > 0 ? { x: box.left, y: box.top, w: box.width, h: box.height } : null;
};

const OTHERS = ".sidebar, .pane, .widget-slot, .mobile-rail";

/** How wide the panels are that stand beside the conversation now (Files, Browser, People, an extension's). */
function panelsWide(gap) {
    let wide = 0;

    for (const each of document.querySelectorAll(`.layout .window:not(${OTHERS})`)) {
        const style = getComputedStyle(each);

        if (style.position !== "fixed" && style.position !== "absolute" && each.offsetWidth > 0) {
            wide += each.offsetWidth + gap;
        }
    }

    return wide;
}

/** How far down the window's own buttons reach, where the page runs under them (`window-controls.js`). */
function controlsHigh() {
    const { dataset, style } = document.documentElement;

    return ["left", "right"].includes(dataset.windowControls)
        ? parseFloat(style.getPropertyValue("--controls-h")) || 0
        : 0;
}

/** The room that docks share: the app beside its sidebar, on whichever side a theme has it, and the session list. */
let measured = null;
/** The layer listens to what changes the room. */
let watched = false;

/** Measure again at the next question: a size changed, or what stands beside what. */
const forgetRooms = () => {
    measured = null;
};

/** As measured last (`forgetRooms`): each drawing of the app asks some times, and each measure makes a layout. */
function rooms() {
    // Only an open layer hears of changes.
    return watched ? (measured ??= measureRooms()) : measureRooms();
}

function measureRooms() {
    const layout = boxOf(document.querySelector(".layout")) ?? {
        x: 0,
        y: 0,
        w: innerWidth,
        h: innerHeight,
    };
    const style = getComputedStyle(document.querySelector(".layout") ?? document.body);
    const pad = (side) => parseFloat(style[`padding${side}`]) || 0;
    const gap = parseFloat(style.columnGap) || 0;
    const side = boxOf(document.querySelector(".layout .sidebar"));
    let x = layout.x + pad("Left");
    let end = layout.x + layout.w - pad("Right");

    if (side && side.x + side.w / 2 > layout.x + layout.w / 2) {
        end = side.x - gap;
    } else if (side) {
        x = side.x + side.w + gap;
    }

    const top = controlsHigh();
    // On a large touch screen the rail opens and folds the widgets, so none covers it.
    const rail = TOUCH_WIDE.matches && boxOf(document.querySelector(".layout .sidebar .rail"));
    const from = rail && rail.x < innerWidth / 2 ? rail.x + rail.w : 0;
    const list =
        document.documentElement.dataset.rail === "on"
            ? null
            : boxOf(document.querySelector(".sidebar-clip > :is(.sessions, .sheet-host)"));

    return {
        main: {
            x,
            y: layout.y + pad("Top"),
            w: end - x,
            h: layout.h - pad("Top") - pad("Bottom"),
        },
        // The list's own height changes with the slot under it: use the sidebar's.
        list: list && side ? { ...list, y: side.y, h: side.h } : null,
        panel: panelsWide(gap),
        gap,
        area: { x: from, y: top, w: innerWidth - from, h: innerHeight - top },
    };
}

const slotOf = (dock) => boxOf(document.querySelector(`.widget-slot[data-dock="${dock}"]`));

/** The rectangles of the docks: the sides stand where their slots are, and the bottom one between them. */
function dockRectsNow(layout, { main, list, gap, area }) {
    const rects = dockRects(layout, main, list);
    const ends = [];

    for (const dock of ["left", "right"]) {
        const slot = slotOf(dock);

        if (slot) {
            // From its outer edge: while a drag only opens the slot a little, the place still shows its real size.
            const x = dock === "left" ? slot.x : slot.x + slot.w - rects[dock].w;

            rects[dock] = { ...rects[dock], x };
            ends.push(slot);
        }

        // Under the window's own buttons: it starts below them.
        const down = Math.max(0, area.y - rects[dock].y);

        rects[dock] = { ...rects[dock], y: rects[dock].y + down, h: rects[dock].h - down };
    }

    const middle = main.x + main.w / 2;
    const from = Math.max(
        main.x,
        ...ends.filter(({ x }) => x < middle).map(({ x, w }) => x + w + gap),
    );
    const to = Math.min(
        main.x + main.w,
        ...ends.filter(({ x }) => x >= middle).map(({ x }) => x - gap),
    );

    rects.bottom = { ...rects.bottom, x: from, w: to - from };

    return rects;
}

/** What shows where: each widget's place now, which is a pill where its dock has no room. */
function shownNow(layout) {
    if (PHONE.matches) {
        return {
            docks: new Set(),
            place: (each) => (each.id === store.state.widgetSheet ? "sheet" : "pill"),
        };
    }

    // The room of a widget that someone drags away goes back to the app at once.
    const wanted = new Set(
        layout.widgets.filter((each) => !each.folded && each.id !== dragging?.id).map(placeNow),
    );
    const docks = docksThatFit(layout, wanted, rooms());

    return {
        docks,
        place(each) {
            const place = placeNow(each);

            if (place === "window") {
                return place;
            }

            if (each.folded || (DOCKS.includes(place) && !docks.has(place))) {
                // A large touch screen has no pills: the one in front of a dock with no room floats.
                return TOUCH_WIDE.matches && activeIn(place, layout) === each.id ? "float" : "pill";
            }

            return place;
        },
    };
}

/** The room that a dock at a side takes in the app's layout: an empty element, which the widget covers. */
export function WidgetSlot({ dock }) {
    const layout = widgets();

    if (layout.widgets.length === 0) {
        return null;
    }

    const kept = shownNow(layout).docks.has(dock);

    return kept || dragging?.dock === dock
        ? html`<div class="widget-slot" data-dock=${dock} data-peek=${!kept || undefined}></div>`
        : null;
}

let published = false;

/** Publish the docks' sizes, for the slots and for the room that the bottom and the sidebar docks take (widgets.css). */
function publishDocks(layout) {
    const root = document.documentElement;
    const some = layout.widgets.length > 0 || dragging !== null;

    // Most people have no widget open most of the time: they pay nothing, once the last one left.
    if (!some && !published) {
        return;
    }

    published = some;

    const { docks } = layout.widgets.length > 0 ? shownNow(layout) : { docks: new Set() };
    const { main, list } = rooms();
    const room = { left: main.w, right: main.w, bottom: main.h, sidebar: list?.h ?? 0 };

    if (dragging?.dock && !docks.has(dragging.dock)) {
        docks.add(dragging.dock);
        room[dragging.dock] = null;
    }

    for (const dock of DOCKS) {
        if (room[dock] === null) {
            root.style.setProperty(`--dock-${dock}`, `${PEEK}px`);
        } else if (docks.has(dock)) {
            root.style.setProperty(`--dock-${dock}`, `${dockSize(layout, dock, room[dock])}px`);
        } else {
            root.style.removeProperty(`--dock-${dock}`);
        }
    }

    const place = layout.widgets.length > 0 ? shownNow(layout).place : null;

    root.toggleAttribute(
        "data-pills",
        !TOUCH_WIDE.matches &&
            layout.widgets.some((each) => place(each) === "pill" && each.id !== dragging?.id),
    );

    if (layout.widgets.length === 0 && root.dataset.focus === "widgets") {
        root.dataset.focus = "pane";
    }

    const shown = [...docks].join(" ");

    if ((root.dataset.docks ?? "") !== shown) {
        root.dataset.docks = shown;
        // The slots are the app's to draw, and it may not know that the room changed.
        queueMicrotask(redraw);
    }
}

// ─── The page ────────────────────────────────────────────────────────────────────

/** The session that the person sees now, `{ id, title }`; null over a board or a page, which hide it. */
function sessionHere() {
    const { board, conversationId: id, page, sessions, view } = store.state;

    if (id === null || board || page) {
        return null;
    }

    const known = sessions.find((each) => each.id === id) ?? view.conversation;

    return { id, title: known?.id === id ? known.title : "" };
}

/** The sessions a message can go to, and the one on the screen when the widget asked. */
function ConfirmSend({ message, online }) {
    const [session, setSession] = useState(message.here?.id ?? "");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const listed = store.state.sessions.filter((each) => !each.archived && !each.parentId);
    // An archived session, or a subagent's, is in no list: when it is the one on the screen, it is in this one.
    const sessions =
        message.here && !listed.some((each) => each.id === message.here.id)
            ? [message.here, ...listed]
            : listed;
    const known = sessions.some((each) => String(each.id) === String(session));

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
            <select value=${known ? session : ""} onChange=${(event) => setSession(event.target.value)}>
                <option value="" disabled>Choose a session</option>
                ${sessions.map((each) => html`<option key=${each.id} value=${each.id}>${each.title || `Session ${each.id}`}</option>`)}
            </select>
        </label>
        <pre dir="ltr" tabindex="0">${message.json}</pre>
        ${error && html`<p role="alert" class="warn">${error}</p>`}
        <div class="widget-row">
            <button class="button grow" disabled=${busy} onClick=${message.cancel}>Cancel</button>
            <button class="button primary" disabled=${busy || !online || !known} onClick=${confirm}>
                ${busy ? "Sending…" : "Send"}
            </button>
        </div>
    </section>`;
}

/**
 * What the person typed and nothing saved, from the page before this one. The widget gets it only by this click. The
 * texts are in order of time: the line has what the buttons act on (`next` in `thing-frame.ts`), and the others after it.
 */
function Aside({ texts, widget }) {
    const newest = texts.filter(
        (each, at) => !texts.slice(at + 1).some((later) => later.way === each.way),
    );
    const here = newest.some((each) => each.here);
    const words = (here ? newest.filter((each) => each.here) : newest)
        .map((each) => each.words.trim())
        .join("\n\n");

    const copy = async () => {
        try {
            await copyText(words);
            widget.current?.forget();
        } catch {
            notify("error", "The browser did not allow a copy.");
        }
    };

    return html`<div class="widget-ask" role="status">
        <span class="widget-aside" title=${words}>Not saved: ${words}</span>
        <button class="button small" onClick=${here ? () => widget.current?.putBack() : copy}>
            ${here ? "Put back" : "Copy"}
        </button>
        <button class="button small ghost" onClick=${() => widget.current?.forget()}>Drop</button>
    </div>`;
}

/** Before a move that would lose something: ask once. */
function AskMove({ id }) {
    const answer = (action) => () => {
        say(id, { asksMove: false });
        action?.();
    };

    return html`<section class="widget-review" role="alertdialog" aria-label="Move this widget?">
        <p>Something in it stops or gets lost if it moves.</p>
        <div class="widget-row">
            <button class="button grow" onClick=${answer()}>Stay here</button>
            <button class="button primary" onClick=${answer(() => (windows.has(id) ? putBack(id, true) : detach(id, true)))}>Move anyway</button>
        </div>
    </section>`;
}

const LIVE_WORDS = {
    agents: "session and agent names, models and states",
    usage: "tokens and cost",
    jobs: "running jobs",
    events: "who hands work to whom",
};

/** Before a version of a widget reads the person's agents: what it reads, and what its scripts can do with it. */
function AskLive({ id, wish, refused }) {
    const [busy, setBusy] = useState(false);
    const close = () => say(id, { asksLive: false });

    // The page starts when the server says so, here and in the person's other tabs.
    const allow = async () => {
        setBusy(true);

        try {
            await api(
                `things/${id}/live`,
                { version: wish.version, topics: wish.topics },
                { method: "PUT" },
            );
            close();
        } catch (reason) {
            notify("error", reason.message);
            setBusy(false);
        }
    };

    const refuse = () => {
        close();
        refused();
    };

    return html`<section class="widget-review" role="alertdialog" aria-label="Let it read live data?">
        <p>Let version ${wish.version} read all you can see here, live: ${wish.topics.map((each) => LIVE_WORDS[each]).join(", ")}?</p>
        <p class="warn">Its scripts could send this to others. Allow it only if you trust them.</p>
        <div class="widget-row">
            <button class="button grow" disabled=${busy} onClick=${refuse}>Not now</button>
            <button class="button primary" disabled=${busy} onClick=${allow}>Allow</button>
        </div>
    </section>`;
}

/** One widget's page. It lives as long as the widget is awake in this window, wherever it is. */
function Page({ id, version, live, view, front, attempt }) {
    const holder = useRef(null);
    const widget = useRef(null);
    const later = useRef(0);
    const newest = useRef(live);
    const [message, setMessage] = useState(null);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    // What the person typed before in it, and nothing saved.
    const [aside, setAside] = useState([]);
    // A new version is there, and this page has something that it would end.
    const [newer, setNewer] = useState(false);
    const shown = version ?? live.detail?.thing.newestVersion;
    const ready = Boolean(live.snapshot && shown);
    const { asksAlert, asksLive, asksMove, live: wish } = saidOf(id);

    const inFront = useRef(front);

    newest.current = live;
    inFront.current = front;

    useLayoutEffect(() => {
        if (!ready) {
            return;
        }

        const mounted = mountWidget(holder.current, {
            id,
            name: () => nameOf(id),
            kept: (own) => widgetMemory(id, own),
            carry: carries.get(id) ?? draftsOnDevice(id),
            current: () => widgetOf(id) !== undefined,
            ready() {
                setError("");
                // The page fades in under what Pi was writing: the box never goes empty.
                setTimeout(liftVeil, 200, id);
            },
            failed(text) {
                setError(text);
                liftVeil(id);
            },
            report: setNotice,
            // The session on the screen now, whatever the person does before they answer. A folded widget cannot ask.
            review(next) {
                if (next && !inFront.current) {
                    next.cancel();
                } else {
                    setMessage(next && { ...next, here: canSteer() ? sessionHere() : null });
                }
            },
            title: (text) => say(id, { title: text }),
            short: (value) => {
                say(id, { short: readShort(value) });
                ringAt(id, value?.until, () => ring(id, String(value.alert ?? "")));
            },
            needs: (on) => say(id, { needs: on }),
            live(wish) {
                if (!wish && !saidOf(id).live) {
                    return;
                }

                say(id, { live: wish, asksLive: false });
                followLive(id, wish, (now) => {
                    const on = now.status === "online";

                    // Refused here, or taken back anywhere: only the menu asks again. Most news changes nothing here.
                    if (!on || !saidOf(id).live?.on) {
                        say(id, { live: { ...wish, on }, asksLive: now.status === "permission" });
                    }

                    mounted.live(now);
                });
            },
            alert: (text) => ring(id, text),
            memory: (json, own) => keepWidgetMemory(id, json, own),
            drafts(value) {
                if (!widgetOf(id)) {
                    return;
                }

                keepDrafts(store.state.me?.id, id, value);
                setAside(value.aside);

                // Newer than what the window's page left a moment ago (`Detached`).
                if (carries.has(id)) {
                    carries.set(id, { ...carries.get(id), ...value });
                }
            },
            waits: setNewer,
            key: (name) => (name === "Escape" ? focusBar(id) : nextWidget(id)),
        });

        // At once, also when it starts hidden: the page takes its first answers from it.
        mounted.update(newest.current);
        carries.delete(id);
        setError("");
        widget.current = mounted;
        pages.set(id, mounted);

        const closeCamera = openCamera(id, mounted.picture);

        return () => {
            closeCamera();
            clearTimeout(later.current);
            later.current = 0;
            mounted.dispose();
            followLive(id, null);

            if (saidOf(id).live) {
                say(id, { live: null, asksLive: false });
            }

            widget.current = null;
            setMessage(null);
            setNewer(false);

            if (pages.get(id) === mounted) {
                pages.delete(id);
            }
        };
    }, [id, ready, attempt]);
    useLayoutEffect(
        () => widget.current?.show(view),
        [view.place, view.width, view.height, view.visible, ready, attempt],
    );
    // Folded with a question open: that is a no, and the widget's next message can ask again.
    useLayoutEffect(() => {
        if (!front) {
            message?.cancel();
        }
    }, [front]);
    // For the library: how it looks a moment after it opened and after its data changed, and as it is folded.
    const camera = useRef(0);

    useLayoutEffect(() => {
        if (ready && view.visible) {
            camera.current ||= setTimeout(() => {
                camera.current = 0;
                void takePicture(id);
            }, 3000);
        }
    }, [live, view.visible, ready, attempt]);
    useLayoutEffect(() => {
        if (ready && !front) {
            void takePicture(id);
        }
    }, [front]);
    useLayoutEffect(() => () => clearTimeout(camera.current), []);
    // A hidden page hears of changes once a second at most.
    useLayoutEffect(() => {
        const tell = () => {
            clearTimeout(later.current);
            later.current = 0;
            widget.current?.update(newest.current);
        };

        if (view.visible) {
            tell();
        } else {
            later.current ||= setTimeout(tell, 1000);
        }
    }, [live, view.visible, ready, attempt]);
    useLayoutEffect(() => void (shown && widget.current?.open(shown)), [shown, ready, attempt]);

    const allow = (yes) => () => {
        allowAlerts(id, yes);
        say(id, { asksAlert: false });
    };

    return html`<div class="widget-page">
        ${
            asksAlert &&
            html`<div class="widget-ask" role="status">
            <span>Let it alert you?</span>
            <button class="button small ghost" onClick=${allow(false)}>No</button>
            <button class="button small" onClick=${allow(true)}>Allow</button>
        </div>`
        }
        ${
            notice &&
            html`<div class="widget-ask" role="alert">
            <span>${notice}</span>
            <button class="icon-button" aria-label="Dismiss" onClick=${() => setNotice("")}><${Icon} name="close" /></button>
        </div>`
        }
        ${aside.length > 0 && html`<${Aside} texts=${aside} widget=${widget} />`}
        ${
            newer &&
            html`<div class="widget-ask" role="status">
            <span>There is a new version.</span>
            <button class="button small" onClick=${() => widget.current?.renew()}>Show</button>
        </div>`
        }
        ${
            // The key: without one, a line that comes over the page can take its element, with the frame in it.
            html`<div class="widget-stage" key="stage" ref=${holder}></div>`
        }
        ${error && html`<p class="widget-error" role="alert">${error}</p>`}
        ${
            asksLive &&
            html`<${AskLive}
                key=${wish.topics.join()}
                id=${id}
                wish=${wish}
                refused=${() => widget.current?.live({ status: "denied" })}
            />`
        }
        ${message && html`<${ConfirmSend} message=${message} online=${live.online} />`}
        ${asksMove && html`<${AskMove} id=${id} />`}
    </div>`;
}

/** Tell the person: a mark on the widget until they see it, and the sound they allowed. */
function ring(id, said) {
    if (!widgetOf(id)) {
        return;
    }

    // The page wrote it, and a notification of the system shows it: one line, and no more than fits there.
    const text = said.replace(/\s+/g, " ").trim().slice(0, 120);

    if (text) {
        alertWidget(id, nameOf(id), text, () => say(id, { asksAlert: true }));
    }

    say(id, { rang: true });
}

// ─── The detached window ─────────────────────────────────────────────────────────

/** Give a window of ours the colours of the app now: what the theme set on the root, and its own style elements. */
function tint(win) {
    const page = win.document;
    const styles = page.head.querySelectorAll("style");

    for (const { name, value } of document.documentElement.attributes) {
        page.documentElement.setAttribute(name, value);
    }

    [...document.head.querySelectorAll("style")].forEach((each, at) => {
        if (styles[at] && styles[at].textContent !== each.textContent) {
            styles[at].textContent = each.textContent;
        }
    });
}

/** Copy the look of the app into a window of ours: its style sheets and its colours. */
function dress(win) {
    const { head } = document;
    const page = win.document;

    page.head.replaceChildren(
        ...[...head.querySelectorAll('style, link[rel="stylesheet"]')].map((each) =>
            page.importNode(each, true),
        ),
    );

    tint(win);
    page.body.className = "widget-window";
}

/**
 * Give a widget a real window. In a click only: browsers refuse it at another time. Its page starts again there, with
 * the shared data; when it has a part that cannot go along, it asks first (`sure`: they said yes).
 */
async function detach(id, sure = false) {
    if (windows.has(id)) {
        windows.get(id).focus();

        return true;
    }

    const left = await pages.get(id)?.leave();
    const old = widgetOf(id);

    if (!old || old.draft) {
        return false;
    }

    if (left?.lost && !sure) {
        say(id, { asksMove: true });

        return false;
    }

    const at = old.window ?? {};
    const w = Math.round(at.w ?? old.float?.w ?? FLOAT.w);
    const h = Math.round(at.h ?? old.float?.h ?? FLOAT.h);
    const pip = window.documentPictureInPicture;
    let win = null;

    // The browser has one window that stays on top. A second widget must not take it from the first.
    if (pip && !pip.window) {
        win = await pip.requestWindow({ width: w, height: h }).catch(() => null);
    }

    const onTop = win !== null;
    const where = Number.isFinite(at.x) ? `,left=${at.x},top=${at.y}` : "";

    win ??= window.open("", `pocket-widget-${id}`, `popup,width=${w},height=${h}${where}`);

    if (!win) {
        notify("error", "The browser did not allow a window. Allow pop-ups for this address.");

        return false;
    }

    if (left) {
        carries.set(id, left);
    }

    dress(win);
    win.document.title = nameOf(id);
    windows.set(id, win);
    win.addEventListener("pagehide", () => {
        if (windows.get(id) !== win) {
            return;
        }

        const size = {
            w: win.innerWidth,
            h: win.innerHeight,
            ...(!onTop && { x: win.screenX, y: win.screenY }),
        };

        windows.delete(id);

        // After the window went, and never while the app itself goes: a reload keeps its widgets as they were.
        setTimeout(() => {
            const now = widgetOf(id);

            if (!going && now?.place === "window") {
                changeWidget(id, { place: now.back, window: { ...now.window, ...size } });
            }
        });
    });
    announced = `${nameOf(id)}, ${SAID.window}`;
    changeWidget(id, { place: "window", folded: false });

    return true;
}

/** The window's widget goes back to its place in the app. */
async function putBack(id, sure = false) {
    const left = await pages.get(id)?.leave();
    const win = windows.get(id);

    if (left?.lost && !sure) {
        say(id, { asksMove: true });
    } else if (win) {
        if (left) {
            carries.set(id, left);
        }

        win.close();
    }
}

function Detached({ id, version, win, live, attempt }) {
    const draw = useRef(null);

    draw.current = () =>
        render(
            html`<header class="widget-back">
                <span>${nameOf(id)}</span>
                <button onClick=${() => putBack(id)}>Put back</button>
            </header>
            <${Page}
                id=${id}
                version=${version}
                live=${live}
                attempt=${attempt}
                front=${true}
                view=${{ place: "window", width: win.innerWidth, height: win.innerHeight, visible: !win.document.hidden }}
            />`,
            win.document.body,
        );
    useLayoutEffect(() => draw.current());
    useLayoutEffect(() => {
        const again = () => draw.current();
        const theme = new MutationObserver(() => requestAnimationFrame(() => tint(win)));
        // A window that closes gives no time to ask its page: keep what the person typed up to a second ago.
        const timer = setInterval(async () => {
            const left = await pages.get(id)?.leave();

            if (left && windows.get(id) === win) {
                carries.set(id, left);
            }
        }, 1000);

        win.addEventListener("resize", again);
        win.document.addEventListener("visibilitychange", again);
        theme.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["data-mode", "data-colors", "data-theme", "data-motion"],
        });

        // Sign-out, or the widget goes: no window stays.
        return () => {
            clearInterval(timer);
            theme.disconnect();
            win.removeEventListener("resize", again);
            win.document.removeEventListener("visibilitychange", again);
            render(null, win.document.body);
            windows.delete(id);
            win.close();
        };
    }, [win]);

    return null;
}

/** The app's own page goes. */
let going = false;

function closeWindows() {
    const open = [...windows.values()];

    windows.clear();

    for (const win of open) {
        win.close();
    }
}

addEventListener("pagehide", () => {
    going = true;
    closeWindows();
});
addEventListener("pageshow", () => {
    going = false;
});
// At the click, before the request: with no network it fails, and nothing of this person may stay in a window.
addEventListener("pocket:signedOut", () => {
    closeWindows();
    stopAlerts();
});

// ─── The bar and its menu ────────────────────────────────────────────────────────

// A compact replacement need not draw any tabs. More is always mounted and can take focus.
const barControl = (bar) =>
    bar?.querySelector('[data-tab][aria-current="true"]') ??
    bar?.querySelector("[data-widget-more]");
const barOf = (id) =>
    barControl(document.querySelector(`.widget-box[data-id="${id}"] .widget-bar`));
let cameFrom = null;

function focusBar(id) {
    barOf(id)?.focus();
}

/** Alt+W: the next widget's bar, and after the last one, back to where the person was. */
export function nextWidget(from = null) {
    const all = [
        ...document.querySelectorAll(
            ".widget-box:not([data-place=pill]) .widget-bar, .widget-pill",
        ),
    ]
        .map((each) => (each.matches(".widget-pill") ? each : barControl(each)))
        .filter(Boolean);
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

const clampTo = (n, low, high) => Math.min(Math.max(n, low), Math.max(low, high));

function Menu({ id, place, close, reload, change }) {
    const ref = useRef(null);
    const { detail, live: wish } = saidOf(id);
    const phone = PHONE.matches;

    // On a large touch screen, not a dock that has no room.
    const offers = (each) =>
        !TOUCH_WIDE.matches ||
        each === "window" ||
        placeWith({ ...widgetOf(id), place: each, folded: false }) === each;

    useLayoutEffect(() => {
        const before = document.activeElement;
        const menu = ref.current;
        const bar = menu.closest(".widget-bar").getBoundingClientRect();
        const below = innerHeight - bar.bottom - 8;
        const above = bar.top - 8;

        // Over everything, as a dock cuts off what stands out of it. Upward where there is less room below.
        menu.showPopover?.();
        const up = menu.offsetHeight > below && above > below;

        menu.style.maxHeight = `${Math.floor(up ? above : below)}px`;
        menu.style.left = `${Math.round(clampTo(bar.right - 6 - menu.offsetWidth, 8, innerWidth - 8 - menu.offsetWidth))}px`;
        menu.style[up ? "bottom" : "top"] =
            `${Math.round(up ? innerHeight - bar.top + 2 : bar.bottom - 2)}px`;
        menu.querySelector("button, select")?.focus({ preventScroll: true });

        const outside = (event) => {
            if (!ref.current?.contains(event.target)) {
                close();
            }
        };

        addEventListener("pointerdown", outside, true);
        addEventListener("blur", close);
        addEventListener("resize", close);

        return () => {
            removeEventListener("pointerdown", outside, true);
            removeEventListener("blur", close);
            removeEventListener("resize", close);

            if (before?.isConnected) {
                before.focus({ preventScroll: true });
            }
        };
    }, []);

    const keys = (event) => {
        const items = [...ref.current.querySelectorAll("button, select")];
        const at = items.indexOf(document.activeElement);
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];

        if (step && !(event.target.matches("select") && event.key.match(/Up|Down/))) {
            event.preventDefault();
            items[(at + step + items.length) % items.length].focus();
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    };

    const { me, conversationId } = store.state;
    const thing = detail?.thing;
    const draft = Boolean(draftOf(id));
    const pinned = widgetOf(id)?.version ?? null;
    const version = pinned ?? thing?.newestVersion;
    const can = detail?.access.capabilities ?? {};
    const places = draft || phone ? [] : [...DOCKS, "float"].filter(offers);
    const versions = (detail?.versions ?? []).map(({ version, createdAt }) =>
        Object.freeze({ version, createdAt }),
    );

    const run = (act) => (input) => {
        if (
            !me ||
            me.id !== store.state.me?.id ||
            me.role !== store.state.me.role ||
            !widgetOf(id) ||
            saidOf(id).detail !== detail ||
            conversationId !== store.state.conversationId
        ) {
            return;
        }

        close();
        act(input);
    };

    const model = {
        part: "menu",
        available: featureOn("things"),
        id,
        conversationId,
        place,
        pinned,
        draft,
        versions: Object.freeze(versions),
        places: Object.freeze(places),
        favorite: isFavorite(id),
        write: !!can.write,
    };
    const parts = {
        Close: () =>
            html`<button role="menuitem" onClick=${run(() => closeWidget(id))}>Close</button>`,
    };
    const actions = {};

    if (!draft) {
        actions.reload = run(reload);
        actions.move = run((target) => {
            if (places.includes(target) && offers(target)) {
                move(id, target);
            }
        });

        if (!phone) {
            parts.Window = () => html`<button
                role="menuitemradio"
                aria-checked=${place === "window"}
                aria-label="Own window"
                title="Own window"
                onClick=${run(() => detach(id))}
            >
                <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M10 6H4v13h13v-6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
                    <path d="M13 4h7v7h-7z" fill="currentColor" />
                </svg>
            </button>`;
        }

        if (thing) {
            actions.pin = run((next) => {
                if (next === null || versions.some((row) => row.version === next)) {
                    changeWidget(id, { version: next });
                }
            });
            actions.favorite = run(() => toggleFavorite(thing));
            actions.share = run(() =>
                openSheet({
                    type: "widget-share",
                    thing,
                    version,
                    admin: can.admin,
                    pinned: pinned !== null,
                }),
            );
            actions.edit = run(() =>
                openSheet({
                    type: "widget-edit",
                    thing,
                    version,
                    write: can.write,
                }),
            );

            if (can.write && canAskForWidget()) {
                actions.change = run(() => canAskForWidget() && change());
            }
        }

        // Only the person's tap on the original control can change a permission. No grant or
        // revocation callback, topics or data go to a view. Keep these controls reachable.
        if (mayAlert(id) !== undefined) {
            parts.Alerts = () => html`<button
                role="menuitemcheckbox"
                aria-checked=${mayAlert(id)}
                onClick=${run(() => allowAlerts(id, !mayAlert(id)))}
            >Alerts<${Icon} name=${mayAlert(id) ? "check" : "close"} size=${14} /></button>`;
        }

        if (wish) {
            parts.Live = () => html`<button
                role="menuitemcheckbox"
                aria-checked=${wish.on === true}
                onClick=${run(() => (wish.on ? stopLive(id) : say(id, { asksLive: true })))}
            >Live data<${Icon} name=${wish.on ? "check" : "close"} size=${14} /></button>`;
        }
    }

    const required = ["Alerts", "Live", "Close"].filter((key) => parts[key]);
    const plain =
        () => html`${actions.share && html`<button role="menuitem" onClick=${actions.share}>Share…</button>`}
        ${required.map((key) => parts[key]())}`;

    return html`<div
        class="widget-moves"
        popover="manual"
        role="menu"
        aria-label=${nameOf(id)}
        ref=${ref}
        onKeyDown=${keys}
    >
        ${renderView("core:widget-panel", plain, () => ({ model, actions, parts, required }))}
    </div>`;
}

/** The person takes back what they allowed: each of their pages of it ends, once the server hears of it. */
const stopLive = (id) =>
    api(`things/${id}/live`, undefined, { method: "DELETE" }).catch((reason) =>
        notify("error", reason.message),
    );

/** Say a move aloud, for a screen reader. */
let announced = "";

function move(id, place) {
    announced = `${nameOf(id)}, ${SAID[place]}`;
    placeWidget(id, place);
}

// ─── Drag and size ───────────────────────────────────────────────────────────────

/** Follow one pointer until it lets go. Escape, or a pointer the system takes, puts things back. */
function follow(event, { onMove, onDrop, onCancel, starts = 0 }) {
    const { pointerId: pointer, currentTarget: grip } = event;
    const root = document.documentElement;
    const from = { x: event.clientX, y: event.clientY };
    let begun = false;

    // Frames take the pointer from the page: while a button is down, they do not.
    root.dataset.widgetDrag = "press";

    const end = (finish) => (last) => {
        if (last.pointerId !== undefined && last.pointerId !== pointer) {
            return;
        }

        removeEventListener("pointermove", moved);
        removeEventListener("pointerup", drop);
        removeEventListener("pointercancel", cancel);
        removeEventListener("keydown", escape, true);
        delete root.dataset.widgetDrag;

        if (begun) {
            finish(last);
        }
    };

    const moved = (next) => {
        if (next.pointerId !== pointer) {
            return;
        }

        // A press that does not move stays a click: the captured pointer would take it from the button.
        if (!begun && Math.hypot(next.clientX - from.x, next.clientY - from.y) >= starts) {
            begun = true;
            grip.setPointerCapture(pointer);
            root.dataset.widgetDrag = "";
        }

        if (begun) {
            onMove(next);
        }
    };

    const drop = end(onDrop);
    const cancel = end(onCancel);

    const escape = (key) => {
        if (key.key === "Escape") {
            key.preventDefault();
            key.stopPropagation();
            cancel(key);
        }
    };

    addEventListener("pointermove", moved);
    addEventListener("pointerup", drop);
    addEventListener("pointercancel", cancel);
    addEventListener("keydown", escape, true);
}

/** The last press moved something: the click that ends it opens nothing. */
let dragged = false;

function startDrag(event, id, from) {
    dragged = false;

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

    const stop = () => {
        cancelAnimationFrame(frame);
        dragging = null;
    };

    follow(event, {
        starts: 4,
        onMove(next) {
            const point = { x: next.clientX, y: next.clientY };
            // Where things were before the app made a little room: a place must not move away from the pointer.
            const room = dragging?.room ?? rooms();
            const { main, list, area } = room;
            const rect = { x: point.x - grab.x, y: point.y - grab.y, ...size };
            const out = outside(point, area);

            dragged = true;
            dragging = {
                id,
                out,
                room,
                dock: out ? null : dockAt(point, main, list),
                rect: next.altKey || out ? rect : snapRect(rect, area, chatColumn()),
            };
            frame ||= requestAnimationFrame(() => {
                frame = 0;
                redraw();
            });
        },
        async onDrop(last) {
            const { dock, out, rect, room } = dragging;

            if (dock) {
                stop();
                move(id, dock);

                return;
            }

            const place = { place: "float", folded: false, float: anchor(rect, room.area) };

            if (out) {
                const { window: old } = widgetOf(id);

                changeWidget(id, {
                    window: {
                        w: size.w,
                        h: size.h,
                        ...old,
                        x: Math.round(last.screenX - grab.x),
                        y: Math.round(last.screenY - grab.y),
                    },
                });

                // A browser that allows no window here, or something that cannot go along: it floats at the edge.
                if (await detach(id)) {
                    stop();
                    redraw();

                    return;
                }
            }

            stop();
            announced = `${nameOf(id)}, ${SAID.float}`;
            raiseWidget(id);
            changeWidget(id, place);
        },
        onCancel() {
            stop();
            redraw();
        },
    });
}

/** The column of the messages and the message box: a float can stand right beside it. */
const chatColumn = () => boxOf(document.querySelector(".pane > .composer-wrap .composer"));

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

function Box({ entry, place, rect, tabs, depth, swap }) {
    const { id } = entry;
    const [menu, setMenu] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [live, setLive] = useState({ online: false, people: [] });
    const [asking, setAsking] = useState(false);
    const draft = draftOf(id);
    const veil = draft ?? veilOf(id);
    const last = useRef({ place, rect });
    const [moving, setMoving] = useState(false);
    const held = dragging?.id === id;
    const visible = place !== "pill" && place !== "tab";
    const win = windows.get(id);
    const inView = visible && !document.hidden;

    useLayoutEffect(() => {
        if (!entry.draft) {
            return watchWidget(id, (next) => {
                setLive(next);
                say(id, {
                    name: next.detail?.thing.name ?? saidOf(id).name,
                    online: next.online,
                    detail: next.detail,
                });

                // Deleted, or not theirs to see any more: what they typed in it goes too. A widget that the person
                // closes keeps that, for the next time it opens in this tab.
                if (next.gone) {
                    closeWidget(id);
                    keepDrafts(store.state.me?.id, id, NOTHING_TYPED);
                }
            });
        }
    }, [id, attempt]);
    // Closed: nothing of it stays, and nothing rings.
    useLayoutEffect(
        () => () => {
            ringAt(id);

            unsay(id);

            for (const each of [carries, asleep, seen, kept]) {
                each.delete(id);
            }
        },
        [id],
    );
    // A mark is there until the person sees the widget.
    useLayoutEffect(() => {
        if (inView && document.hasFocus() && saidOf(id).rang) {
            say(id, { rang: false });
        }
    });

    // Its page starts again. One that does not answer does so all the same.
    const reload = async () => {
        const left = await pages.get(id)?.leave();

        if (left) {
            carries.set(id, left);
        }

        setAttempt((n) => n + 1);
    };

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
        return html`<${Detached} id=${id} version=${entry.version} win=${win} live=${live} attempt=${attempt} />`;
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

    // The replaceable controls sit next to Page. They can neither move the frame in the DOM nor
    // answer a confirmation in it. Even a page's dynamic title and countdown are just mounts.
    const more = () => html`<button
        data-widget-more
        aria-label="More"
        title="More"
        aria-haspopup="menu"
        aria-expanded=${menu}
        onKeyDown=${(event) => event.key === "Escape" && keys(event)}
        onClick=${() => setMenu(!menu)}
    >
        <${Icon} name="more" size=${15} />
    </button>`;

    const describe = () => {
        const { me } = store.state;
        const parts = { More: more };
        const list = (tabs.length > 1 ? tabs : [entry]).map((each) => {
            parts[`title:${each.id}`] = () => nameOf(each.id);

            if (each.id !== id) {
                parts[`short:${each.id}`] = () => html`<${Short} id=${each.id} />`;
            }

            return Object.freeze({
                id: each.id,
                current: each.id === id,
                wants: each.id !== id && wants(each.id),
                offline: !each.draft && saidOf(each.id).online === false,
            });
        });
        const current = () =>
            me && me.id === store.state.me?.id && me.role === store.state.me.role && widgetOf(id);
        const actions = {
            fold: () => current() && fold(id),
            key: (event) => current() && event instanceof window.KeyboardEvent && keys(event),
            tab: (target) => {
                if (
                    !current() ||
                    target === id ||
                    dragged ||
                    !list.some((each) => each.id === target) ||
                    !widgetOf(target)
                ) {
                    return;
                }

                if (place === "sheet") {
                    openSheetOf(target);
                } else {
                    changeWidget(target, {});
                }
            },
        };

        if (place !== "sheet" && !draft) {
            parts.Window = () => html`<button
                aria-label="Open in its own window"
                title="Open in its own window"
                onClick=${() => detach(id)}
            >
                <${Icon} path="M14 5h5v5M19 5l-8 8M11 6H5v13h13v-6" size=${15} />
            </button>`;
        }

        return {
            model: {
                part: "bar",
                available: featureOn("things"),
                id,
                place,
                changing: changing(id),
                tabs: Object.freeze(list),
            },
            actions,
            parts,
            required: ["More"],
        };
    };

    const plain = () => html`<div class="widget-names">
        <button class="widget-tab" aria-current="true" data-tab=${id} onKeyDown=${keys}>
            <span>${nameOf(id)}</span>
        </button>
    </div>
    <div class="widget-do">
        <button onClick=${() => fold(id)}>Fold</button>
        ${more()}
    </div>`;

    return html`<section
        class="widget-box"
        data-id=${id}
        data-place=${place}
        data-part=${visible ? "widgets" : undefined}
        data-swap=${swap || undefined}
        data-held=${held || undefined}
        data-moving=${moving || undefined}
        aria-label=${nameOf(id)}
        inert=${!visible}
        style=${`transform:translate(${box.x}px,${box.y}px);width:${box.w}px;height:${box.h}px;z-index:${held ? 90 : place === "float" ? 20 + depth : 1}`}
        onPointerDownCapture=${() => place === "float" && raiseWidget(id)}
    >
        <header class="widget-bar" onPointerDown=${(event) => (place === "sheet" ? startSwipe(event, id, tabs) : startDrag(event, event.target.closest(".widget-tab")?.dataset.tab ?? id, rect))}>
            ${renderView("core:widget-panel", plain, describe)}
            ${menu && html`<${Menu} id=${id} place=${entry.place} close=${() => setMenu(false)} change=${() => setAsking(true)} reload=${reload} />`}
        </header>
        ${
            !draft &&
            !asleep.has(id) &&
            html`<${Page}
                key="page"
                id=${id}
                version=${entry.version}
                live=${live}
                attempt=${attempt}
                front=${visible}
                view=${{ place: visible ? place : entry.place, width: Math.round(box.w), height: Math.round(box.h - 30), visible: inView }}
            />`
        }
        ${veil && html`<div key="veil" class="widget-veil">${veil.render()}</div>`}
        ${asking && html`<${ChangeWidget} id=${id} name=${saidOf(id).name ?? "Widget"} onDone=${() => setAsking(false)} />`}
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
        openSheetOf(null);
    } else {
        foldWidget(id, true);
        store.set({ widgetSheet: null });
        requestAnimationFrame(() =>
            document
                .querySelector(`.widget-pill[data-id="${id}"], [data-pin="widget:${id}"]`)
                ?.focus({ preventScroll: true }),
        );
    }
}

/** The phone's sheet follows the finger down, and folds when it goes far enough. Sideways, the next widget comes. */
function startSwipe(event, id, tabs) {
    const box = event.currentTarget.closest(".widget-box");
    const from = { x: event.clientX, y: event.clientY };

    dragged = false;

    if (event.target.closest(".widget-do")) {
        return;
    }

    const down = (next) => Math.max(0, next.clientY - from.y);
    const across = (next) => next.clientX - from.x;
    const sideways = (next) => tabs.length > 1 && Math.abs(across(next)) > down(next);

    follow(event, {
        starts: 6,
        onMove(next) {
            dragged = true;
            box.style.setProperty("--pull", sideways(next) ? "0px" : `${down(next)}px`);
        },
        onDrop(next) {
            box.style.removeProperty("--pull");

            if (sideways(next) && Math.abs(across(next)) > 40) {
                const at = tabs.findIndex((each) => each.id === id) + (across(next) < 0 ? 1 : -1);

                openSheetOf(tabs[(at + tabs.length) % tabs.length].id);
            } else if (down(next) > 80) {
                openSheetOf(null);
            }
        },
        onCancel: () => box.style.removeProperty("--pull"),
    });
}

/** Where a widget would show with this entry, as its dock may have no room. */
function placeWith(next) {
    const layout = widgets();
    const others = layout.widgets.map((each) => (each.id === next.id ? next : each));

    return shownNow({ ...layout, widgets: others }).place(next);
}

function unfold(entry) {
    if (PHONE.matches) {
        openSheetOf(entry.id);
    } else if (placeWith({ ...entry, folded: false }) === "pill") {
        // Its dock has no room: it opens over the app.
        changeWidget(entry.id, { place: "float", folded: false });
    } else {
        changeWidget(entry.id, { folded: false });
    }
}

/**
 * The open widgets as the rail of a large touch screen has them, in place of the pills: `open` folds one that shows, or
 * opens one that does not.
 */
export function railWidgets() {
    const layout = widgets();

    if (!TOUCH_WIDE.matches || layout.widgets.length === 0) {
        return [];
    }

    const { place } = shownNow(layout);

    return layout.widgets.map((entry) => {
        const { id } = entry;
        const at = place(entry);
        // One behind another in a dock comes to the front, and one in a window of its own gets the focus.
        const shown = at !== "pill" && (!DOCKS.includes(at) || activeIn(at, layout) === id);

        const open = () => {
            if (at === "pill") {
                unfold(entry);
            } else if (shown && at !== "window") {
                fold(id);
            } else {
                openWidget(id, entry.version);
            }
        };

        return { id, name: nameOf(id), shown, open };
    });
}

function Pill({ entry }) {
    const { id } = entry;
    const short = saidOf(id).short;

    const open = () => {
        if (dragged) {
            dragged = false;
        } else {
            unfold(entry);
        }
    };

    return html`<button
        class="widget-pill"
        data-id=${id}
        data-tone=${short?.tone}
        data-wants=${wants(id) || undefined}
        title=${wants(id) ? "Needs you" : undefined}
        onPointerDown=${(event) => startDrag(event, id, boxOf(event.currentTarget))}
        style=${short?.progress === null || !short ? undefined : `--done:${short.progress}`}
        onClick=${open}
    >
        ${renderView(
            "core:widget-panel",
            () => html`<span>${nameOf(id)}</span>`,
            () => ({
                model: { part: "pill", id, available: featureOn("things") },
                parts: { Title: () => nameOf(id), Short: () => html`<${Short} id=${id} />` },
            }),
        )}
    </button>`;
}

// ─── The layer ───────────────────────────────────────────────────────────────────

/** Where a drag can let go: the place under the pointer, and only a hint of the others. */
function Places({ layout }) {
    const { room, dock } = dragging;
    const rects = dockRectsNow(layout, room);

    return Object.entries(rects).map(
        ([each, { x, y, w, h }]) => html`<div
            key=${each}
            class="widget-place"
            data-dock=${each}
            data-on=${each === dock || undefined}
            style=${`left:${x}px;top:${y}px;width:${w}px;height:${h}px`}
        ></div>`,
    );
}

/** This many pills stand in a row on a computer. More become one with their number. */
const PILLS = 4;

function Pills({ pills, style }) {
    const [all, setAll] = useState(false);
    const many = !PHONE.matches && pills.length > PILLS;

    return html`<div class="widget-pills" data-all=${(many && all) || undefined} style=${style}>
        ${(!many || all) && pills.map((each) => html`<${Pill} key=${each.id} entry=${each} />`)}
        ${
            many &&
            html`<button
                class="widget-pill"
                aria-expanded=${all}
                data-wants=${(!all && pills.some((each) => wants(each.id))) || undefined}
                onClick=${() => setAll(!all)}
            ><i></i><span>${all ? "Fewer" : `${pills.length} widgets`}</span></button>`
        }
    </div>`;
}

// ─── Sleep ───────────────────────────────────────────────────────────────────────

const resting = new Set();
/** Until when a widget is left awake that has something a new page would not: a recording, or a password. */
const kept = new Map();
const TRY_AGAIN_MS = 60_000;

/** Close the pages of hidden widgets above the number that may run. What they show folded stays, and counts down. */
function restPages(places) {
    const now = Date.now();
    const awake = [];

    for (const [id, place] of places) {
        const visible = place !== "pill" && place !== "tab";

        if (visible || !seen.has(id)) {
            seen.set(id, visible ? now : 0);
        }

        if (!asleep.has(id) && !resting.has(id)) {
            awake.push({
                id,
                visible: visible || kept.get(id) > now,
                seen: seen.get(id),
            });
        }
    }

    for (const id of toSleep(awake, PHONE.matches ? AWAKE.phone : AWAKE.wide)) {
        void rest(id);
    }
}

async function rest(id) {
    resting.add(id);
    const before = seen.get(id);
    const left = await pages.get(id)?.leave();

    resting.delete(id);

    if (left?.held || left?.lost) {
        // It has something that a new page would not: another one sleeps.
        kept.set(id, Date.now() + TRY_AGAIN_MS);
        redraw();
    } else if (widgetOf(id) && seen.get(id) === before) {
        if (left) {
            carries.set(id, left);
        }

        asleep.add(id);
        redraw();
    }
}

/** What the layer itself writes on the root: no reason to measure again. */
const OURS = new Set(["style", "data-docks", "data-pills", "data-focus", "data-widget-drag"]);

/** Frames keep their place in the page for life: the order they first opened in, which nothing sorts again. */
const pageOrder = [];

export function WidgetLayer() {
    const layout = widgets();
    const [, tick] = useState(0);
    const shownPlaces = useRef(new Map());
    const lastSheet = useRef(null);
    const open = layout.widgets.length > 0;

    useLayoutEffect(() => publishDocks(layout));
    // The app's own layout says where the slots are, after it drew.
    useLayoutEffect(() => {
        if (!open) {
            return;
        }

        const again = () => {
            forgetRooms();
            tick((n) => n + 1);
        };

        const observer = new ResizeObserver(again);

        const watch = () => {
            for (const each of document.querySelectorAll(
                ".layout, .layout > *, .sidebar-clip > *, .composer-wrap",
            )) {
                observer.observe(each);
            }
        };

        // A panel or a list that comes, goes, or changes its side.
        const changes = new MutationObserver((all) => {
            if (all.some(({ attributeName }) => !OURS.has(attributeName))) {
                watch();
                again();
            }
        });

        watch();
        forgetRooms();
        watched = true;

        for (const each of document.querySelectorAll(".layout, .sidebar-clip")) {
            changes.observe(each, { childList: true });
        }

        changes.observe(document.documentElement, { attributes: true });

        addEventListener("resize", again);
        addEventListener("focus", again);
        window.visualViewport?.addEventListener("resize", again);
        window.visualViewport?.addEventListener("scroll", again);
        document.addEventListener("visibilitychange", again);
        PHONE.addEventListener("change", again);

        return () => {
            watched = false;
            forgetRooms();
            changes.disconnect();
            observer.disconnect();
            removeEventListener("resize", again);
            removeEventListener("focus", again);
            window.visualViewport?.removeEventListener("resize", again);
            window.visualViewport?.removeEventListener("scroll", again);
            document.removeEventListener("visibilitychange", again);
            PHONE.removeEventListener("change", again);
        };
    }, [open, store.state.conversationId, store.state.board, layout]);

    const sheetId = store.state.widgetSheet;
    const sheet = PHONE.matches && widgetOf(sheetId, layout) !== undefined;

    useBack(sheet, () => openSheetOf(null));
    useLayoutEffect(() => {
        if (open && !dragging) {
            restPages(shownPlaces.current);
        }
    });

    if (!open) {
        return null;
    }

    for (const { id } of layout.widgets) {
        if (!pageOrder.includes(boxKey(id))) {
            pageOrder.push(boxKey(id));
        }
    }

    shownPlaces.current.clear();

    const { place: placeOf } = shownNow(layout);
    const room = rooms();
    const { main, area } = room;
    const rects = dockRectsNow(layout, room);
    const places = new Map(layout.widgets.map((each) => [each.id, placeOf(each)]));
    const pills = layout.widgets.filter(
        (each) => places.get(each.id) === "pill" && each.id !== dragging?.id,
    );
    const pane = boxOf(document.querySelector(".layout .pane")) ?? main;
    const wrap = boxOf(document.querySelector(".pane > .composer-wrap"));
    const composer = chatColumn();
    // In the room that the message box leaves above it (`data-pills`, widgets.css), so no line of the chat is under them.
    const right = innerWidth - (composer ? composer.x + composer.w : pane.x + pane.w - 16);
    const bottom = innerHeight - (wrap ? wrap.y + 40 : pane.y + pane.h - 10);
    const swap = sheet && lastSheet.current !== null && lastSheet.current !== sheetId;
    const screen = { w: innerWidth, h: innerHeight };
    const eye = window.visualViewport;
    const view = eye ? { y: eye.offsetTop, h: eye.height } : { y: 0, h: innerHeight };
    const beside = composer && besideRect(area, composer);

    // Where a float opens with no room beside the chat: over its text, but not over the message box.
    const over = wrap ? { ...area, h: Math.max(200, wrap.y - area.y) } : area;

    lastSheet.current = sheet ? sheetId : null;

    return html`<div class="widget-layer" data-part="widgets">
        ${sheet && html`<div class="widget-scrim" onClick=${() => fold(sheetId)}></div>`}
        ${dragging && html`<${Places} layout=${layout} />`}
        ${
            pills.length > 0 &&
            !sheet &&
            !TOUCH_WIDE.matches &&
            html`<${Pills} pills=${pills} style=${`right:${right}px;bottom:${bottom}px;max-width:${pane.w - 32}px`} />`
        }
        <div class="widget-boxes">
            ${pageOrder
                .map((key) => layout.widgets.find((each) => boxKey(each.id) === key))
                .filter(Boolean)
                .map((entry) => {
                    const { id } = entry;
                    let place = places.get(id);
                    let tabs = DOCKS.includes(place)
                        ? layout.widgets.filter((each) => places.get(each.id) === place)
                        : [];
                    let rect;

                    if (dragging?.id === id) {
                        rect = dragging.rect;
                        place = "float";
                    } else if (place === "sheet") {
                        rect = sheetRect(screen, view);
                        tabs = layout.widgets;
                    } else if (DOCKS.includes(place)) {
                        rect = rects[place];

                        const front = tabs.filter((each) => each.id !== dragging?.id);

                        if (activeIn(place, { ...layout, widgets: front }) !== id) {
                            place = "tab";
                        }
                    } else {
                        rect = entry.float
                            ? floatRect(entry.float, area)
                            : (beside ?? floatRect({ dy: 12 }, over));
                    }

                    shownPlaces.current.set(id, place);

                    // Asked for: its page starts again, with what it had.
                    if (place !== "pill" && place !== "tab") {
                        asleep.delete(id);
                    }

                    return html`<${Box}
                        key=${boxKey(id)}
                        entry=${entry}
                        place=${place}
                        rect=${rect}
                        tabs=${tabs}
                        swap=${swap && place === "sheet"}
                        depth=${layout.widgets.indexOf(entry)}
                    />`;
                })}
        </div>
        <p class="widget-said" role="status">${announced}</p>
    </div>`;
}
