// The open widgets on the tab's own connection: the app says which ones it has open (`POST /api/widgets/open`), and hears
// all of them as `widget` events. A reconnect says them again and starts from fresh state, not from old permissions.
import { api, closeSheet, onWidget, openSheet, store } from "./store.js";

/** Waits before the list is sent again after a send failed, growing with each failure. */
const RETRY_MS = [1000, 3000, 10_000];

/** Each open widget: what is known of it, and who draws it. */
const open = new Map();
/** Those that need their state again: opened just now, or the connection was away. */
const fresh = new Set();
let seq = 0;
/** Each page that asks for live data gets a number: what the server says to an earlier one is dropped. */
let pages = 0;
let sent = null;
let timer = 0;
let failures = 0;
let stream = null;

function update(id, patch) {
    const one = open.get(id);

    if (one) {
        one.view = { ...one.view, ...patch };
        one.draw(one.view);
    }
}

const settle = (delay = 0) => {
    clearTimeout(timer);
    timer = setTimeout(sendOpen, delay);
};

function sendOpen() {
    const { streamId } = store.state;

    if (!streamId || store.state.connection === "closed") {
        return;
    }

    const ids = [...open.keys()];
    const again = ids.filter((id) => fresh.has(id));
    const live = Object.fromEntries(
        ids.flatMap((id) => {
            const { wish } = open.get(id);

            return wish
                ? [[id, { version: wish.version, topics: wish.topics, page: wish.page }]]
                : [];
        }),
    );
    const key = `${streamId}:${ids.join()}:${Object.values(live).map((each) => each.page)}`;

    // A person with no widget sends nothing.
    if (again.length === 0 && (key === sent || (ids.length === 0 && sent === null))) {
        return;
    }

    sent = key;
    fresh.clear();
    api("widgets/open", { connection: streamId, ids, fresh: again, live, seq: ++seq }).then(
        () => {
            failures = 0;
        },
        () => {
            sent = null;
            again.forEach((id) => fresh.add(id));
            settle(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
        },
    );
}

store.subscribe((state) => {
    const now = state.connection === "closed" ? null : state.streamId;

    if (now === stream) {
        return;
    }

    stream = now;
    // The new connection knows none of them.
    sent = null;

    for (const id of open.keys()) {
        fresh.add(id);
        update(id, { online: false, people: [] });

        const { wish } = open.get(id);

        if (wish) {
            wish.page = ++pages;
            wish.tell({ status: "offline" });
        }
    }

    if (now) {
        settle();
    }
});

/** Close a sheet about the widget that its new access does not cover, or any (`access` null). */
function dismiss(id, access) {
    const { sheet } = store.state;

    if (
        sheet?.thing?.id === id &&
        (!access ||
            (sheet.type === "widget-edit"
                ? sheet.write && !access.write
                : sheet.admin && !access.admin))
    ) {
        closeSheet();
    }
}

/** The widget itself: its name, versions, and this person's access. The newest read wins. */
async function read(id) {
    const one = open.get(id);

    if (!one) {
        return;
    }

    const turn = (one.turn = (one.turn ?? 0) + 1);

    try {
        const detail = await api(`things/${id}`);

        if (open.get(id) === one && one.turn === turn) {
            dismiss(id, detail.access.capabilities);
            update(id, { detail });
        }
    } catch (error) {
        if (open.get(id) !== one || one.turn !== turn) {
            return;
        }

        if ([403, 404].includes(error.status)) {
            gone(id);
        } else {
            // Without it the widget cannot start: again soon, for as long as it is open.
            setTimeout(() => open.get(id) === one && one.turn === turn && read(id), 3000);
        }
    }
}

function gone(id) {
    dismiss(id, null);
    open.get(id).wish?.tell({ status: "denied" });
    update(id, { online: false, detail: null, snapshot: null, people: [], gone: true });
}

const heard = {
    ready(id, { state, presence }) {
        update(id, { online: true, snapshot: state, people: presence });
        void read(id);
    },
    live(id, now) {
        const { wish } = open.get(id);

        if (wish?.page === now.page) {
            wish.tell(now);
        }
    },
    state: (id, { revision, value, requestId, by }) =>
        update(id, { snapshot: { revision, value, requestId, by } }),
    presence: (id, { people }) => update(id, { people }),
    version: read,
    thing: read,
    errors(id, { errors }) {
        const { detail } = open.get(id).view;

        if (detail) {
            update(id, { detail: { ...detail, thing: { ...detail.thing, errors } } });
        }
    },
    closed: gone,
    deleted(id) {
        const { sheet } = store.state;

        // The event may beat the response to our own delete.
        if (sheet?.type === "widget-delete" && sheet.thing.id === id) {
            openSheet({ type: "widgets" });
        }

        gone(id);
    },
};

onWidget(({ thing, event, data }) => {
    if (open.has(thing)) {
        heard[event]?.(thing, data);
    }
});

/**
 * The page of the open widget `id` that shows asks for live data (`{ version, topics }`), or for none (null). `tell`
 * hears what the server says: `{ status, … }`, as `src/server/widget-live.ts` writes it.
 */
export function followLive(id, wish, tell) {
    const one = open.get(id);

    if (!one || (!wish && !one.wish)) {
        return;
    }

    one.wish = wish && { ...wish, page: ++pages, tell };

    if (wish && !one.view.online) {
        tell({ status: "offline" });
    }

    settle();
}

/**
 * Follow the widget `id`, one that no one follows yet: `draw` gets `{ online, people, snapshot, detail }` at each change,
 * and `gone` once it was deleted or is not this person's to see. Returns how to stop.
 */
export function watchWidget(id, draw) {
    const one = { view: { people: [], online: false }, draw };

    open.set(id, one);
    fresh.add(id);
    settle();

    return () => {
        if (open.get(id) === one) {
            open.delete(id);
            settle();
        }
    };
}
