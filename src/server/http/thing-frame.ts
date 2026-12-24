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

/** The CSP of a public share: standalone sandboxed document, no bridge, same resource rules. */
export const THING_SHARE_CSP = [
    ...FRAME_RESOURCES,
    "sandbox allow-scripts allow-modals",
    "frame-ancestors 'none'",
].join("; ");

/**
 * The bridge injected before a widget's own scripts: creates `window.pi` (`state`, `presence`, `send`, `view`, `theme`, `memory`, `title`, `short`,
 * `needs`, `alert`, `hold`) and one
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

    // "from" says whose stored change it is: "others", "own", or nothing while this page only shows its own change.
    const refresh = (from) => {
        if (!loaded) {
            return;
        }

        if (from) {
            drafts.tidy();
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

        if (from) {
            drafts.covered();
        }

        // A page may draw a moment later. After its own change it may also empty a field then, which covers nothing.
        if (from === "others") {
            setTimeout(drafts.covered, 40);
        }
    };

    const settle = ({ id, ok, revision, error, value }) => {
        const index = pending.findIndex((batch) => batch.id === id);

        if (index < 0) {
            return;
        }

        let from;

        if (ok === true) {
            pending.splice(index, 1)[0].resolve(revision);
        } else {
            if (typeof revision === "number" && revision > serverRevision && isObject(value)) {
                serverValue = clone(value);
                serverRevision = revision;
            }

            const refused = pending.splice(index);

            // The page takes the change back now. What the person typed for it does not go with it.
            from = "others";
            drafts.refused(refused);

            // Every later draft depends on this one, including changes still on their way to the parent.
            for (const batch of refused) {
                batch.reject(new Error(String(error || "The state change was refused")));
            }
        }

        refresh(from);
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

            // Nobody clicked for it, and it has a text that waits for the person (Drafts, below). It ends like any other
            // change, or a page that waits for it would save nothing more, and a moment later, or a page that tries
            // again at once would never stop.
            if (drafts.waits(ops)) {
                return new Promise((resolve) => setTimeout(resolve, 20, serverRevision));
            }

            changeSeq += 1;
            const id = "c" + changeSeq + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
            const settled = new Promise((resolve, reject) => {
                pending.push({ id: id, ops: ops, at: ++moment, mine: drafts.within(ops), resolve: resolve, reject: reject });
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
    // that starts after a sleep or a reload. What the person typed and nothing saved goes along, with the scroll
    // position, the chosen tab, and the focus. A password, a file, and a part that the widget holds (pi.hold) cannot:
    // then "lost" says so.
    const isField = (each) => each instanceof HTMLElement && each.matches("input, textarea, select");
    const marked = (each) => each.type === "checkbox" || each.type === "radio";
    const secret = (each) => each.type === "password" || each.type === "file";
    // An id or a name when it is the only one, else the way to the element from the top of the page.
    const wayTo = (element) => {
        const names = [element.id && "#" + CSS.escape(element.id), element.getAttribute("name") && "[name=" + JSON.stringify(element.getAttribute("name")) + "]"];
        const own = names.find((name) => name && document.querySelectorAll(name).length === 1);

        if (own) {
            return own;
        }

        const way = [];

        for (let each = element; each.parentElement; each = each.parentElement) {
            way.unshift(each.localName + ":nth-child(" + (Array.from(each.parentElement.children).indexOf(each) + 1) + ")");
        }

        return ":root > " + way.join(" > ");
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

    // Drafts: only what the person typed here, each with the revision of the shared data that it started from. What the
    // page wrote into a field itself (from pi.state, say) is no draft, so it is never put back over newer data. A draft
    // ends when a change of this page saved its text, or when the page changed the field itself. When someone else
    // changed the data, the newer data stays and the text goes "aside": the app offers it to the person.
    let moment = 0;

    // Nothing here writes shared data without the person. A draft put back into its field "waits": the page gets no event
    // for it, and the app shows a line with it. Until the person types there, clicks "Put back", or drops the text, a
    // change that has a waiting text in it goes nowhere, however late a timer of the page asks for it. So does one with
    // a text that newer data put aside. What the page does at once in a click or a key of the person is their own act.
    let acting = 0;
    const act = (event) => {
        if (event.isTrusted) {
            acting += 1;
            setTimeout(() => { acting -= 1; });
        }
    };

    if (typeof document === "object") {
        for (const type of ["click", "submit", "keydown"]) {
            addEventListener(type, act, true);
        }
    }

    const drafts = (() => {
        const all = new Map();
        // The drafts that were put back and that the page has not heard of, each with what its field showed before.
        const waiting = new Map();
        // The tabs that were chosen again here: the page heard of these, and the person has done nothing yet.
        const chosen = new Set();
        let aside = [];
        let choosing = false;
        let timer;
        let sentAt = 0;
        let told = JSON.stringify({ drafts: [], aside: [] });

        const kindOf = (each) => each.isContentEditable ? "html" : isField(each) ? (marked(each) ? "mark" : each.localName === "select" || each.type === "range" || each.type === "color" ? "pick" : "text") : null;
        const read = (each) => each.isContentEditable ? each.innerHTML : marked(each) ? each.checked : each.value;
        const words = (each) => each.isContentEditable ? each.innerText : String(each.value);
        const write = (each, value) => {
            if (each.isContentEditable) {
                each.innerHTML = String(value);
            } else if (marked(each)) {
                each.checked = value === true;
            } else {
                each.value = String(value);
            }
        };
        const list = () => Array.from(all).map(([each, draft]) => ({ way: each.isConnected ? wayTo(each) : draft.way, kind: draft.kind, value: draft.value, words: draft.words, base: draft.base }));
        // The app keeps the newest drafts too: a page can end with no time to ask it.
        const flush = () => {
            clearTimeout(timer);
            timer = undefined;
            sentAt = Date.now();
            // To the app, a draft that waits in its field is a text to offer like the ones aside.
            const waits = Array.from(waiting.keys()).filter((each) => all.has(each)).map((each) => all.get(each));
            const now = { drafts: list(), aside: waits.concat(aside).map(({ way, kind, value, words, base }) => ({ way: way, kind: kind, value: value,
                words: words.trim() === "" ? "a change" : words, base: base, here: usable(find(way), { kind: kind }) })) };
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
        const usable = (each, draft) => each !== null && each.isConnected && !(isField(each) && secret(each)) && kindOf(each) === draft.kind;
        const put = (draft) => {
            const each = find(draft.way);

            if (usable(each, draft) && read(each) === draft.value) {
                return;
            }

            if ((draft.kind === "text" || draft.kind === "html") && draft.words.trim() !== "" && String(draft.value).trim() !== "" && !aside.some((each) => each.way === draft.way && each.words === draft.words)) {
                aside.push({ way: draft.way, kind: draft.kind, value: draft.value, words: draft.words, base: draft.base });
            }
        };
        const note = (each) => {
            const kind = kindOf(each);

            if (!kind || !each.isConnected || (isField(each) && secret(each))) {
                return;
            }

            const old = all.get(each);

            all.set(each, { way: wayTo(each), kind: kind, value: read(each), words: kind === "mark" ? "" : words(each),
                base: old ? old.base : serverRevision, at: ++moment });
            tell();
        };
        // The text of a value, however the page keeps it: with other line breaks, or as a part of a longer one.
        const bare = (value) => String(value).replace(/\\s+/g, "");
        const leaves = (value, found) => {
            if (value && typeof value === "object") {
                Object.values(value).forEach((each) => leaves(each, found));
            } else if (value !== null && value !== undefined) {
                found.push(typeof value === "boolean" ? value : bare(value));
            }

            return found;
        };
        const textsOf = (ops) => leaves(ops.map((op) => [op[1], op[0] === "p" ? op[4] : op[2]]), []);
        const has = (texts, draft, part) => {
            if (draft.kind === "mark") {
                return texts.includes(draft.value);
            }

            const mine = [bare(draft.value), bare(draft.words)];

            return texts.some((each) => mine.includes(each) || (part && typeof each === "string" && mine.some((text) => text.length > 3 && each.includes(text))));
        };
        const later = (event) => {
            const each = event.target;

            if (!event.isTrusted || !(each instanceof HTMLElement)) {
                return;
            }

            if (event.type === "input") {
                const way = wayTo(each);

                waiting.delete(each);
                chosen.clear();
                // They go on here: what they type now is theirs to save, also when it begins with the text aside.
                aside = aside.map((one) => one.way === way ? Object.assign({}, one, { typed: true }) : one);
                note(each);
            }

            // Once more after the page's own listeners: they may tidy the text.
            setTimeout(() => all.has(each) && note(each));
        };
        if (typeof document === "object") {
            for (const type of ["input", "change", "focusout"]) {
                addEventListener(type, later, true);
            }

            addEventListener("click", (event) => event.isTrusted && chosen.clear(), true);
        }

        const self = {
            // Before other people's data draws: a field that the page changed since is not a draft any more.
            tidy: () => {
                for (const [each, draft] of all) {
                    if (!each.isConnected || read(each) !== draft.value) {
                        all.delete(each);
                        waiting.delete(each);
                    }
                }

                tell();
            },
            // After it: a draft that was drawn over, or whose field is gone, goes aside.
            covered: () => {
                for (const [each, draft] of all) {
                    if (each.isConnected && read(each) === draft.value) {
                        continue;
                    }

                    const now = each.isConnected ? each : find(draft.way);

                    const drew = waiting.get(each);

                    all.delete(each);
                    waiting.delete(each);

                    if (now !== each && usable(now, draft) && read(now) === draft.value) {
                        all.set(now, draft);

                        if (drew !== undefined) {
                            waiting.set(now, drew);
                        }
                    } else {
                        put(draft);
                    }
                }

                tell();
            },
            // The drafts that a change stores, as they are now: the page can empty their fields before the answer.
            within: (ops) => {
                const texts = textsOf(ops);

                return Array.from(all.values()).filter((draft) => draft.words.trim() !== "" && has(texts, draft, true)).map((draft) => Object.assign({}, draft));
            },
            // Whether a change must not go: nobody clicked for it, and it has a text that waits for the person.
            waits: (ops) => {
                if (acting > 0) {
                    return false;
                }

                if (choosing) {
                    return true;
                }

                const texts = textsOf(ops);
                const hits = Array.from(waiting.keys()).filter((each) => all.has(each) && has(texts, all.get(each), true));

                if (hits.length === 0) {
                    return aside.some((each) => !each.typed && each.base !== serverRevision && has(texts, each, true)) || Array.from(chosen).some((each) => texts.includes(each));
                }

                const typed = Array.from(all).filter(([each, draft]) => !waiting.has(each) && has(texts, draft, false));

                // The whole form, after the person typed in another field of it: theirs, and nobody has written since.
                if (typed.length > 0 && hits.every((each) => all.get(each).base === serverRevision)) {
                    return false;
                }

                // It is not saved either: the line has it too.
                for (const [each] of typed) {
                    waiting.set(each, null);
                }

                tell();
                return true;
            },
            // The page showed a tab again that the person had chosen: what it does in answer is not their act.
            choose: (value, run) => {
                chosen.add(bare(value));
                choosing = true;

                try {
                    run();
                } finally {
                    // One task later: what follows an await in the page is still a part of it.
                    setTimeout(() => { choosing = false; });
                }
            },
            // Changes that the server refused: before the page draws the old data again, the texts go to the app.
            refused: (batches) => {
                for (const { mine } of batches) {
                    for (const draft of mine) {
                        const each = find(draft.way);

                        if (usable(each, draft) && read(each) === draft.value && !all.has(each)) {
                            all.set(each, draft);
                        } else {
                            put(draft);
                        }
                    }
                }

                tell();
            },
            // A change of this page is stored: its text is no draft, and the others start from the new revision.
            saved: (batch, revision) => {
                const found = textsOf(batch.ops);

                for (const [each, draft] of all) {
                    if (draft.base === revision - 1) {
                        draft.base = revision;
                    }

                    if (draft.at < batch.at && draft.words.trim() !== "" && has(found, draft, false)) {
                        all.delete(each);
                        waiting.delete(each);
                    }
                }

                aside = aside.filter((each) => !has(found, each, false)).map((each) => each.base === revision - 1 ? Object.assign({}, each, { base: revision }) : each);
                tell();
            },
            leave: () => {
                self.tidy();
                return { drafts: list(), aside: aside };
            },
            arrive: (from) => {
                told = "";

                for (const draft of from.drafts) {
                    const each = find(draft.way);
                    const fits = usable(each, draft);

                    if (fits && read(each) === draft.value) {
                        continue;
                    }

                    if (!fits || draft.base !== serverRevision) {
                        put(draft);
                        continue;
                    }

                    const drew = read(each);

                    write(each, draft.value);

                    // A choice that this version does not have.
                    if (read(each) !== draft.value) {
                        write(each, drew);
                        put(draft);
                        continue;
                    }

                    all.set(each, Object.assign({}, draft, { at: ++moment }));
                    waiting.set(each, drew);
                }

                // After the fields have theirs: a text that stands in its field again is not aside.
                for (const draft of from.aside) {
                    put(draft);
                }

                tell();
            },
            // The person asked for their text: it goes over what is there, and the page hears it as if they typed it now.
            putBack: () => {
                const back = Array.from(waiting.keys()).filter((each) => all.has(each) && each.isConnected);
                const texts = aside;

                waiting.clear();
                chosen.clear();
                aside = [];

                for (const each of back) {
                    Object.assign(all.get(each), { base: serverRevision, at: ++moment });
                }

                for (const draft of texts) {
                    const each = find(draft.way);

                    if (!usable(each, draft)) {
                        aside.push(draft);
                        continue;
                    }

                    const other = all.get(each);

                    write(each, draft.value);
                    all.set(each, { way: draft.way, kind: draft.kind, value: read(each), words: draft.words, base: serverRevision, at: ++moment });

                    if (!back.includes(each)) {
                        back.push(each);
                    }

                    // The field had another text of theirs: that one waits in the line now.
                    if (other && other.value !== draft.value) {
                        put(other);
                    }
                }

                for (const each of back) {
                    if (each === back.at(-1)) {
                        each.focus({ preventScroll: true });
                    }

                    each.dispatchEvent(new Event("input", { bubbles: true }));
                    each.dispatchEvent(new Event("change", { bubbles: true }));
                }

                tell();
            },
            forget: () => {
                aside = [];

                for (const [each, drew] of waiting) {
                    if (drew !== null && each.isConnected) {
                        write(each, drew);
                    }

                    all.delete(each);
                }

                waiting.clear();
                tell();
            },
        };

        return self;
    })();

    const leave = () => {
        const active = document.activeElement;
        const focus = active && active !== document.body ? wayTo(active) : null;
        const mine = drafts.leave();
        const secrets = Array.from(document.querySelectorAll("input")).some((each) => secret(each) && each.value !== "" && each.value !== each.defaultValue);
        const long = mine.drafts.concat(mine.aside).some((each) => String(each.value).length > (each.kind === "html" ? 200000 : 20000)) || mine.drafts.length > 100;
        let caret = null;

        try {
            caret = typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
        } catch {}

        return {
            drafts: mine.drafts.slice(0, 100), aside: mine.aside.slice(0, 20), revision: serverRevision,
            scrolled: Array.from(document.querySelectorAll("*")).filter((each) => each.scrollTop > 0 && each !== document.scrollingElement)
                .slice(0, 20).map((each) => [wayTo(each), each.scrollTop]),
            tabs: Array.from(document.querySelectorAll("pi-tabs")).slice(0, 20).map((each) => each.value),
            focus: focus, caret: caret, x: scrollX, y: scrollY,
            held: held || secrets,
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
        // A tab can stand for shared data: with newer data, what the page drew stays.
        if (from.revision === serverRevision) {
            Array.from(document.querySelectorAll("pi-tabs")).forEach((each, index) => {
                if (from.tabs[index] !== undefined && from.tabs[index] !== each.value) {
                    each.value = from.tabs[index];
                    drafts.choose(each.value, () => each.dispatchEvent(new Event("change", { bubbles: true })));
                }
            });
        }

        drafts.arrive(from);

        for (const [name, top] of from.scrolled) {
            const part = find(name);

            if (part) {
                part.scrollTop = top;
            }
        }

        scrollTo(from.x, from.y);

        const focused = from.focus && find(from.focus);

        // The app gives this page the focus only when the old one had it, and that comes a moment later.
        const take = (tries) => {
            if (!document.hasFocus()) {
                if (tries > 0) {
                    setTimeout(take, 20, tries - 1);
                }

                return;
            }

            focused.focus({ preventScroll: true });

            if (from.caret) {
                try {
                    focused.setSelectionRange(from.caret[0], from.caret[1]);
                } catch {}
            }
        };

        if (focused) {
            take(25);
        }
    };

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
            drafts.forget();
            return;
        }

        if (message.kind === "state") {
            if (typeof message.revision !== "number" || !("value" in message)) {
                return;
            }

            if (loaded && message.revision < serverRevision) {
                return;
            }

            const from = message.requestId !== undefined ? "own" : loaded && message.revision > serverRevision ? "others" : undefined;

            serverValue = clone(message.value);
            serverRevision = message.revision;
            loaded = true;

            if (typeof message.requestId === "string") {
                const own = pending.findIndex((batch) => batch.id === message.requestId);

                if (own >= 0) {
                    const batch = pending[own];
                    pending.splice(own, 1);
                    drafts.saved(batch, serverRevision);
                    batch.resolve(serverRevision);
                }
            }

            refresh(from);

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
            refresh("others");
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
            memory: memory, title: title, short: short, needs: needs, alert: alertPerson, hold: hold }),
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
    const bridge = `<script>${THING_BRIDGE_SCRIPT.replace(/<\/script/gi, "<\\/script")}</script>`;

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
