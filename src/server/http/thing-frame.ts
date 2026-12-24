/**
 * `/widget/frame/:thingId/:version?t=<token>`: one Saved Widget Thing version in its sandboxed opaque-origin frame,
 * served from a one-use signed address. `/widget/share/:token`: a read-only public share, standalone in the same
 * sandbox with no bridge. The stored HTML is never changed; the frame bridge script goes in before the widget's own
 * scripts (after a leading doctype).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PocketApp } from "../app.ts";
import { HttpError } from "../errors.ts";
import { send } from "./io.ts";

/** What a widget's frame may load: inline code and HTTPS resources, never the app's origin, forms, frames or plugins. */
const FRAME_RESOURCES = [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https:",
    "style-src 'unsafe-inline' https:",
    "img-src data: blob: https:",
    "font-src data: https:",
    "media-src data: blob: https:",
    "connect-src https:",
    "worker-src blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
];

/** The CSP of a signed frame: opaque origin (no `allow-same-origin`), overlay controls, only the app frames it. */
export const THING_FRAME_CSP = [
    ...FRAME_RESOURCES,
    "sandbox allow-scripts allow-modals",
    "frame-ancestors 'self'",
].join("; ");

/** The CSP of a public share: standalone sandboxed document, no bridge, same resource rules. */
export const THING_SHARE_CSP = [
    ...FRAME_RESOURCES,
    "sandbox allow-scripts allow-modals",
    "frame-ancestors 'none'",
].join("; ");

/**
 * The bridge injected before a widget's own scripts: creates `window.pi` (`state`, `presence`, `send`) and one
 * `MessageChannel`, posts `ready` with the frame ticket and transfers `port2`, and uses only that port afterwards.
 * The parent accepts `ready` only from this iframe's window, with an opaque origin and the ticket it granted, so a
 * second document loaded in the same iframe later receives neither the port nor any state. The script has no network
 * code, no imports and no template literals or backticks.
 */
