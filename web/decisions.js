// The host's Decisions surface (beta 5 design §2.8): what waits on a person (approvals, questions, `ui` waits, the
// approvals of subagents and linked sessions) and Stop, for each open session. The host mounts it in the app's shell,
// outside every replacement layout and every view's output. A view never draws or holds the decisions itself.
//
// Where it draws:
// - nowhere, while the host's own transcript and message box show them on screen (the look of beta 4);
// - at `parts.DecisionsAnchor`, where a whole-window view asks for it;
// - else in the app's shell, at the top of the window.
// When something waits, the host checks that the person can use the surface: it shows, and no view clips or covers any of
// its buttons. Only the host's own layers (`host-layers.js`) may be over it. If the check fails, the host draws it in
// its own modal dialog, in the browser's top layer, over everything, and a notice says so. Escape leaves the page usable
// with the surface still over it. What only offers Stop does not hold the page: it is over everything, and modal only
// where a view's own modal dialog blocks it. An enabled module's browser code runs in this page with the person's
// rights: the surface holds against views that replace, cover, clip or fail, and is not a wall against hostile module
// code.
//
// `transcript-approvals.js` (Track B2) owns what a card says and does. This module only mounts `ApprovalCard` with its
// frozen props (`beta5-contracts.md`).
import { h, render } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { CallAnswer, TileCall } from "./call-parts.js";
import { inHostLayer, openHostModals } from "./host-layers.js";
import { useOnScreen } from "./on-screen.js";
import {
    accountCovered,
    actions,
    api,
    attempt,
    canSteer,
    navigate,
    notify,
    store,
    viewSynced,
} from "./store.js";
import { SurfaceCard } from "./surfaces.js";
import { ApprovalCard } from "./transcript-approvals.js";
import { html } from "./ui.js";

/** How often the host looks again while something waits: a view can hide the surface with no draw of the app's. */
const CHECK_MS = 700;
/** The least of the surface that must show, in pixels: a sliver is not visible. */
const MIN_SHOWN = { width: 120, height: 24 };

// ─── Anchors ──────────────────────────────────────────────────────────────────────

/** The places that whole-window views drew with `parts.DecisionsAnchor`, the newest last. */
const anchors = [];
const anchorListeners = new Set();
const anchorsChanged = () => anchorListeners.forEach((listener) => listener());

/**
 * `parts.DecisionsAnchor` of a whole-window view: the place where the host draws its Decisions surface. It draws an
 * empty box; the surface goes into it while something waits. A view that draws `BuiltIn` can also draw it.
 */
export function DecisionsAnchor() {
    const place = useRef(null);

    useLayoutEffect(() => {
        const element = place.current;

        anchors.push(element);
        anchorsChanged();

        return () => {
            anchors.splice(anchors.indexOf(element), 1);
            anchorsChanged();
        };
    }, []);

    return html`<div class="decisions-anchor" data-part="decisions-anchor" ref=${place}></div>`;
}

// ─── Visibility ───────────────────────────────────────────────────────────────────

