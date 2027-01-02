// The session browser's public transport. Keep route construction here: a caller can read the current
// page and use the controls people have, never name a different session, a route, or a tool action.
// Each request still goes through requireSee and the Browser route's driver and owner checks.
import { api, changingAccount } from "./api-client.js";
import { VIEWPORT_SIZES } from "./viewport-sizes.js";

const controls = new Set([
    "open",
    "navigate",
    "back",
    "forward",
    "reload",
    "stop",
    "viewport",
    "input",
    "clear",
]);

const sizes = Object.freeze(
    Object.fromEntries(
        Object.entries(VIEWPORT_SIZES).map(([id, size]) => [id, Object.freeze({ ...size })]),
    ),
);

/** Public `core:browser`. `read` is private to the host, not a selector that a plugin supplies. */
export function browserService(read) {
    const current = (id) => {
        const { conversationId, me, missing } = read();

        return (
            !changingAccount &&
            Number.isSafeInteger(id) &&
            id > 0 &&
            id === conversationId &&
            Boolean(me) &&
            !missing
        );
    };

    function route(id) {
        if (!current(id)) {
            throw new Error("This session is no longer open.");
        }

        return `c/${id}/browser`;
    }

    // Copy just the page facts, never the store object or a future field added to it. Reuse this
    // read-only snapshot while the page is the same: a transcript can update many times per second.
    let last;
    let page;

    return Object.freeze({
        sizes,
        get(id) {
            const state = read().browser;

            if (!current(id) || !state || state.conversationId !== id) {
                return null;
            }

            if (state !== last) {
                last = state;
                page = Object.freeze({
                    available: state.available,
                    open: state.open,
                    url: state.url,
                    title: state.title,
                    loading: state.loading,
                    viewport: Object.freeze({
                        width: state.viewport?.width,
                        height: state.viewport?.height,
                    }),
                    preset: state.preset,
                    canGoBack: state.canGoBack,
                    canGoForward: state.canGoForward,
                    errors: state.errors,
                    logs: state.logs,
                    problem: state.problem,
                });
            }

            return page;
        },
        async control(id, action, body = {}) {
            if (!controls.has(action) || !body || typeof body !== "object") {
                throw new Error("Unknown browser control.");
            }

            return api(`${route(id)}/${action}`, body);
        },
        async console(id) {
            return (await api(`${route(id)}/console`)).entries;
        },
        async servers(id) {
            return (await api(`${route(id)}/servers`)).servers;
        },
        async frame(id, after, signal) {
            if (!Number.isSafeInteger(after) || after < 0) {
                throw new Error("Invalid frame number.");
            }

            const response = await fetch(`/api/${route(id)}/frame?after=${after}`, {
                signal,
                cache: "no-store",
            });

            if (response.status === 204) {
                return { closed: response.headers.has("x-closed") };
            }

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const blob = await response.blob();

            return {
                blob,
                seq: Number(response.headers.get("x-seq")) || after,
                width: Number(response.headers.get("x-width")),
                height: Number(response.headers.get("x-height")),
            };
        },
    });
}