export const THING_BRIDGE_SCRIPT = `(() => {
    const channelName = "pocket-html-widget";
    const parentWindow = window.parent;

    if (parentWindow === window) {
        return;
    }

    const query = new URLSearchParams(location.search);
    const ticket = query.get("t") || "";
    const parts = location.pathname.split("/").filter((part) => part !== "");
    const thing = decodeURIComponent(parts[2] || "");
    const version = Number(parts[3] || "0");
    const portChannel = new MessageChannel();
    const port = portChannel.port1;
    const postWindow = (message, transfer) => {
        try {
            parentWindow.postMessage(message, "*", transfer || []);
        } catch {}
    };
    const post = (message) => {
        try {
            port.postMessage(message);
        } catch {}
    };

    const here = String(location.href);
    const scrub = (text) => String(text).split(here).join("widget").slice(0, 2000);
    const stringify = (value) => {
        try {
            return typeof value === "string" ? value : value instanceof Error ? String(value.stack || value) : JSON.stringify(value);
        } catch {
            return String(value);
        }
    };
    const reported = new Set();
    const reportError = (source, text) => {
        const clean = scrub(text);

        if (clean === "" || reported.has(clean) || reported.size >= 20) {
            return;
        }

        reported.add(clean);
        post({ channel: channelName, kind: "error", source: source, text: clean });
    };
    const originalError = console.error;

    console.error = function (...values) {
        reportError("console", values.map(stringify).join(" "));
        return originalError.apply(console, values);
    };
    addEventListener("error", (event) => reportError("uncaught", [
        event.error || event.message,
        event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : "",
    ].filter(Boolean).join(" ")));
    addEventListener("unhandledrejection", (event) => reportError("uncaught", stringify(event.reason || "Unhandled promise rejection")));
    addEventListener("securitypolicyviolation", (event) => reportError("blocked", "Blocked by the widget's security policy: " + event.violatedDirective + " " + (event.blockedURI || "")));

    const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    const reserved = (segment) => segment === "__proto__" || segment === "constructor" || segment === "prototype";
    const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const hasOwn = (target, key) => Object.prototype.hasOwnProperty.call(target, key);

    const at = (root, path) => {
        let current = root;

        for (const segment of path) {
            if (current === null || typeof current !== "object") {
                throw new Error("nothing at path");
            }

            if (Array.isArray(current)) {
                if (typeof segment !== "number" || segment < 0 || segment >= current.length) {
                    throw new Error("bad array path");
                }
            } else if (typeof segment !== "string" || reserved(segment) || !hasOwn(current, segment)) {
                throw new Error("bad path");
            }

            current = current[segment];
        }

        if (current === null || typeof current !== "object") {
            throw new Error("nothing at path");
        }

        return current;
    };

    const spliceItems = (list, start, remove, items) => {
        list.splice(start, remove);

        for (let index = 0; index < items.length; index += 10000) {
            list.splice.apply(list, [start + index, 0].concat(items.slice(index, index + 10000)));
        }
    };

    const applyOps = (root, ops) => {
        let value = root;

        for (const op of ops) {
            if (!Array.isArray(op)) {
                throw new Error("bad op");
            }

            const verb = op[0];

            if (verb === "r") {
                value = clone(op[1]);
                continue;
            }

            const path = op[1];

            if (!Array.isArray(path)) {
                throw new Error("bad path");
            }

            for (const segment of path) {
                if (typeof segment !== "string" && typeof segment !== "number") {
                    throw new Error("bad segment");
                }

                if (typeof segment === "string" && reserved(segment)) {
                    throw new Error("reserved path");
                }
            }

            if (verb === "p" || verb === "m") {
                const list = at(value, path);

                if (!Array.isArray(list)) {
                    throw new Error("no array at path");
                }

                if (verb === "p") {
                    spliceItems(list, op[2], op[3], Array.isArray(op[4]) ? op[4] : []);
                } else {
                    const before = list.slice();

                    if (!Array.isArray(op[2]) || op[2].length !== before.length) {
                        throw new Error("bad permutation");
                    }

                    for (let index = 0; index < before.length; index++) {
                        list[index] = before[op[2][index]];
                    }
                }

                continue;
            }

            const parent = path.length === 1 ? value : at(value, path.slice(0, -1));
            const key = path[path.length - 1];

            if (Array.isArray(parent)) {
                if (typeof key !== "number" || key < 0 || key > parent.length) {
                    throw new Error("bad array index");
                }
            } else if (typeof key !== "string" || reserved(key)) {
                throw new Error("bad key");
            }

            if (verb === "s") {
                parent[key] = op[2];
            } else if (verb === "d") {
                if (Array.isArray(parent)) {
                    if (key >= parent.length) {
                        throw new Error("no array element");
                    }

                    parent.splice(key, 1);
                } else {
                    delete parent[key];
                }
            } else if (verb === "a" || verb === "t") {
                if (typeof parent[key] !== "string") {
                    throw new Error("no text at path");
                }

                parent[key] = verb === "a" ? parent[key] + op[2] : parent[key].slice(op[2]);
            } else {
                throw new Error("bad verb");
            }
        }

        return value;
    };

    const sameJson = (a, b) => {
        if (a === b) {
            return true;
        }

        if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) {
            return false;
        }

        const keys = Object.keys(a);
        return keys.length === Object.keys(b).length && keys.every((key) => hasOwn(b, key) && sameJson(a[key], b[key]));
    };

    const diff = (before, after, path, ops) => {
        if (Object.is(before, after)) {
            return;
        }

        if (isObject(before) && isObject(after)) {
            const keys = new Set(Object.keys(before).concat(Object.keys(after)));

            for (const key of keys) {
                if (reserved(key)) {
                    continue;
                }

                const inBefore = hasOwn(before, key);
                const inAfter = hasOwn(after, key);

                if (inBefore && !inAfter) {
                    ops.push(["d", path.concat(key)]);
                } else if (!inBefore && inAfter) {
                    ops.push(["s", path.concat(key), clone(after[key])]);
                } else {
                    diff(before[key], after[key], path.concat(key), ops);
                }
            }

            return;
        }

        if (Array.isArray(before) && Array.isArray(after)) {
            if (sameJson(before, after)) {
                return;
            }

            ops.push(["p", path.slice(), 0, before.length, clone(after)]);
            return;
        }

        ops.push(["s", path.slice(), clone(after)]);
    };

    let serverValue;
    let serverRevision = 0;
    let loaded = false;
    let currentShown;
    const loadedWaiters = [];
    const pending = [];
    const watchers = new Set();
    let showings = 0;

    const refresh = () => {
        if (!loaded) {
            return;
        }

        let value = clone(serverValue);

        for (const batch of pending) {
            try {
                value = applyOps(value, batch.ops);
            } catch {}
        }

        currentShown = value;
        const showing = ++showings;

        for (const watcher of Array.from(watchers)) {
            if (showing !== showings) {
                return;
            }

            try {
                watcher(value, { pending: pending.length });
            } catch (error) {
                console.error(error);
            }
        }
    };

    const settle = ({ id, ok, revision, error, value }) => {
        const index = pending.findIndex((batch) => batch.id === id);

        if (index < 0) {
            return;
        }

        if (ok === true) {
            pending.splice(index, 1)[0].resolve(revision);
        } else {
            if (typeof revision === "number" && revision > serverRevision && isObject(value)) {
                serverValue = clone(value);
                serverRevision = revision;
            }

            // Every later draft depends on this one, including changes still on their way to the parent.
            for (const batch of pending.splice(index)) {
                batch.reject(new Error(String(error || "The state change was refused")));
            }
        }

        refresh();
    };

    const state = Object.freeze({
        get value() {
            return currentShown;
        },
        get pending() {
            return pending.length;
        },
        get: () => loaded ? Promise.resolve(currentShown) : new Promise((resolve) => loadedWaiters.push(resolve)),
        watch: (watcher) => {
            watchers.add(watcher);

            if (loaded) {
                try {
                    watcher(currentShown, { pending: pending.length });
                } catch (error) {
                    console.error(error);
                }
            }

            return () => {
                watchers.delete(watcher);
            };
        },
        change: (change) => {
            if (!loaded) {
                return state.get().then(() => state.change(change));
            }

            const base = clone(currentShown);
            const draft = clone(base);

            try {
                change(draft);
            } catch (error) {
                return Promise.reject(error);
            }

            let normalized;

            try {
                normalized = JSON.parse(JSON.stringify(draft));
            } catch (error) {
                return Promise.reject(new Error("pi.state: the state must be JSON: " + error.message));
            }

            if (!isObject(normalized)) {
                return Promise.reject(new Error("pi.state: the state must be a JSON object"));
            }

            const ops = [];
            diff(base, normalized, [], ops);

            if (ops.length === 0) {
                return Promise.resolve();
            }

            changeSeq += 1;
            const id = "c" + changeSeq + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
            const settled = new Promise((resolve, reject) => {
                pending.push({ id: id, ops: ops, resolve: resolve, reject: reject });
            });

            // Each earlier optimistic batch must commit once before this draft can apply.
            post({ channel: channelName, kind: "change", id: id, ops: ops,
                revision: serverRevision + pending.length - 1, after: pending.at(-2)?.id });
            refresh();
            return settled;
        },
    });
    let changeSeq = 0;
    let sendSeq = 0;

    let people = [];
    let peopleKnown = false;
    const presenceWatchers = new Set();
    let presenceJson;
    let presenceSent = 0;
    let presenceTimer;

    const flushPresence = () => {
        presenceTimer = undefined;
        presenceSent = Date.now();
        post({ channel: channelName, kind: "presence-set", json: presenceJson });
    };
    const presence = Object.freeze({
        get people() {
            return people;
        },
        get me() {
            return people.find((one) => one.me);
        },
        watch: (watcher) => {
            presenceWatchers.add(watcher);

            if (peopleKnown) {
                try {
                    watcher(people);
                } catch (error) {
                    console.error(error);
                }
            }

            return () => {
                presenceWatchers.delete(watcher);
            };
        },
        set: (value) => {
            const json = JSON.stringify(value === undefined ? null : value);

            if (json === undefined) {
                throw new Error("pi.presence.set: the value is not JSON");
            }

            if (json.length > 4096) {
                throw new Error("pi.presence.set: the value is " + json.length + " characters of JSON; at most 4096");
            }

            presenceJson = json;

            if (presenceTimer !== undefined) {
                return;
            }

            presenceTimer = setTimeout(flushPresence, Math.max(0, presenceSent + 100 - Date.now()));
        },
    });

    const sending = new Map();
    const send = (value) => new Promise((resolve, reject) => {
        let json;

        try {
            json = JSON.stringify(value);
        } catch (error) {
            reject(error);
            return;
        }

        if (json === undefined) {
            reject(new Error("pi.send: the value is not JSON"));
            return;
        }

        if (json.length > 65536) {
            reject(new Error("pi.send: the value is " + json.length + " characters of JSON; at most 65536"));
            return;
        }

        sendSeq += 1;
        const id = "s" + sendSeq + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
        sending.set(id, { resolve: resolve, reject: reject });
        post({ channel: channelName, kind: "send", id: id, json: json });
    });

    const viewWatchers = new Set();
    let currentView = null;
    let keptMemory = null;
    let heardHello;
    const hello = new Promise((resolve) => { heardHello = resolve; });
    const showView = (value) => {
        currentView = Object.freeze(Object.assign({}, value));

        for (const watcher of Array.from(viewWatchers)) {
            try {
                watcher(currentView);
            } catch (error) {
                console.error(error);
            }
        }
    };
    const view = Object.freeze({
        get value() {
            return currentView;
        },
        watch: (watcher) => {
            viewWatchers.add(watcher);

            if (currentView) {
                watcher(currentView);
            }

            return () => {
                viewWatchers.delete(watcher);
            };
        },
    });
    const memory = Object.freeze({
        get: () => hello.then(() => clone(keptMemory)),
        set: (value) => {
            const json = JSON.stringify(value === undefined ? null : value);

            if (json === undefined || json.length > 65536) {
                throw new Error("pi.memory.set: the value must be JSON of at most 65536 characters");
            }

            keptMemory = JSON.parse(json);
            post({ channel: channelName, kind: "memory", json: json });
        },
    });
    const title = (text) => post({ channel: channelName, kind: "title", text: String(text).slice(0, 60) });
    const short = (value) => post({ channel: channelName, kind: "short", value: value === undefined ? null : clone(value) });

    addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
            post({ channel: channelName, kind: "key", key: "Escape" });
        } else if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === "KeyW") {
            event.preventDefault();
            post({ channel: channelName, kind: "key", key: "Alt+W" });
        }
    });

    const receive = (message) => {
        if (!message || typeof message !== "object" || message.channel !== channelName) {
            return;
        }

        if (message.kind === "hello") {
            keptMemory = message.kept === undefined ? null : message.kept;
            heardHello();

            if (message.view) {
                showView(message.view);
            }

            return;
        }

        if (message.kind === "view") {
            if (message.view) {
                showView(message.view);
            }

            return;
        }

        if (message.kind === "state") {
            if (typeof message.revision !== "number" || !("value" in message)) {
                return;
            }

            if (loaded && message.revision < serverRevision) {
                return;
            }

            serverValue = clone(message.value);
            serverRevision = message.revision;
            loaded = true;

            if (typeof message.requestId === "string") {
                const own = pending.findIndex((batch) => batch.id === message.requestId);

                if (own >= 0) {
                    const batch = pending[own];
                    pending.splice(own, 1);
                    batch.resolve(serverRevision);
                }
            }

            refresh();

            while (loadedWaiters.length > 0) {
                loadedWaiters.shift()(currentShown);
            }

            return;
        }

        if (message.kind === "state-delta") {
            if (typeof message.revision !== "number" || !Array.isArray(message.ops) || !loaded) {
                return;
            }

            if (message.revision <= serverRevision) {
                return;
            }

            try {
                serverValue = applyOps(serverValue, message.ops);
            } catch {
                return;
            }

            serverRevision = message.revision;
            refresh();
            return;
        }

        if (message.kind === "changed") {
            if (typeof message.id !== "string") {
                return;
            }

            settle(message);
            return;
        }

        if (message.kind === "sent") {
            if (typeof message.id !== "string" || !sending.has(message.id)) {
                return;
            }

            const waiting = sending.get(message.id);
            sending.delete(message.id);

            if (message.ok === true) {
                waiting.resolve();
            } else {
                waiting.reject(new Error(String(message.error || "The send was refused")));
            }

            return;
        }

        if (message.kind === "presence" && Array.isArray(message.people)) {
            people = Object.freeze(message.people.slice());
            peopleKnown = true;

            for (const watcher of Array.from(presenceWatchers)) {
                try {
                    watcher(people);
                } catch (error) {
                    console.error(error);
                }
            }
        }
    };

    port.onmessage = (event) => receive(event.data);
    port.start();
    Object.defineProperty(globalThis, "pi", {
        value: Object.freeze({ send: send, state: state, presence: presence, view: view, memory: memory, title: title, short: short }),
        enumerable: false,
    });
    postWindow({ channel: channelName, kind: "ready", ticket: ticket, thing: thing, version: version }, [portChannel.port2]);
})();`;