/** The part of `box` that the window shows. */
function inViewport(box) {
    const left = Math.max(0, box.left);
    const top = Math.max(0, box.top);
    const right = Math.min(innerWidth, box.right);
    const bottom = Math.min(innerHeight, box.bottom);

    return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/**
 * Whether `element` is really visible: connected, not hidden (display, visibility, opacity, `hidden`), in the viewport,
 * not clipped to a sliver, and at the center of what shows, not under something else. `host` allows the host's own
 * layers over it: the person opened them, and closing one shows it again.
 */
export function reallyVisible(element, { host = true } = {}) {
    if (!element?.isConnected) {
        return false;
    }

    if (
        element.checkVisibility &&
        !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    ) {
        return false;
    }

    const box = element.getBoundingClientRect();
    let shown = inViewport(box);

    // Each box around it that clips what overflows it.
    for (let node = element.parentElement; node; node = node.parentElement) {
        const style = getComputedStyle(node);

        if (style.position === "fixed") {
            break;
        }

        if (
            style.overflowX !== "visible" ||
            style.overflowY !== "visible" ||
            style.clipPath !== "none"
        ) {
            const clip = node.getBoundingClientRect();
            const left = Math.max(shown.left, clip.left);
            const top = Math.max(shown.top, clip.top);
            const right = Math.min(shown.right, clip.right);
            const bottom = Math.min(shown.bottom, clip.bottom);

            shown = { left, top, right, bottom, width: right - left, height: bottom - top };
        }
    }

    if (
        shown.width < Math.min(box.width, MIN_SHOWN.width) ||
        shown.height < Math.min(box.height, MIN_SHOWN.height) ||
        shown.width < 1 ||
        shown.height < 1
    ) {
        return false;
    }

    const hit = document.elementFromPoint(
        (shown.left + shown.right) / 2,
        (shown.top + shown.bottom) / 2,
    );

    return hit !== null && (element.contains(hit) || (host && inHostLayer(hit)));
}

/** What a person presses or fills in to decide. */
const CONTROLS = "button, a[href], select, textarea";

/**
 * Where the center of `control` is once the person scrolls the boxes around it, and the outermost box that must scroll
 * (null for none). Null where a box outside `root` that does not scroll cuts it off. A control that the host's own
 * design folds away, inside `root`, gives `{ folded: true }`.
 */
function scrolledTo(control, root) {
    const box = control.getBoundingClientRect();
    let x = (box.left + box.right) / 2;
    let y = (box.top + box.bottom) / 2;
    let scroller = null;

    /** 1 axis: the same place, the nearest one that scrolling gives, or null. */
    const along = (at, size, start, end, scrolls) => {
        if (at >= start && at <= end) {
            return at;
        }

        const half = Math.min(size, end - start) / 2;

        return scrolls ? (at < start ? start + half : end - half) : null;
    };

    for (let node = control.parentElement; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        const clips =
            style.overflowX !== "visible" ||
            style.overflowY !== "visible" ||
            style.clipPath !== "none";

        if (clips) {
            const clip = node.getBoundingClientRect();
            const scrollsX = /auto|scroll/.test(style.overflowX);
            const scrollsY = /auto|scroll/.test(style.overflowY);
            const nextX = along(x, box.width, clip.left, clip.right, scrollsX);
            const nextY = along(y, box.height, clip.top, clip.bottom, scrollsY);

            if (nextX === null || nextY === null) {
                return node !== root && root.contains(node) ? { folded: true } : null;
            }

            if (nextX !== x || nextY !== y) {
                x = nextX;
                y = nextY;
                scroller = node;
            }
        }

        if (style.position === "fixed") {
            break;
        }
    }

    return { x, y, scroller };
}

/** The controls in `root` that are drawn. */
const controlsIn = (root) =>
    [...root.querySelectorAll(CONTROLS)].filter(
        (each) =>
            each.getClientRects().length > 0 &&
            (each.checkVisibility?.({ checkVisibilityCSS: true }) ?? true),
    );

/** Whether the surface shows and the person can reach each of its controls, now or by scrolling. */
function usable(surface) {
    const reached = (control) => {
        const box = control.getBoundingClientRect();
        const now = document.elementFromPoint(
            (box.left + box.right) / 2,
            (box.top + box.bottom) / 2,
        );

        if (surface.contains(now)) {
            return true;
        }

        // Cut off comes first: a notice of the host's over the place must not hide that.
        const spot = scrolledTo(control, surface);

        if (spot === null || spot.folded) {
            return spot !== null;
        }

        const hit = document.elementFromPoint(spot.x, spot.y);

        return hit !== null && (Boolean(spot.scroller?.contains(hit)) || inHostLayer(hit));
    };

    return reallyVisible(surface) && controlsIn(surface).every(reached);
}

// ─── What waits ───────────────────────────────────────────────────────────────────

/** The `ui` cards that wait for someone in the session's view. */
const uiWaits = (view) =>
    Object.values(view.surfaces ?? {}).filter(
        (each) => each.status === "open" && each.waiting && typeof each.callId === "string",
    );

/**
 * What waits in the session this tab shows, and in the other open sessions (`panes`: their ids). `approvals`, `ui` and
 * `busy` are this session's; `linked` the sessions it started that wait; `agents` how many of its subagents wait;
 * `others` the open sessions that wait or work.
 */
export function waitingNow(state = store.state, panes = []) {
    const { conversationId: id, view, sessions = [] } = state;
    const here = id !== null && view.conversation?.id === id && viewSynced(id);
    const session = sessions.find((each) => each.id === id);
    const others = panes
        .filter((pane) => pane !== id)
        .map((pane) => sessions.find((each) => each.id === pane))
        .filter(
            (each) =>
                each &&
                !each.archived &&
                (each.waiting || each.busy || (each.subagents?.waiting ?? 0) > 0),
        );

    return {
        id,
        approvals: here ? (view.approvals ?? []) : [],
        ui: here ? uiWaits(view) : [],
        busy: here && Boolean(view.live?.busy),
        linked: sessions.filter(
            (each) => !each.archived && each.waiting && each.linkedFrom?.id === id,
        ),
        agents: session?.subagents?.waiting ?? 0,
        others,
    };
}

/**
 * The workspace's `model.waiting` and `model.needsYou` (design §2.8): for each open session with a decision waiting,
 * how many; and those that this person can answer.
 */
export function waitingModel(state, panes) {
    const now = waitingNow(state, panes);
    const waiting = {};

    if (now.id !== null) {
        const count = now.approvals.length + now.ui.length + now.agents + now.linked.length;

        if (count > 0) {
            waiting[now.id] = count;
        }
    }

    for (const session of now.others) {
        const count = (session.waiting ? 1 : 0) + (session.subagents?.waiting ?? 0);

        if (count > 0) {
            waiting[session.id] = count;
        }
    }

    const ids = Object.keys(waiting).map(Number);

    return {
        waiting: Object.freeze(waiting),
        needsYou: Object.freeze(canSteer() ? ids : []),
    };
}

// ─── The surface ──────────────────────────────────────────────────────────────────

/** 1 call that waits, as the server's short form gives it (a peek's): the call, Deny, and Allow or Open. */
function PeekCall({ approval }) {
    return html`<div class="decisions-call" data-part="decisions-call">
        <${TileCall} approval=${approval} compact=${false} />
        <${CallAnswer} approval=${approval} name="peek-actions" />
    </div>`;
}

const stopSession = (id) =>
    attempt(() => (id === store.state.conversationId ? actions.abort() : api(`c/${id}/abort`, {})));

/** Another open session that waits or works and does not show: its calls (from its peek), Open, and Stop. */
function OtherSession({ session, peek }) {
    const approvals = peek?.approvals ?? [];

    return html`<div class="decisions-session" data-peek=${session.id} data-part="decisions-session">
        <div class="decisions-line">
            <strong class="decisions-title">${session.title || "Session"}</strong>
            <span class="decisions-fill"></span>
            <button class="button small" onClick=${() => navigate(session.id)}>Open</button>
            ${
                session.busy &&
                canSteer() &&
                html`<button
                    class="button small deny"
                    aria-label=${`Stop ${session.title || "the session"}`}
                    onClick=${() => stopSession(session.id)}
                >
                    Stop
                </button>`
            }
        </div>
        ${approvals.map(
            (approval) => html`<${PeekCall} key=${approval.id} approval=${approval} />`,
        )}
    </div>`;
}

/** What the surface holds: each part only where the host's own transcript and message box do not show it. */
function Body({ now, cards, stop, peeks, where }) {
    const frame = useRef(null);
    const agents = (peeks[now.id]?.approvals ?? []).filter(
        (approval) => approval.conversationId !== now.id,
    );

    useOnScreen(frame);

    return html`<div
        class="decisions-body"
        ref=${frame}
        data-where=${where}
        style="display:flex;flex-direction:column;gap:8px"
    >
        ${
            // First: Stop shows even when what waits is longer than the surface.
            stop &&
            html`<div class="decisions-line">
                <span class="muted small">Pi is working</span>
                <span class="decisions-fill"></span>
                <button
                    class="button small deny"
                    data-part="decisions-stop"
                    aria-label="Stop"
                    onClick=${() => stopSession(now.id)}
                >
                    Stop
                </button>
            </div>`
        }
        ${
            cards &&
            now.approvals.map(
                (approval, index) => html`<${ApprovalCard}
                    key=${approval.id}
                    approval=${approval}
                    section=${`decision-${index}`}
                />`,
            )
        }
        ${
            cards &&
            now.ui.map(
                (surface) => html`<${SurfaceCard}
                    key=${surface.callId}
                    conversationId=${now.id}
                    callId=${surface.callId}
                />`,
            )
        }
        ${
            cards &&
            now.agents > 0 &&
            html`<div class="decisions-session" data-peek=${now.id} data-part="decisions-agents">
                <div class="decisions-line">
                    <strong class="decisions-title">
                        ${now.agents === 1 ? "A subagent waits" : `${now.agents} subagents wait`}
                    </strong>
                    <span class="decisions-fill"></span>
                    <button
                        class="button small"
                        onClick=${() => {
                            stepBack();
                            store.set({ board: "subagents", boardAgents: null });
                        }}
                    >
                        Open
                    </button>
                </div>
                ${agents.map(
                    (approval) => html`<${PeekCall} key=${approval.id} approval=${approval} />`,
                )}
            </div>`
        }
        ${
            cards &&
            now.linked.map(
                (session) => html`<div class="decisions-line" key=${session.id}>
                    <strong class="decisions-title">${session.title || "Session"} waits</strong>
                    <span class="decisions-fill"></span>
                    <button class="button small" onClick=${() => navigate(session.id)}>Open</button>
                </div>`,
            )
        }
        ${now.others.map(
            (session) =>
                html`<${OtherSession} key=${session.id} session=${session} peek=${peeks[session.id]} />`,
        )}
    </div>`;
}

/** The surface's own element: 1 for this tab, moved between its places and never drawn by a view. */
let element = null;

function surfaceElement() {
    if (element === null) {
        element = document.createElement("section");
        element.className = "decisions";
        element.dataset.part = "decisions";
        element.setAttribute("aria-label", "Decisions");
        element.setAttribute("role", "region");
    }

    return element;
}

// The shell's place: at the top of the window, over the view, as wide as a card. Not at the bottom, where a view's
// message box usually is.
const SHELL_STYLE = [
    "position:fixed",
    "left:50%",
    "transform:translateX(-50%)",
    "top:calc(8px + env(safe-area-inset-top, 0px))",
    "width:min(640px, calc(100vw - 24px))",
    "max-height:50vh",
    "overflow:auto",
    "z-index:60",
    "padding:8px",
    "border-radius:var(--r-card, 12px)",
    "background:var(--panel, Canvas)",
    "box-shadow:0 8px 32px rgb(0 0 0 / 30%)",
].join(";");
// The top layer: the same box in the host's own dialog, which no style of a view's can hide.
const TOP_STYLE = [
    SHELL_STYLE,
    "display:block !important",
    "visibility:visible !important",
    "opacity:1 !important",
    "pointer-events:auto !important",
].join(";");
// The dialog itself draws nothing: only the surface in it shows.
const COVER_STYLE = [
    "display:block !important",
    "visibility:visible !important",
    "opacity:1 !important",
    "position:fixed",
    "inset:0 auto auto 0",
    "width:0",
    "height:0",
    "margin:0",
    "border:0",
    "padding:0",
    "overflow:visible",
    "background:none",
    "outline:0",
].join(";");

const ANCHOR_STYLE = "display:flex;flex-direction:column;gap:8px";

/** The host's own dialog for the top layer, and how it is open: "modal", "popover" (the page stays usable), or null. */
let cover = null;
let level = null;

/** Leave the page usable, with the surface still over it (`Decisions` sets it). */
let stepBack = () => {};

function coverElement() {
    if (cover !== null) {
        return cover;
    }

    cover = document.createElement("dialog");
    cover.dataset.part = "decisions-top";
    cover.setAttribute("aria-label", "Decisions");
    cover.setAttribute("style", COVER_STYLE);
    // The dialog takes the focus, not its first button: a key meant for the message box must not answer.
    cover.tabIndex = -1;
    cover.autofocus = true;
    cover.addEventListener("cancel", (event) => {
        if (event.target === cover) {
            event.preventDefault();
            stepBack();
        }
    });
    // Escape or Back can close a modal dialog in spite of `cancel`.
    cover.addEventListener("close", () => {
        if (level === "modal" && !cover.open) {
            stepBack();
        }
    });
    // The browser keeps Tab in a modal dialog. The app's own keys for these are for what is under it.
    cover.addEventListener("keydown", (event) => {
        if (level === "modal" && (event.key === "Tab" || event.key === "Escape")) {
            event.stopPropagation();
        }
    });

    return cover;
}

function lowerCover() {
    level = null;

    if (cover?.matches(":popover-open")) {
        cover.hidePopover();
    }

    cover?.removeAttribute("popover");

    if (cover?.open) {
        cover.close();
    }
}

/** Open the dialog as the last of the top layer, over what a view opened there. */
function raiseCover(next) {
    const typing = cover.contains(document.activeElement) ? document.activeElement : null;

    lowerCover();

    if (next === "modal") {
        cover.showModal();
        (typing ?? cover).focus({ preventScroll: true });
    } else {
        cover.setAttribute("popover", "manual");
        cover.showPopover?.();
        typing?.focus({ preventScroll: true });
    }

    level = next;
}

/** Put the surface in `place` ("anchor", "shell" or "top"), or take it out (null). `modal`: how "top" opens. */
function placeSurface(place, anchor, modal) {
    const surface = surfaceElement();

    if (place !== "top") {
        lowerCover();
    }

    if (place === null) {
        surface.remove();
    } else if (place === "anchor") {
        surface.setAttribute("style", ANCHOR_STYLE);

        if (surface.parentNode !== anchor) {
            anchor.append(surface);
        }
    } else if (place === "shell") {
        surface.setAttribute("style", SHELL_STYLE);

        if (surface.parentNode !== document.body) {
            document.body.append(surface);
        }
    } else {
        const box = coverElement();
        const next = modal ? "modal" : "popover";

        surface.setAttribute("style", TOP_STYLE);

        if (surface.parentNode !== box) {
            box.append(surface);
        }

        // Out of every view's boxes: a box that is not displayed hides what is in it, the top layer too.
        if (box.parentNode !== document.body) {
            document.body.append(box);
        }

        if (!box.matches(next === "modal" ? ":modal" : ":popover-open")) {
            raiseCover(next);
        }
    }

    if (place !== "top") {
        cover?.remove();
    }

    if (place !== null) {
        surface.dataset.place = place;
    }
}

/** How many decisions wait in the session this tab shows. */
const waitingHere = (now) => now.approvals.length + now.ui.length + now.agents + now.linked.length;

/** Whether a view's box cuts off a control of a waiting card in the host's transcript, where no scrolling brings it. */
const cutOff = (scroller) =>
    [...scroller.querySelectorAll('[data-part="approval"], .surf')]
        .flatMap(controlsIn)
        .some((control) => scrolledTo(control, scroller) === null);

/**
 * Whether the host's own transcript shows this session's decisions on screen, and its message box shows Stop. With a
 * transcript that no view replaced or hid, the surface keeps out of the way, as in beta 4.
 */
function hostShows(now) {
    const scroller = document.querySelector('[data-part="transcript"]')?.closest("main.scroller");
    const cards = waitingHere(now) === 0 || (reallyVisible(scroller) && !cutOff(scroller));
    const stop =
        !now.busy ||
        [...document.querySelectorAll(".composer-wrap .stop-button")].some((each) =>
            reallyVisible(each),
        );

    return { cards, stop };
}

/**
 * The surface, mounted once in the app's shell (`app.js`), outside every view. `view`: the key of the whole-window view,
 * so a new view is checked afresh. The other open sessions are the panes that the view draws (`data-open-session`).
 */
export function Decisions({ view = "" }) {
    const state = store.state;
    const [, redraw] = useState(0);
    // The top-layer fallback: the `key` it is for, whether it is modal, and whether the person left the modal one.
    const top = useRef(null);
    // The host's sheets, launcher and drawer that are open, and how many times that changed: each change is a new check.
    const layers = useRef({ open: [], changes: 0, at: 0 });
    const shown = useRef({ cards: true, stop: true });
    // The other open sessions that no pane of this window shows: the surface holds what waits in them.
    const unseen = useRef([]);
    const now = waitingNow(state, unseen.current);
    const others = now.others;
    const need = {
        cards: !shown.current.cards,
        stop: now.busy && canSteer() && !shown.current.stop,
    };
    const waits =
        (need.cards && waitingHere(now) > 0) ||
        others.some((each) => each.waiting || (each.subagents?.waiting ?? 0) > 0);
    const anything = waits || need.stop || others.length > 0;
    // The fallback lasts until the view, the session, or whether someone must decide changes. The next decision in a row
    // does not move the surface under the person's hand.
    const key = JSON.stringify([view, now.id, waits, layers.current.changes]);
    const anchor = anchors.at(-1);
    const place = !anything
        ? null
        : top.current?.key === key
          ? "top"
          : anchor?.isConnected
            ? "anchor"
            : "shell";

    useEffect(() => {
        const listener = () => redraw((count) => count + 1);

        anchorListeners.add(listener);

        return () => anchorListeners.delete(listener);
    }, []);

    stepBack = () => {
        if (place === "top" && top.current?.modal) {
            top.current = { key, modal: false, left: true };
            redraw((count) => count + 1);
        }
    };

    // Draw, then place.
    useLayoutEffect(() => {
        const surface = surfaceElement();

        if (place === null) {
            render(null, surface);
            placeSurface(null);

            return;
        }

        render(
            h(Body, {
                now,
                cards: need.cards,
                stop: need.stop,
                peeks: state.peeks ?? {},
                where: place,
            }),
            surface,
        );
        placeSurface(place, anchor, top.current?.modal);
    });

    // Look: what the host shows itself, the panes, and whether the surface really shows. Again while something waits.
    useEffect(() => {
        let frame = 0;

        const look = () => {
            frame = 0;

            // Nobody can answer until the server says who is signed in.
            if (accountCovered()) {
                return;
            }

            const open = openHostModals();
            const moved =
                open.length !== layers.current.open.length ||
                open.some((each, index) => each !== layers.current.open[index]);

            if (moved) {
                layers.current = {
                    open,
                    changes: layers.current.changes + 1,
                    at: performance.now(),
                };
            }

            const host = hostShows(now);
            const notShown = panesNotShown();
            const changed =
                moved ||
                host.cards !== shown.current.cards ||
                host.stop !== shown.current.stop ||
                String(notShown) !== String(unseen.current);

            shown.current = host;
            unseen.current = notShown;

            if (changed) {
                redraw((count) => count + 1);

                return;
            }

            const surface = surfaceElement();

            if (place === null) {
                top.current = null;

                return;
            }

            // A sheet the person opened comes first, also while it still slides in: closing it is a new check.
            const aside =
                place !== "top" &&
                open.length > 0 &&
                (performance.now() - layers.current.at < CHECK_MS ||
                    open.some((each) => reallyVisible(each)));

            if (aside || usable(surface)) {
                return;
            }

            const asks = waits && canSteer() && surface.querySelector(CONTROLS) !== null;

            if (place !== "top") {
                top.current = { key, modal: asks, left: false };
                notify(
                    "info",
                    "A view hid what waits for you, so Pi Pocket shows it on top of the view.",
                );
            } else if (top.current.modal) {
                // A view opened a dialog of its own over it.
                raiseCover("modal");

                return;
            } else if (asks || !top.current.left) {
                top.current = { key, modal: true, left: false };
            } else {
                return;
            }

            redraw((count) => count + 1);
        };

        const soon = () => {
            frame ||= requestAnimationFrame(look);
        };

        soon();

        const looks =
            waitingHere(now) > 0 ||
            now.busy ||
            others.length > 0 ||
            document.querySelector("[data-open-session]") !== null;
        const timer = looks ? setInterval(soon, CHECK_MS) : 0;

        addEventListener("resize", soon);
        addEventListener("scroll", soon, true);

        return () => {
            cancelAnimationFrame(frame);
            clearInterval(timer);
            removeEventListener("resize", soon);
            removeEventListener("scroll", soon, true);
        };
    });

    return null;
}

/**
 * The other sessions open in interactive panes of this window (`app.js` marks each with `data-open-session`) whose pane
 * does not show them: a pane's frame has its own surface inside, and must be visible on this page. Sorted ids. A
 * read-only reader (`pane:<id>`) is no open session: the person acts in no pane of it.
 */
function panesNotShown() {
    const ids = new Set();

    for (const mark of document.querySelectorAll("[data-open-session]")) {
        const id = Number(mark.dataset.openSession);
        const frame = mark.querySelector('iframe[name^="pocket-session-"]');

        if (Number.isSafeInteger(id) && (!frame || !reallyVisible(frame))) {
            ids.add(id);
        }
    }

    return [...ids].sort((a, b) => a - b);
}
