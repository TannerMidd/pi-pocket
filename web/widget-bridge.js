// The single-use ticket admits one document. Never send data to the browsing context after navigation.
import { api, store, uid } from "./store.js";

const CHANNEL = "pocket-html-widget";
const reserved = new Set(["__proto__", "constructor", "prototype"]);
const index = (n) => Number.isSafeInteger(n) && n >= 0;
const pathPart = (key) => index(key) || (typeof key === "string" && !reserved.has(key));

function validOp(op) {
    if (!Array.isArray(op) || !Array.isArray(op[1]) || !op[1].length || !op[1].every(pathPart)) {
        return false;
    }

    const [verb, , value] = op;

    switch (verb) {
        case "s":
            return op.length === 3;
        case "d":
            return op.length === 2;
        case "a":
            return op.length === 3 && typeof value === "string";
        case "t":
            return op.length === 3 && index(value);
        case "p":
            return op.length === 5 && index(value) && index(op[3]) && Array.isArray(op[4]);
        case "m":
            return (
                op.length === 3 &&
                Array.isArray(value) &&
                new Set(value).size === value.length &&
                value.every((i) => index(i) && i < value.length)
            );
        default:
            return false;
    }
}

// Structured clones can contain cycles, sparse arrays and repeated references. Bound them before serializing.
function validOps(ops) {
    if (!Array.isArray(ops) || !ops.length || ops.length > 4096) {
        return false;
    }

    let budget = 2097152;
    const seen = new Set();

    const json = (value, depth) => {
        if (--budget < 0 || depth > 128) {
            return false;
        }

        if (value === null || typeof value === "boolean" || Number.isFinite(value)) {
            return true;
        }

        if (typeof value === "string") {
            budget -= value.length;

            return budget >= 0;
        }

        if (typeof value !== "object" || seen.has(value)) {
            return false;
        }

        seen.add(value);

        if (Array.isArray(value)) {
            return (
                value.length <= budget &&
                value.length === Object.keys(value).length &&
                value.every((item) => json(item, depth + 1))
            );
        }

        return (
            Object.getPrototypeOf(value) === Object.prototype &&
            Object.keys(value).every(
                (key) => !reserved.has(key) && json(key, depth + 1) && json(value[key], depth + 1),
            )
        );
    };

    return json(ops, 0) && ops.every(validOp) && JSON.stringify(ops).length <= 2097152;
}

const isText = (value, most) => typeof value === "string" && value.length <= most;
const isPair = (each) => Array.isArray(each) && each.length === 2 && isText(each[0], 2000);
/** What a page leaves when it cannot say it: its drafts as it last told them. */
const leftOf = (drafts) => ({ ...drafts, scrolled: [], x: 0, y: 0 });
const NO_DRAFTS = Object.freeze({ drafts: [], aside: [] });
const KINDS = ["text", "html"];
const TOPICS = ["agents", "usage", "jobs", "events"];

/** The texts of the person that nothing saved, rebuilt from the fields they may have (`thing-frame.ts`, "Drafts"). */
export function readDrafts(raw) {
    const clean = (list, most) =>
        (Array.isArray(list) ? list : [])
            .filter(
                (each) =>
                    each &&
                    isText(each.way, 2000) &&
                    KINDS.includes(each.kind) &&
                    isText(each.value, each.kind === "html" ? 200000 : 20000) &&
                    isText(each.words, 200000) &&
                    index(each.base),
            )
            .slice(-most) // The newest are last.
            .map(({ way, kind, value, words, base, here }) => ({
                way,
                kind,
                value,
                words,
                base,
                ...(here !== undefined && { here: here === true }),
            }));

    return { drafts: clean(raw?.drafts, 100), aside: clean(raw?.aside, 20) };
}

/** What `carry` a page takes that starts with only the drafts kept by the app: after a reload, say. */
export const carryOf = (drafts) => ({ ...leftOf(readDrafts(drafts)), held: false, lost: false });

/** What a page leaves for the one that takes its place, rebuilt from the fields it may have. */
function carried(raw) {
    if (!raw || ![raw.drafts, raw.aside, raw.scrolled].every(Array.isArray)) {
        return null;
    }

    return {
        // The page's own words and markup, back into the same widget in the same sandbox: the app never draws them.
        ...readDrafts(raw),
        scrolled: raw.scrolled
            .filter((each) => isPair(each) && Number.isFinite(each[1]))
            .slice(0, 20),
        x: Number(raw.x) || 0,
        y: Number(raw.y) || 0,
        held: raw.held === true,
        lost: raw.lost !== false,
    };
}