/** `html` with the bridge script before all of the widget's own markup, after a leading doctype. */
export function framedThingPage(html: string): string {
    const script = `<script>${THING_BRIDGE_SCRIPT.replace(/<\/script/gi, "<\\/script")}</script>`;
    let start = 0;

    while (start < html.length) {
        if (/\s/.test(html[start]!)) {
            start++;
        } else if (html.startsWith("<!--", start)) {
            const end = html.indexOf("-->", start + 4);

            if (end < 0) {
                break;
            }

            start = end + 3;
        } else {
            break;
        }
    }

    const doctype = /^<!doctype\s+html\b[^>]*>/i.exec(html.slice(start));

    if (doctype === null) {
        return `${script}${html}`;
    }

    const at = start + doctype[0].length;

    return `${html.slice(0, at)}${script}${html.slice(at)}`;
}

function methodAllowed(request: IncomingMessage, response: ServerResponse): boolean {
    if (request.method === "GET" || request.method === "HEAD") {
        return true;
    }

    response.setHeader("allow", "GET, HEAD");

    throw new HttpError(405, "That route takes GET or HEAD");
}

/** Serves `/widget/frame/...` and `/widget/share/...` (paths after `/widget/`). */
export async function thingRoute(
    app: PocketApp,
    request: IncomingMessage,
    response: ServerResponse,
    parts: string[],
    url: URL,
): Promise<void> {
    methodAllowed(request, response);

    if (parts[0] === "frame" && parts.length === 3) {
        const shown = await app.things.consumeFrame(
            parts[1] ?? "",
            parts[2] ?? "",
            url.searchParams.get("t") ?? "",
        );

        return send(response, 200, framedThingPage(shown.html), "text/html; charset=utf-8", {
            "content-security-policy": THING_FRAME_CSP,
            "x-frame-options": "SAMEORIGIN",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "cache-control": "no-store",
        });
    }

    if (parts[0] === "share" && parts.length === 2) {
        const shared = await app.things.openShare(parts[1] ?? "");

        if (shared === undefined) {
            throw new HttpError(404, "No such widget share");
        }

        return send(response, 200, shared.html, "text/html; charset=utf-8", {
            "content-security-policy": THING_SHARE_CSP,
            "x-frame-options": "DENY",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "cache-control": "no-store",
        });
    }

    throw new HttpError(404, "Not found");
}
