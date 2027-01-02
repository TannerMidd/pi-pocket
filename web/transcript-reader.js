// An opt-in transcript belongs to one chosen drawing, in one document, for one visit. A card has
// no session reader: even its full and image reads can only address the two entries of this call.
import { api, changingAccount } from "./api-client.js";
import { sessionVisit, store } from "./store-state.js";
import { prefs } from "./theme.js";
import { publicBlock, publicEntry, publicLive, publicSlot } from "./transcript-data.js";
import { viewSynced } from "./view-cache.js";
import { viewAccess, viewKey } from "./views.js";

const positive = (n) => Number.isSafeInteger(n) && n > 0;
const freeze = Object.freeze;
const synced = (id) =>
    !changingAccount &&
    positive(id) &&
    store.state.connection === "open" &&
    !store.state.missing &&
    store.state.conversationId === id &&
    viewSynced(id);

export function transcriptReader(point, id, source) {
    if (!synced(id) || !viewAccess(point, "transcript")) {
        return;
    }

    const visit = sessionVisit();
    const key = viewKey(point);
    const accessStamp = store.state.me?.accessStamp;
    const allowed = () =>
        !visit.aborted &&
        store.state.me?.accessStamp === accessStamp &&
        synced(id) &&
        viewAccess(point, "transcript") &&
        viewKey(point) === key;

    return {
        visit,
        accessStamp,
        key,
        source,
        open: (current, lifetime) => reader(id, allowed, current, visit, lifetime),
    };
}

function reader(id, allowed, current, visit, lifetime) {
    const controller = new AbortController();
    const { signal } = controller;
    const stop = () => controller.abort();
    const active = () => !signal.aborted && allowed();
    const people = () => ({
        authors: store.state.view.authors,
        me: store.state.me?.id,
        users: store.state.users,
        thought: prefs().showThinking === "open",
    });

    // A fetch can outlive both its render and its session. Do not resolve, even with the old server's
    // error text, after a revocation. The normal routes check visibility, roles and fork ancestry.
    async function read(caller, get) {
        const check = () => {
            if (caller?.aborted || !active() || !current()) {
                throw Object.assign(new Error("This transcript is no longer available."), {
                    name: "AbortError",
                });
            }
        };

        check();
        const request = new AbortController();
        const abort = () => request.abort();

        signal.addEventListener("abort", abort);
        caller?.addEventListener("abort", abort);

        try {
            return await get(request.signal);
        } catch {
            throw new Error("Cannot read this transcript item.");
        } finally {
            signal.removeEventListener("abort", abort);
            caller?.removeEventListener("abort", abort);
            check();
        }
    }

    const entry = (entryId, caller) =>
        read(caller, async (signal) => {
            if (!positive(entryId)) {
                throw new Error();
            }

            const item = await api(`c/${id}/entry/${entryId}`, undefined, { signal });

            return publicEntry(item, people());
        });
    const page = ({ before, around, signal: caller } = {}) =>
        read(caller, async (signal) => {
            if (
                (before !== undefined && around !== undefined) ||
                (before !== undefined && !positive(before)) ||
                (around !== undefined && !positive(around))
            ) {
                throw new Error();
            }

            const query =
                around !== undefined ? `?around=${around}` : before ? `?before=${before}` : "";
            const items = await api(`c/${id}/history${query}`, undefined, { signal });
            const context = people();

            return freeze(items.map((item) => publicEntry(item, context)));
        });
    const image = (entryId, index, caller) =>
        read(caller, async (signal) => {
            if (!positive(entryId) || !Number.isSafeInteger(index) || index < 0) {
                throw new Error();
            }

            const response = await fetch(`/api/c/${id}/image/${entryId}/${index}`, {
                signal,
                cache: "no-store",
                redirect: "error",
                headers: { "X-Pocket": "1" },
            });

            if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) {
                throw new Error();
            }

            return response.blob();
        });

    // Reuse immutable entries across streaming renders, but not across permission or display changes.
    let previous;
    let cached;

    const snapshots = (source) => {
        const context = people();

        if (
            !previous ||
            previous.authors !== context.authors ||
            previous.users !== context.users ||
            previous.thought !== context.thought
        ) {
            previous = context;
            cached = new WeakMap();
        }

        const list = (items) => {
            if (!cached.has(items)) {
                cached.set(
                    items,
                    freeze(
                        items.map((item) => {
                            if (!cached.has(item)) {
                                cached.set(item, publicEntry(item, context));
                            }

                            return cached.get(item);
                        }),
                    ),
                );
            }

            return cached.get(items);
        };

        return freeze({
            signal,
            entry,
            page,
            image,
            entries: list(source.entries),
            history: source.history && list(source.history),
            live: publicLive(source.live, context.thought),
        });
    };

    function card({ call, result: candidate, slot, entryId }) {
        const matches = (item) => item?.callId === call.id && item.name === call.name;
        const result = matches(candidate) ? candidate : undefined;
        const input = publicBlock(call);
        const returned = result && publicEntry(result, people());

        return freeze({
            signal,
            entryId,
            input,
            result: returned,
            live: matches(slot) ? publicSlot(slot) : undefined,
            image: (index, caller) => image(result?.id, index, caller),
            full: async (caller) => {
                const [owner, response] = await Promise.all([
                    entry(entryId, caller),
                    result && entry(result.id, caller),
                ]);
                const block = owner.blocks?.find(
                    (item) =>
                        item.type === "toolCall" && item.id === call.id && item.name === call.name,
                );

                if (
                    !block ||
                    (response && (response.kind !== "toolResult" || !matches(response))) ||
                    !current() ||
                    !active()
                ) {
                    throw new Error("This call is no longer available.");
                }

                return freeze({
                    input: block,
                    result: response,
                    at: owner.at,
                    timing: owner.timing,
                });
            },
        });
    }

    return {
        active,
        show: (source) => (source.call ? card(source) : snapshots(source)),
        mount(refresh) {
            // A long timeline can contain many cards. A streamed token, scroll or clock update
            // does not change access. Only re-resolve selections when their authority changes.
            let previous;

            const check = ({ extensionsRev, me, server } = store.state) => {
                if (
                    previous &&
                    previous.revision === extensionsRev &&
                    previous.me === me &&
                    previous.clients === server?.ui &&
                    synced(id)
                ) {
                    return;
                }

                previous = { revision: extensionsRev, me, clients: server?.ui };

                // A disconnect and a fresh authorized view can precede the same draw.
                // Retire the old reads now and renew the reader, not the drawing, on that draw.
                if (!synced(id)) {
                    stop();
                    refresh();
                } else if (!active() || !current()) {
                    stop();
                }
            };

            const unsubscribe = store.subscribe(check);

            lifetime.addEventListener("abort", stop, { signal });
            visit.addEventListener("abort", stop, { signal });
            signal.addEventListener("abort", unsubscribe, { once: true });
            check();

            return stop;
        },
    };
}
