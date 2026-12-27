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
import { asksLive } from "../widget-live.ts";
import { type Kit, kitFor } from "./thing-kit.ts";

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

/**
 * The CSP of a page that asks for live data (`pocket-live`), allowed or not: nothing comes from the network, and nothing
 * goes there by a request. It is a second lock only: no policy covers WebRTC, or a page that sends its own frame to
 * another address. The person's permission is the first.
 */
export const THING_LIVE_CSP = [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "worker-src blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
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
 * The bridge injected before a widget's own scripts: creates `window.pi` (`state`, `presence`, `send`, `view`, `theme`, `memory`, `title`, `short`,
 * `needs`, `alert`, `hold`, `live`) and one
 * `MessageChannel`, posts `ready` with the frame ticket and transfers `port2`, and uses only that port afterwards.
 * The parent accepts `ready` only from this iframe's window, with an opaque origin and the ticket it granted, so a
 * second document loaded in the same iframe later receives neither the port nor any state. The script has no network
 * code, no imports and no template literals or backticks.
 */
export const THING_BRIDGE_SCRIPT = `(() => {
    const channelName = "pocket-html-widget";
    // The server writes true here for a page that asks for live data (framedThingPage).
    const asksLive = false;
    const noSharing = (name) => new Error(name + ": a widget that asks for live data shares nothing");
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

        let refused = [];

        if (ok === true) {
            const [batch] = pending.splice(index, 1);

            drafts.stored(batch);
            batch.resolve(revision);
        } else {
            if (typeof revision === "number" && revision > serverRevision && isObject(value)) {
                serverValue = clone(value);
                serverRevision = revision;
            }

            refused = pending.splice(index);

            // Every later draft depends on this one, including changes still on their way to the parent.
            for (const batch of refused) {
                batch.reject(new Error(String(error || "The state change was refused")));
            }
        }

        refresh();
        drafts.refused(refused);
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
            if (asksLive) {
                return Promise.reject(noSharing("pi.state.change"));
            }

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
                pending.push(Object.assign({ id: id, ops: ops, resolve: resolve, reject: reject }, drafts.sent(base, normalized)));
            });

            // Each earlier optimistic batch must commit once before this draft can apply.
            post({ channel: channelName, kind: "change", id: id, ops: ops,
                revision: serverRevision + pending.length - 1, after: pending.at(-2)?.id });
            refresh();
            drafts.drawn();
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
            if (asksLive) {
                throw noSharing("pi.presence.set");
            }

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

    // What the app gives at the first paint, in the frame's name: the theme, the place, and the device memory. The name
    // is emptied at once, so that nothing of it reaches a page that comes after this one.
    let start = {};

    try {
        const named = JSON.parse(window.name);

        if (named && named.channel === channelName) {
            start = named;
            window.name = "";
        }
    } catch {}

    const live = (first) => {
        const all = new Set();
        let value = first ? Object.freeze(first) : null;
        const tell = (watcher) => {
            try {
                watcher(value);
            } catch (error) {
                console.error(error);
            }
        };

        return {
            get: () => value,
            set: (next) => {
                value = Object.freeze(next);
                Array.from(all).forEach(tell);
            },
            watch: (watcher) => {
                all.add(watcher);

                if (value) {
                    tell(watcher);
                }

                return () => {
                    all.delete(watcher);
                };
            },
        };
    };

    const views = live(start.view);
    const themes = live(start.theme);
    const view = Object.freeze({
        get value() {
            return views.get();
        },
        watch: views.watch,
    });
    let fontsLoaded;
    const fonts = new Promise((resolve) => { fontsLoaded = resolve; });
    const theme = Object.freeze({
        get value() {
            return themes.get();
        },
        watch: themes.watch,
        fonts: fonts,
    });
    const loadFonts = (faces) => {
        const loading = faces.map(({ family, weight, data }) => {
            const face = new FontFace(family, data, { weight: weight });

            document.fonts.add(face);
            return face.load();
        });

        Promise.allSettled(loading).then(fontsLoaded);
    };

    let kept = start.kept === undefined ? null : start.kept;
    const memory = Object.freeze({
        get value() {
            return clone(kept);
        },
        get: () => Promise.resolve(clone(kept)),
        set: (value) => {
            const json = JSON.stringify(value === undefined ? null : value);

            if (json === undefined || json.length > 65536) {
                throw new Error("pi.memory.set: the value must be JSON of at most 65536 characters");
            }

            kept = JSON.parse(json);
            post({ channel: channelName, kind: "memory", json: json });
        },
    });
    const words = (text, most) => String(text === undefined || text === null ? "" : text).slice(0, most);
    const title = (text) => post({ channel: channelName, kind: "title", text: words(text, 60) });
    const short = (value) => post({ channel: channelName, kind: "short", value: value === undefined ? null : clone(value) });
    const needs = (on) => post({ channel: channelName, kind: "needs", on: on !== false });
    const alertPerson = (text) => post({ channel: channelName, kind: "alert", text: words(text, 120) });

    // Another page of the widget takes over from this one: a new version, the same one in its own window, or the one
    // that starts after a sleep or a reload. It starts with the shared data, as every page does, and with the scroll
    // position. A password, a file, and a part that the widget holds (pi.hold) end with this one: then "lost" says so.
    const secret = (each) => each.type === "password" || each.type === "file";
    // An id or a name when it is the only one, else the way to the element from the top of the page.
    const only = (name) => name && document.querySelectorAll(name).length === 1;
    const wayTo = (element) => {
        const mark = (name) => element.getAttribute(name) ? "[" + name + "=" + JSON.stringify(element.getAttribute(name)) + "]" : "";
        const own = [element.id && "#" + CSS.escape(element.id), mark("name")].find(only);

        if (own) {
            return own;
        }

        const way = [];

        for (let each = element; each.parentElement; each = each.parentElement) {
            way.unshift(each.localName + ":nth-child(" + (Array.from(each.parentElement.children).indexOf(each) + 1) + ")");
        }

        return ":root > " + way.join(" > ") + mark("name") + mark("type") + mark("placeholder") + mark("aria-label");
    };
    let held = false;
    const hold = (on) => {
        held = on !== false;
    };
    const find = (way) => {
        try {
            return document.querySelector(way);
        } catch {
            return null;
        }
    };

    // Drafts: the texts that the person typed here and that nothing saved. A draft belongs to its field. It ends when a
    // save after the last typing there wrote its text, when the person types on, or when the page empties the field in
    // answer to them. In all other cases it stands in its field, or it is "aside": the app offers it in a line, and only
    // the click on "Put back" brings it to the page, as if the person typed it then. The next page gets no text by itself.
    let moment = 0;
    const drafts = (() => {
        const fields = new Map();
        let aside = [];
        // The moments of the texts that ended: each typing has its own.
        const ended = new Set();
        // The field that the page hears of now, and how many draws can still come.
        let typing = null;
        let drawing = 0;
        let told = JSON.stringify({ drafts: [], aside: [] });
        let sentAt = 0;
        let timer;

        const kindOf = (each) => !(each instanceof HTMLElement) ? null : each.isContentEditable ? "html" :
            each.matches("textarea, input:not([type=password], [type=file], [type=checkbox], [type=radio], [type=range], [type=color], [type=hidden], [type=button], [type=submit], [type=reset], [type=image])") ? "text" : null;
        const read = (each) => each.isContentEditable ? each.innerHTML : each.value;
        const words = (each) => each.isContentEditable ? each.innerText : each.value;
        const fieldOf = (draft) => {
            const each = find(draft.way);

            return kindOf(each) === draft.kind ? each : null;
        };
        const shows = (draft) => {
            const each = fieldOf(draft);

            return each !== null && words(each).trim() === draft.words.trim();
        };
        // Whether the way still leads to the same field: a row of a list can be another one after a change of the data.
        const sure = (draft) => {
            if (draft.base === serverRevision || !draft.way.startsWith(":root")) {
                return true;
            }

            const end = draft.way.slice(draft.way.lastIndexOf(":nth-child("));

            return only(end.slice(end.indexOf(")") + 1) || "input, textarea, [contenteditable]");
        };
        const usable = (draft) => fieldOf(draft) !== null && sure(draft);
        const byTime = (one, other) => one.at - other.at;
        // In order of time, the newest last. A copy of a newer text of the same field goes, and so does its start.
        const offer = (draft) => {
            aside = aside.concat(draft).sort(byTime);
            aside = aside.filter((each, at) => !aside.slice(at + 1).some((later) => later.way === each.way && later.words.startsWith(each.words)));
        };
        const open = (draft) => !ended.has(draft.at);
        // Nothing saved it, and no save on its way has it.
        const loose = (draft) => open(draft) && !pending.some((batch) => batch.saves.includes(draft.at));
        const textsOf = (value) => value !== null && typeof value === "object" ? Object.values(value).flatMap(textsOf) :
            ["string", "number"].includes(typeof value) ? [String(value)] : [];
        // The text without each part that stands in it as whole words: "2" is not in "12".
        const joined = (pair) => /^[\\p{L}\\p{N}]{2}$/u.test(pair);
        const cut = (text, part) => {
            const pieces = [];
            let from = 0;

            for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length)) {
                const end = at + part.length;

                if (!joined(text.charAt(at - 1) + part.charAt(0)) && !joined(part.slice(-1) + text.charAt(end))) {
                    pieces.push(text.slice(from, at));
                    from = end;
                }
            }

            return pieces.concat(text.slice(from));
        };
        // Which drafts a change writes: their text is in what it adds to the shared data. The longest first, and each
        // part counts for one field: "2" in two fields needs two of them, else neither is sure.
        const written = (before, after) => {
            const mine = Array.from(fields.values());

            if (!mine.some(loose)) {
                return [];
            }

            const had = new Map();
            const saves = [];

            textsOf(before).forEach((text) => had.set(text, (had.get(text) || 0) + 1));

            let added = textsOf(after).filter((text) => {
                const left = had.get(text) || 0;

                had.set(text, left - 1);
                return left <= 0;
            });

            // A page can save the markup of a text.
            for (const { value, words } of mine.filter((draft) => draft.kind === "html" && draft.value.trim() !== "")) {
                added = added.map((text) => text.split(value.trim()).join(words.trim()));
            }

            for (const text of Array.from(new Set(mine.map((draft) => draft.words.trim()))).sort((one, other) => other.length - one.length)) {
                const own = mine.filter((draft) => draft.words.trim() === text && loose(draft));
                const pieces = added.flatMap((each) => cut(each, text));

                if (pieces.length - added.length >= own.length) {
                    saves.push(...own.map((draft) => draft.at));
                }

                added = pieces;
            }

            return saves;
        };
        const note = (each, at, base) => {
            if (words(each).trim() === "") {
                fields.delete(each);
            } else {
                fields.set(each, { way: wayTo(each), kind: kindOf(each), value: read(each), words: words(each), base: base, at: at });
            }
        };
        // The texts that still stand in their fields. A page can also draw the same field again as a new element. One that
        // is gone and not saved goes aside, but not when the page emptied the field in answer to the person (answer).
        const typed = (answer, base) => {
            for (const [each, draft] of Array.from(fields)) {
                const now = each.isConnected ? each : fieldOf(draft);

                fields.delete(each);

                if (now !== null && (read(now) === draft.value || now === typing)) {
                    note(now, draft.at, base || draft.base);
                } else if (loose(draft) && !(answer && drawing === 0 && now !== null && words(now).trim() === "")) {
                    offer(draft);
                }
            }

            return Array.from(fields.values());
        };
        const plain = ({ way, kind, value, words, base }) => ({ way: way, kind: kind, value: value, words: words, base: base });
        const all = () => {
            const now = typed().filter(open);
            // The page can empty a field before its save is stored.
            const sent = pending.flatMap(({ mine }) => mine).filter((draft, at, every) => open(draft) &&
                !now.concat(aside, every.slice(0, at)).some((each) => each.at === draft.at));
            const old = (draft) => aside.some((each) => each.way === draft.way && each.at > draft.at);

            // It is no news where its field shows it from the shared data: a page saved it.
            aside = aside.filter((draft) => !shows(draft) || !sure(draft) || pending.length > 0 ||
                !(draft.left || textsOf(serverValue).some((text) => text.includes(draft.words.trim()))));

            return {
                drafts: now.concat(sent.filter((draft) => !old(draft))).sort(byTime).map(plain),
                aside: aside.concat(sent.filter(old)).sort(byTime).map((draft) => Object.assign(plain(draft), { here: usable(draft) })),
            };
        };
        // What the line shows now (Aside in widget-layer.js picks the same): the newest text of each field, and first
        // those that can go back. The others come after it.
        const next = () => {
            all();

            const newest = aside.filter((draft, at) => !aside.slice(at + 1).some((each) => each.way === draft.way));

            return newest.some(usable) ? newest.filter(usable) : newest;
        };
        const flush = () => {
            clearTimeout(timer);
            timer = undefined;
            sentAt = Date.now();

            const now = all();
            const text = JSON.stringify(now);

            if (text !== told) {
                told = text;
                post({ channel: channelName, kind: "drafts", value: now });
            }
        };
        // At once, as a window that closes takes with it what waits for a timer. Only long texts wait for 60 ms, by the
        // clock: a browser can hold back the timers of a page.
        const tell = () => {
            if (told.length < 20000 || Date.now() - sentAt >= 60) {
                flush();
            } else {
                timer = timer || setTimeout(flush, 60);
            }
        };
        const listen = (event) => {
            const each = event.target;
            const input = event.type === "input";

            if (!event.isTrusted) {
                return;
            }

            if (input && kindOf(each) !== null) {
                // They typed on from the text that stood there.
                if (fields.has(each)) {
                    ended.add(fields.get(each).at);
                }

                typing = each;
                note(each, ++moment, serverRevision);
                tell();
            } else {
                typed();
            }

            // Once more after the page's own listeners: they may tidy the text, or take it.
            setTimeout(() => {
                if (fields.has(each) && each.isConnected && (input || drawing === 0)) {
                    note(each, fields.get(each).at, fields.get(each).base);
                }

                typing = null;
                typed(true);
                tell();
            });
        };

        if (typeof document === "object") {
            for (const type of ["beforeinput", "input", "change", "focusout", "click", "keydown"]) {
                addEventListener(type, listen, true);
            }
        }

        // Data came: the page draws it now, or a moment later.
        const drawn = () => {
            drawing += 1;
            tell();
            setTimeout(() => {
                // What stands there after that belongs to this revision.
                typed(false, serverRevision);
                drawing -= 1;
                tell();
            }, 40);
        };

        return {
            drawn: drawn,
            // What the person typed when the page asks for a change, and what of it the change writes.
            sent: (before, after) => {
                if (fields.has(typing) && words(typing).trim() !== "") {
                    note(typing, fields.get(typing).at, fields.get(typing).base);
                }

                const batch = { mine: Array.from(fields.values()).filter(open), saves: written(before, after) };

                // What the page emptied before it asked is its answer to the person.
                typed(true);
                return batch;
            },
            stored: (batch) => batch.saves.forEach((at) => ended.add(at)),
            refused: (batches) => {
                batches.flatMap(({ mine }) => mine).filter((draft) => loose(draft) && !shows(draft)).forEach(offer);
                drawn();
            },
            // "unsaved" also while they are in the field: the next key would go nowhere.
            leave: () => Object.assign(all(), { unsaved: aside.length > 0 || (document.hasFocus() && fields.has(document.activeElement)) ||
                Array.from(fields.values()).some(open) }),
            arrive: (from) => {
                told = "";

                // What waited there is older than what stood in the fields.
                for (const draft of from.aside.concat(from.drafts)) {
                    if (["text", "html"].includes(draft.kind) && draft.words.trim() !== "") {
                        offer(Object.assign(plain(draft), { left: true, at: ++moment }));
                    }
                }

                tell();
                setTimeout(tell, 40);
            },
            putBack: () => {
                const back = next().filter(usable);
                const given = [];

                aside = aside.filter((draft) => !back.includes(draft));

                for (const draft of back) {
                    const each = fieldOf(draft);

                    if (each === null) {
                        offer(draft);
                        continue;
                    }

                    // What they typed there since then is not lost either.
                    if (fields.has(each) && loose(fields.get(each)) && !shows(draft)) {
                        offer(fields.get(each));
                    }

                    if (each.isContentEditable) {
                        each.innerHTML = draft.value;
                    } else {
                        each.value = draft.value;
                    }

                    note(each, ++moment, serverRevision);
                    each.focus({ preventScroll: true });
                    each.dispatchEvent(new Event("input", { bubbles: true }));
                    each.dispatchEvent(new Event("change", { bubbles: true }));

                    // A field that is empty now: the page took the text, as it does at Enter.
                    if (fieldOf(draft) === null || words(fieldOf(draft)).trim() !== "") {
                        given.push(draft);
                    }
                }

                // The page drew its old data over one text when it heard of another.
                given.filter((draft) => !shows(draft)).forEach(offer);
                tell();
            },
            drop: () => {
                const gone = next();

                for (const draft of gone) {
                    if (shows(draft)) {
                        fields.delete(fieldOf(draft));
                    }

                    ended.add(draft.at);
                }

                aside = aside.filter((draft) => !gone.includes(draft));
                tell();
            },
        };
    })();

    const leave = () => {
        const { drafts: mine, aside, unsaved } = drafts.leave();
        const secrets = Array.from(document.querySelectorAll("input")).some((each) => secret(each) && each.value !== "" && each.value !== each.defaultValue);
        const long = mine.concat(aside).some((each) => String(each.value).length > (each.kind === "html" ? 200000 : 20000)) || mine.length > 100;

        return {
            drafts: mine.slice(-100), aside: aside.slice(-20),
            scrolled: Array.from(document.querySelectorAll("*")).filter((each) => each.scrollTop > 0 && each !== document.scrollingElement)
                .slice(0, 20).map((each) => [wayTo(each), each.scrollTop]),
            x: scrollX, y: scrollY,
            // It stays while it can: another widget sleeps, and a new version waits.
            held: held || secrets || unsaved,
            lost: held || secrets || long,
        };
    };
    // A still copy of the page as it looks now, for the library. The app takes out scripts and what is in fields
    // (web/widget-picture.js); only the page itself can read what is on a canvas.
    const picture = () => {
        const copy = document.documentElement.cloneNode(true);
        const canvases = Array.from(document.querySelectorAll("canvas"));

        Array.from(copy.querySelectorAll("canvas")).forEach((each, index) => {
            try {
                const small = document.createElement("canvas");

                small.width = Math.min(canvases[index].width, 680);
                small.height = Math.round(canvases[index].height * small.width / canvases[index].width);
                small.getContext("2d").drawImage(canvases[index], 0, 0, small.width, small.height);
                each.style.background = "url(" + small.toDataURL("image/webp", 0.7) + ") 0 0 / 100% 100%";
            } catch {}
        });

        return copy.outerHTML;
    };
    const arrive = (from) => {
        drafts.arrive(from);

        for (const [name, top] of from.scrolled) {
            const part = find(name);

            if (part) {
                part.scrollTop = top;
            }
        }

        scrollTo(from.x, from.y);
    };

    // The live data (pi.live): read only, and only what the person allowed. The app sends the rows that changed, and each
    // callback gets all rows of its topics, and each event once.
    const liveTopics = ["agents", "usage", "jobs", "events"];
    const livePort = asksLive && start.live === true;
    const liveWatchers = new Set();
    const liveRows = {};
    let liveNow;
    let liveAsked = "";
    let liveAsks = false;

    const tellLive = (watcher, changed, events) => {
        if (!liveNow || (changed && liveNow.data && !watcher.topics.some((topic) => changed.includes(topic)))) {
            return;
        }

        const data = liveNow.data && Object.fromEntries(watcher.topics.map((topic) =>
            [topic, topic === "events" ? events : Array.from(liveRows[topic].values())]));

        try {
            watcher.callback(Object.assign({}, liveNow, { data: data || null }));
        } catch (error) {
            console.error(error);
        }
    };
    // Once for all that a script asks for in one go.
    const askLive = () => {
        if (liveAsks) {
            return;
        }

        liveAsks = true;
        queueMicrotask(() => {
            liveAsks = false;
            const wanted = liveTopics.filter((topic) => Array.from(liveWatchers).some((watcher) => watcher.topics.includes(topic)));

            if (wanted.join() !== liveAsked) {
                liveAsked = wanted.join();
                liveNow = undefined;
                post({ channel: channelName, kind: "live", topics: wanted });
            }
        });
    };
    const hearLive = (now) => {
        if (liveAsked === "") {
            return;
        }

        const online = now.status === "online";
        const events = online ? now.events.map(Object.freeze) : [];
        const changed = online && !now.full ? Object.keys(now.set).concat(Object.keys(now.drop), events.length > 0 ? "events" : []) : null;

        if (changed && (!liveNow || liveNow.epoch !== now.epoch || now.seq !== liveNow.seq + 1)) {
            // Something is missing: start again from the whole.
            liveAsked = "";
            askLive();
            return;
        }

        for (const topic of liveTopics) {
            if (!changed) {
                liveRows[topic] = new Map();
            }

            if (online) {
                (now.set[topic] || []).forEach((row) => liveRows[topic].set(row.id, Object.freeze(row)));
                (now.drop[topic] || []).forEach((id) => liveRows[topic].delete(id));
            }
        }

        liveNow = { status: now.status, epoch: online ? now.epoch : null, seq: online ? now.seq : 0,
            observedFrom: online ? now.observedFrom : null, data: online };

        for (const watcher of Array.from(liveWatchers)) {
            tellLive(watcher, changed, events);
        }
    };
    const pocketLive = Object.freeze({
        watch: (options, callback) => {
            const { version: wanted, topics } = Object(options);

            if (typeof callback !== "function" || !Array.isArray(topics) || topics.length === 0) {
                throw new TypeError('pi.live.watch({ version: 1, topics: ["agents"] }, callback)');
            }

            const watcher = { topics: liveTopics.filter((topic) => topics.includes(topic)), callback: callback };
            let on = true;

            // An app that does not know pi.live, a page that did not ask in its head, or a topic of a later version.
            if (!livePort || wanted !== 1 || !topics.every((topic) => liveTopics.includes(topic))) {
                queueMicrotask(() => {
                    if (on) {
                        callback({ status: "unsupported", epoch: null, seq: 0, observedFrom: null, data: null });
                    }
                });

                return () => { on = false; };
            }

            liveWatchers.add(watcher);
            askLive();
            queueMicrotask(() => {
                if (liveWatchers.has(watcher)) {
                    tellLive(watcher, null, []);
                }
            });

            return () => {
                if (liveWatchers.delete(watcher)) {
                    askLive();
                }
            };
        },
    });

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

        if (message.kind === "view" || message.kind === "theme") {
            if (isObject(message.value)) {
                (message.kind === "view" ? views : themes).set(message.value);
            }

            return;
        }

        if (message.kind === "live") {
            if (isObject(message.now)) {
                hearLive(message.now);
            }

            return;
        }

        if (message.kind === "fonts") {
            loadFonts(message.faces);
            return;
        }

        if (message.kind === "leave") {
            post({ channel: channelName, kind: "left", carry: leave() });
            return;
        }

        if (message.kind === "picture") {
            post({ channel: channelName, kind: "picture", html: picture() });
            return;
        }

        if (message.kind === "arrive") {
            arrive(message.carry);
            post({ channel: channelName, kind: "arrived" });
            return;
        }

        if (message.kind === "put-back") {
            drafts.putBack();
            return;
        }

        if (message.kind === "forget") {
            drafts.drop();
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
                    drafts.stored(batch);
                    batch.resolve(serverRevision);
                }
            }

            refresh();
            drafts.drawn();

            while (loadedWaiters.length > 0) {
                loadedWaiters.shift()(currentShown);
            }

            showDrawn();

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
            drafts.drawn();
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

    // Tell the app once that the page has drawn its first state: a new version takes the old one's place then.
    let drawn = false;
    const showDrawn = () => {
        if (drawn || typeof document !== "object") {
            return;
        }

        drawn = true;

        const tell = () => requestAnimationFrame(() => requestAnimationFrame(() => post({ channel: channelName, kind: "drawn" })));

        if (document.readyState === "loading") {
            addEventListener("DOMContentLoaded", tell);
        } else {
            tell();
        }
    };

    port.onmessage = (event) => receive(event.data);
    port.start();
    Object.defineProperty(globalThis, "pi", {
        value: Object.freeze({ send: send, state: state, presence: presence, view: view, theme: theme,
            memory: memory, title: title, short: short, needs: needs, alert: alertPerson, hold: hold,
            live: pocketLive }),
        enumerable: false,
    });
    postWindow({ channel: channelName, kind: "ready", ticket: ticket, thing: thing, version: version,
        kit: typeof document === "object" && document.getElementById("pocket-kit") !== null }, [portChannel.port2]);
})();`;

