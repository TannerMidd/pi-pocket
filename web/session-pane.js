// Each visible mount owns a host document: its own tab, connection, route stack and editor.
// Same origin separates state, not trust. There is no command channel into a pane, and the
// workspace never gets the frame, a document, approval callbacks or any part of a draft.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { panePrefix } from "./pane-context.js";
import { sessionVisit, store, uid } from "./store-state.js";
import { html } from "./ui.js";

// Leave room for the outer connection and ordinary requests on HTTP/1. Readers use the outer
// connection. An extra slot that did not fit can take the next place that becomes free.
const mounts = new Set();

function allocate() {
    let remaining = 3;

    for (const mount of mounts) {
        mount.show(!mount.visible || mount.failed ? "hidden" : remaining-- > 0 ? "live" : "full");
    }
}

// A tab can switch a mount and request focus in the same click. Wait for its first report,
// but do not steal focus from a person who has since clicked or typed elsewhere.
let requested;

function focus(entry) {
    if (requested?.id === entry.id && entry.visible && entry.frame.current) {
        if (!requested.visit.aborted && requested.from === document.activeElement) {
            entry.frame.current.focus();
        }

        requested = null;
    }
}

export function focusPane(id) {
    const request = { id, visit: sessionVisit(), from: document.activeElement };

    requested = request;

    for (const entry of mounts) {
        focus(entry);
    }

    // A request is only for a current or just-mounting session.
    setTimeout(() => {
        if (requested === request) {
            requested = null;
        }
    }, 3000);
}

// Only the listed public destination. A home, index, PiP, subagent or missing route names none.
export function paneRoutes(sessions) {
    const routes = {};

    for (const { id, route } of mounts) {
        if (route !== undefined && sessions.some((item) => item.id === id)) {
            routes[id] = sessions.some((item) => item.id === route) ? route : null;
        }
    }

    return Object.freeze(routes);
}

/** One-way display facts. Never send content or accept navigation or delivery instructions. */
export function announcePane() {
    let last;

    const report = ({ me, conversationId, sessions, sessionsLoaded, missing }) => {
        if (!me || !sessionsLoaded) {
            return;
        }

        const id =
            !missing && sessions.some((item) => item.id === conversationId) ? conversationId : null;

        if (id !== last) {
            last = id;
            window.parent.postMessage({ pane: window.name, id }, location.origin);
        }
    };

    return store.subscribe(report);
}

export function SessionPane({ session, open, active }) {
    const { id, title } = session;
    const root = useRef(null);
    const frame = useRef(null);
    const [name, rename] = useState(() => panePrefix + uid());
    const [status, show] = useState("hidden");
    const [problem, fail] = useState(null);
    const [entry] = useState(() => ({ id, frame, visible: false }));
    const live = status === "live" && !problem;

    useLayoutEffect(() => {
        entry.show = show;
        mounts.add(entry);
        const observer = new IntersectionObserver(([info]) => {
            entry.visible = info.isIntersecting && info.intersectionRatio > 0;
            allocate();
        });

        observer.observe(root.current);

        return () => {
            observer.disconnect();
            mounts.delete(entry);
            allocate();
        };
    }, [entry]);

    useLayoutEffect(() => {
        entry.failed = Boolean(problem);
        allocate();
    }, [problem]);

    useLayoutEffect(() => {
        if (!live) {
            return;
        }

        const timeout = setTimeout(() => fail("The session did not open."), 30000);

        const report = (event) => {
            if (
                event.origin !== location.origin ||
                !frame.current ||
                event.source !== frame.current.contentWindow ||
                event.data?.pane !== name
            ) {
                return;
            }

            const destination = event.data.id;

            if (destination !== null && !Number.isSafeInteger(destination)) {
                return;
            }

            clearTimeout(timeout);

            if (
                destination !== null &&
                (destination === store.state.conversationId ||
                    [...mounts].some((other) => other !== entry && other.route === destination))
            ) {
                fail("That session is already open in another pane.");

                return;
            }

            entry.route = destination;
            focus(entry);
            store.set({});
        };

        addEventListener("message", report);

        return () => {
            clearTimeout(timeout);
            removeEventListener("message", report);

            if (entry.route !== undefined) {
                delete entry.route;
                store.set({});
            }
        };
    }, [live, name]);

    useLayoutEffect(() => {
        if (active !== null && active === entry.route) {
            fail("That session is open in the main pane.");
        }
    }, [active]);

    function retry() {
        rename(panePrefix + uid());
        fail(null);
    }

    return html`<div
        ref=${root}
        class="session-pane"
        style="display:flex;flex:1;min-width:0;min-height:0;overflow:hidden"
    >
        ${
            live &&
            html`<iframe
                ref=${frame}
                key=${name}
                name=${name}
                title=${title}
                src=${`/s/${id}`}
                style="width:100%;height:100%;min-width:0;border:0"
            />`
        }
        ${
            (problem || status === "full") &&
            html`<div class="plain">
                <p>${problem || "Up to four sessions can be open together."}</p>
                ${problem && html`<button class="button" onClick=${retry}>Retry</button>`}
                <button class="button" onClick=${() => open(id)}>Open ${title}</button>
            </div>`
        }
    </div>`;
}