export function attachWidget(
    frame,
    {
        id,
        version,
        url,
        current,
        report,
        review,
        failed,
        loaded,
        drawn,
        title,
        short,
        needs,
        alert,
        memory,
        drafts,
        key,
        /** The page asked for live data (`pocket-live`): it shares nothing, and leaves nothing for another page. */
        offline = false,
        live: wish,
    },
) {
    // The page posts to the window it is in: the app's, or a detached one.
    const host = frame.ownerDocument.defaultView;
    const path = `things/${id}`;
    const ticket = new URL(url, location.origin).searchParams.get("t");
    const request = new AbortController();
    const { signal } = request;
    const post = (suffix, body) => api(`${path}/${suffix}`, body, { signal });
    // What the page asked to store is stored, also when the page ends meanwhile: it closed, sleeps, or moved.
    const keep = (body) => api(`${path}/state`, body);
    let port;
    let loads = 0;
    let live;
    let snapshot;
    let revision = -1;
    let lastCommit;
    let presence;
    let presenceKey;
    let status;
    let nextPresence = 0;
    let presenceTimer;
    let errorTimer;
    const errors = new Set();
    const batch = [];
    const queue = [];
    let sending = false;
    let left;
    let kept = NO_DRAFTS;
    let pictured;
    const active = () => !signal.aborted && frame.isConnected && current();

    const reply = (message) => {
        if (active()) {
            port?.postMessage({ channel: CHANNEL, ...message });
        }
    };

    const receive = (state) => {
        const change = queue[0];

        if (
            change &&
            state?.requestId === change.requestId &&
            state.by?.id === change.person &&
            change.person &&
            state.revision === change.revision + 1
        ) {
            change.committed = state;
        }

        if (state && (!snapshot || state.revision >= snapshot.revision)) {
            snapshot = state;
        }
    };

    const flush = () => {
        // A stream event for our write can arrive first. Acknowledge before the frame replays pending ops.
        if (snapshot && !queue.length && revision < snapshot.revision) {
            revision = snapshot.revision;
            reply({
                kind: "state",
                revision,
                value: snapshot.value,
            });
        }
    };

    const publish = () => {
        clearTimeout(presenceTimer);

        if (!active() || !live?.online || status === undefined) {
            return;
        }

        if (Date.now() < nextPresence) {
            presenceTimer = setTimeout(publish, nextPresence - Date.now());

            return;
        }

        nextPresence = Date.now() + 105;
        post("presence", { client: live.client, value: status }).catch((error) => {
            if (active() && error.status !== 429) {
                report(error.message);
            }
        });
    };

    /** Where the widget is, how big, and whether anyone can see it. */
    const show = (value) => reply({ kind: "view", value });
    const theme = (value) => reply({ kind: "theme", value });
    const fonts = (faces) => reply({ kind: "fonts", faces });

    /**
     * What the page has that nothing saved, for the page that takes its place. `lost`: a part of it cannot go along, or
     * the page did not answer. `held`: the page asked to stay (`pi.hold`), or has a password or a file in it.
     */
    const leave = () =>
        new Promise((resolve) => {
            left = resolve;
            reply({ kind: "leave" });
            setTimeout(() => resolve({ ...leftOf(kept), held: false, lost: true }), 300);
        });

    /** The page's HTML as it looks now, or null when it does not answer. The page wrote it: trust nothing in it. */
    const picture = () =>
        new Promise((resolve) => {
            pictured = resolve;
            reply({ kind: "picture" });
            setTimeout(resolve, 500, null);
        });

    const arrive = (carry) => {
        kept = { drafts: carry.drafts, aside: carry.aside };
        reply({ kind: "arrive", carry });
    };

    function update(now) {
        const reconnect = !live?.online && now.online;

        live = now;
        receive(now.snapshot);

        if (!port) {
            return;
        }

        flush();

        if (presence !== now.people) {
            presence = now.people;
            const people = presence.map(({ personId, name, since, value }) => ({
                person: personId,
                name,
                since,
                value,
                me: personId === store.state.me?.id,
            }));
            const key = JSON.stringify(people);

            if (key !== presenceKey) {
                presenceKey = key;
                reply({ kind: "presence", people });
            }
        }

        if (reconnect) {
            publish();
        }
    }

    async function commit() {
        while (queue.length) {
            const change = queue[0];

            try {
                if (!live.online || !change.person || store.state.me?.id !== change.person) {
                    throw new Error("Offline. Wait for the widget to reconnect.");
                }

                const result = await keep({
                    ops: change.ops,
                    expectedRevision: change.revision,
                    requestId: change.requestId,
                }).catch((error) => {
                    // The stream can confirm a commit even if its HTTP response is lost.
                    if (change.committed) {
                        return change.committed;
                    }

                    throw error;
                });

                receive(result);
                revision = result.revision;
                lastCommit = change.id;
                // Resolve the optimistic batch and install the matching snapshot in the same frame turn.
                reply({ kind: "state", requestId: change.id, revision, value: result.value });
                reply({ kind: "changed", id: change.id, requestId: change.id, ok: true, revision });
                queue.shift();
            } catch (reason) {
                const error =
                    reason.status === 409
                        ? "Shared data changed. Check the latest value and try again."
                        : reason.message;

                if (reason.status === 409 && active()) {
                    await api(`${path}/state`, undefined, { signal }).then(receive, () => {});
                }

                // Roll back the entire dependent chain and install the snapshot in one frame turn.
                queue.length = 0;
                revision = snapshot.revision;
                reply({
                    kind: "changed",
                    id: change.id,
                    ok: false,
                    error,
                    revision,
                    value: snapshot.value,
                });

                if (active()) {
                    report(error);
                }
            }
        }

        flush();
    }

    function send(message) {
        // The session is chosen when the person confirms, never by the page.
        const answer = (error) => reply({ kind: "sent", id: message.id, ok: !error, error });

        if (!live.online || store.state.me?.role === "viewer" || sending) {
            answer(
                sending
                    ? "Another message is awaiting review."
                    : "Messages need a connection, and a person who can steer.",
            );

            return;
        }

        if (typeof message.json !== "string" || message.json.length > 65536) {
            answer("Invalid or oversized widget message.");

            return;
        }

        try {
            JSON.parse(message.json);
        } catch {
            answer("Invalid widget JSON.");

            return;
        }

        const requestId = uid();

        sending = true;
        review({
            json: message.json,
            cancel() {
                sending = false;
                answer("Cancelled.");
                review(null);
            },
            async confirm(session) {
                if (!active() || !live.online || !session) {
                    throw new Error("Choose a session first.");
                }

                await post("send", {
                    conversationId: session,
                    version,
                    requestId,
                    json: message.json,
                });
                sending = false;
                answer();
                review(null);
            },
        });
    }

    function onMessage({ data }) {
        if (!active() || !data || data.channel !== CHANNEL) {
            return;
        }

        // Such a page can hold what one person allowed one version to read. Shared data, presence, and errors reach other
        // people, and drafts another version. The page's own script asks for none of them, but it can be made to.
        if (offline && ["change", "presence-set", "drafts"].includes(data.kind)) {
            if (data.kind === "change" && typeof data.id === "string") {
                reply({
                    kind: "changed",
                    id: data.id,
                    ok: false,
                    error: "A widget that asks for live data shares nothing.",
                });
            }

            return;
        }

        const text = typeof data.text === "string" ? data.text.replace(/\s+/g, " ").trim() : "";

        if (data.kind === "drawn") {
            drawn?.();
        } else if (data.kind === "left") {
            const carry = carried(data.carry) ?? { ...leftOf(kept), held: false, lost: true };

            left?.(offline ? { ...carry, ...leftOf(NO_DRAFTS) } : carry);
        } else if (data.kind === "live") {
            if (
                offline &&
                Array.isArray(data.topics) &&
                data.topics.every((each) => TOPICS.includes(each))
            ) {
                wish?.(data.topics.length > 0 ? { version, topics: [...data.topics] } : null);
            }
        } else if (data.kind === "drafts") {
            kept = readDrafts(data.value);
            drafts?.(kept);
        } else if (data.kind === "picture") {
            pictured?.(typeof data.html === "string" ? data.html : null);
        } else if (data.kind === "title") {
            title?.(text.slice(0, 60));
        } else if (data.kind === "short") {
            short?.(data.value);
        } else if (data.kind === "needs") {
            needs?.(data.on === true);
        } else if (data.kind === "alert") {
            if (text) {
                alert?.(text.slice(0, 120));
            }
        } else if (data.kind === "memory") {
            if (typeof data.json === "string" && data.json.length <= 65536) {
                memory?.(data.json);
            }
        } else if (data.kind === "key") {
            key?.(data.key === "Escape" ? "Escape" : "Alt+W");
        } else if (data.kind === "presence-set") {
            if (typeof data.json === "string" && data.json.length <= 4096) {
                try {
                    status = JSON.parse(data.json);
                    publish();
                } catch {
                    // Invalid presence is not shared.
                }
            }
        } else if (data.kind === "error") {
            if (
                !["console", "uncaught", "blocked"].includes(data.source) ||
                typeof data.text !== "string"
            ) {
                return;
            }

            const text = data.text.slice(0, 2000);

            if (text && errors.size < 20 && !errors.has(text)) {
                errors.add(text);
                report(text);

                if (offline) {
                    return;
                }

                batch.push({ kind: data.source, text });
                errorTimer ??= setTimeout(() => {
                    errorTimer = undefined;
                    post("errors", { version, errors: batch.splice(0) }).catch(() => {});
                }, 250);
            }
        } else if (typeof data.id === "string" && data.id.length > 0 && data.id.length <= 200) {
            if (data.kind === "send") {
                send(data);
            } else if (data.kind === "change") {
                if (
                    queue.length >= 16 ||
                    !index(data.revision) ||
                    queue.some((item) => item.id === data.id) ||
                    !validOps(data.ops)
                ) {
                    reply({
                        kind: "changed",
                        id: data.id,
                        ok: false,
                        error: "Invalid or excessive widget changes.",
                    });
                } else if (
                    data.revision !== revision + queue.length ||
                    (data.after !== undefined && data.after !== (queue.at(-1)?.id ?? lastCommit)) ||
                    (queue.length > 0 && data.after === undefined)
                ) {
                    reply({
                        kind: "changed",
                        id: data.id,
                        ok: false,
                        error: "Shared data changed. Check the latest value and try again.",
                    });
                } else {
                    queue.push({
                        id: data.id,
                        requestId: uid(),
                        person: store.state.me?.id,
                        ops: data.ops,
                        revision: data.revision,
                    });

                    if (queue.length === 1) {
                        void commit();
                    }
                }
            }
        }
    }

    function handshake(event) {
        const data = event.data;

        if (
            port ||
            !active() ||
            event.source !== frame.contentWindow ||
            event.origin !== "null" ||
            !ticket ||
            data?.channel !== CHANNEL ||
            data.kind !== "ready" ||
            data.ticket !== ticket ||
            data.thing !== id ||
            data.version !== version ||
            event.ports.length !== 1
        ) {
            return;
        }

        port = event.ports[0];
        port.onmessage = onMessage;
        clearTimeout(timeout);
        loaded({ kit: data.kit === true });
        update(live);
    }

    const timeout = setTimeout(
        () => failed("The widget did not start. Reload to try again."),
        15000,
    );

    const navigation = () => {
        if (++loads > 1) {
            dispose();
            failed("The widget left its signed page. Reload to continue.");
        }
    };

    host.addEventListener("message", handshake);
    frame.addEventListener("load", navigation);

    function dispose() {
        request.abort();
        clearTimeout(timeout);
        clearTimeout(presenceTimer);
        clearTimeout(errorTimer);
        host.removeEventListener("message", handshake);
        frame.removeEventListener("load", navigation);
        port?.close();
    }

    return {
        update,
        show,
        theme,
        fonts,
        /** What the server says about the live data that this page asked for. */
        live: (now) => reply({ kind: "live", now }),
        leave,
        picture,
        arrive,
        /** The person's text that newer data kept out goes into its field now, or is dropped: they said so. */
        putBack: () => reply({ kind: "put-back" }),
        forget: () => reply({ kind: "forget" }),
        dispose,
        /** A change on its way, or a message that the person reviews: the page must stay for it. */
        busy: () => sending || queue.length > 0,
    };
}
