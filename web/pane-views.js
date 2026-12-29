// The other sessions a workspace actually shows. These views never enter the active route, notifications or device cache.
import { api } from "./api-client.js";
import { onPageVisibility, pageVisible } from "./host.js";
import { emptyView, store } from "./store-state.js";
import { goesOn, loadedFrom, mergeView } from "./view-merge.js";

const mounted = new Map();
let stream;
let visit = 0;
let active;
let seq = 0;
let pending;
let sent = false;
let retries = 0;

// The first hello on a stream starts visit 0. A switch acknowledges the visit the server will accept.
export function paneVisit(connection, id, number) {
    if (connection === stream && (number === undefined || number === visit)) {
        return;
    }

    stream = connection;
    visit = number ?? 0;
    active = id;
    sent = false;
    seq++;

    if (mounted.size) {
        schedule();
    }
}

function schedule(delay = 0) {
    clearTimeout(pending);
    pending = setTimeout(send, delay);
}

function send() {
    const { streamId, server, conversationId, me } = store.state;

    if (!stream || stream !== streamId || active !== conversationId || !server?.panes) {
        return;
    }

    const ids = [];

    for (const [id, reader] of mounted) {
        if (reader.visible && pageVisible() && !me?.sessions && ids.length < server.panes) {
            ids.push(id);
        } else {
            reader.update(null, reader.visible && pageVisible() ? "missing" : "loading");
        }
    }

    if (!sent && !ids.length) {
        return;
    }

    const version = ++seq;

    for (const id of ids) {
        mounted.get(id).seq = version;
    }

    sent = true;
    api("panes", { connection: stream, visit, seq: version, ids }).then(
        () => {
            if (version === seq) {
                sent = ids.length > 0;
                retries = 0;
            }
        },
        () => {
            if (version === seq) {
                schedule(Math.min(1000 * 2 ** retries++, 30000));
            }
        },
    );
}

onPageVisibility(() => {
    if (mounted.size) {
        schedule();
    }
});

// A full snapshot begins each list. An old frame, request or event cannot supply a newer mount's rows.
export function applyPane({ seq: version, id, missing, view }) {
    const reader = mounted.get(id);

    if (
        !reader?.visible ||
        version !== seq ||
        reader.seq !== version ||
        active !== store.state.conversationId
    ) {
        return;
    }

    if (missing) {
        reader.update(null, "missing");
    } else if (view.conversation.id === id) {
        const before = reader.view ?? emptyView();

        if (view.orderFrom !== undefined && !goesOn(before, view)) {
            schedule();

            return;
        }

        reader.update(mergeView(before, view), "ready");
    }
}

export function watchPane(id, element, draw) {
    const reader = {
        update(view, status) {
            reader.view = view;
            draw({ view, status });
        },
    };
    const observer = new IntersectionObserver(([entry]) => {
        const visible =
            entry.isIntersecting &&
            entry.intersectionRect.width > 0 &&
            entry.intersectionRect.height > 0;

        if (mounted.get(id) === reader && Boolean(reader.visible) !== visible) {
            reader.visible = visible;
            schedule();
        }
    });

    mounted.set(id, reader);
    observer.observe(element);

    return () => {
        observer.disconnect();

        if (mounted.get(id) === reader) {
            mounted.delete(id);
            schedule();
        }
    };
}

/** Earlier prose from this subscription only. A compaction or role change while it loads retires the response. */
export async function earlierPane(id) {
    const reader = mounted.get(id);
    const view = reader?.view;
    const version = reader?.seq;
    const before = view && view.order[loadedFrom(view)];

    if (!before || !reader.visible || reader.loading || version !== seq) {
        return;
    }

    reader.loading = true;
    reader.update(view, "earlier");
    const current = () =>
        mounted.get(id) === reader && version === seq && reader.view?.order.includes(before);

    try {
        const earlier = await api("panes/earlier", {
            connection: stream,
            seq: version,
            id,
            before,
        });

        if (current()) {
            const keep = new Set(reader.view.order);
            const entries = new Map(reader.view.entries);

            for (const entry of earlier) {
                if (keep.has(entry.id) && !entries.has(entry.id)) {
                    entries.set(entry.id, entry);
                }
            }

            reader.update({ ...reader.view, entries }, "ready");
        }
    } catch {
        if (current()) {
            reader.update(reader.view, "retry");
        }
    } finally {
        reader.loading = false;
    }
}