/**
 * `html` with the bridge script before all of the widget's own markup, after a leading doctype, and with the kit
 * (`thing-kit.ts`) when the page asks for it. A page that does not ask gets no byte of the kit.
 */
export function framedThingPage(html: string): string {
    const script = asksLive(html)
        ? THING_BRIDGE_SCRIPT.replace("const asksLive = false;", "const asksLive = true;")
        : THING_BRIDGE_SCRIPT;
    const bridge = `<script>${script.replace(/<\/script/gi, "<\\/script")}</script>`;

    return withHead(html, kitFor(html), bridge);
}

/** A public link's page: the widget's own, with the kit when it asks for it, and no bridge. */
export function sharedThingPage(html: string): string {
    return withHead(html, kitFor(html, true), "");
}

function withHead(html: string, kit: Kit | undefined, bridge: string): string {
    const script = `${kit?.style ?? ""}${bridge}${kit?.script ?? ""}`;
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
            "content-security-policy": asksLive(shown.html) ? THING_LIVE_CSP : THING_FRAME_CSP,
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

        return send(response, 200, sharedThingPage(shared.html), "text/html; charset=utf-8", {
            "content-security-policy": THING_SHARE_CSP,
            "x-frame-options": "DENY",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "cache-control": "no-store",
        });
    }

    throw new HttpError(404, "Not found");
}
