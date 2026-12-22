// One subscription per open widget. Reconnect from a fresh read, not a replay of old permissions.
import { api, closeSheet, openSheet, store, uid } from "./store.js";
import { closeWidget } from "./widget-target.js";

export function watchWidget(id, draw) {
    const path = `things/${id}`;
    const client = uid();
    let view = { client, people: [], online: false };
    let stream;
    let request;
    let refresh = 0;
    let retry;
    let watchdog;
    let polling = false;
    let failures = 0;
    let stopped = false;
    let ended = false;

    const update = (patch) => {
        if (!stopped) {
            view = { ...view, ...patch };
            draw(view);
        }
    };

    const clear = () => {
        clearTimeout(retry);
        clearTimeout(watchdog);
        request?.abort();
        stream?.close();
        stream = null;
    };

    const dismiss = (access) => {
        const sheet = store.state.sheet;

        if (
            sheet?.thing?.id === id &&
            (!access ||
                (sheet.type === "widget-edit"
                    ? sheet.write && !access.write
                    : sheet.admin && !access.admin))
        ) {
            closeSheet();
        }
    };

    const unavailable = () => {
        ended = true;
        clear();
        dismiss(null);
        update({
            online: false,
            detail: null,
            snapshot: null,
            people: [],
            error: "Widget deleted or access removed.",
        });
    };

    const disconnected = (error) => {
        if (ended || stopped) {
            return;
        }

        clear();

        if ([401, 403, 404].includes(error?.status)) {
            unavailable();

            return;
        }

        update({ online: false, people: [], error: "Connection lost. Reconnecting…" });
        retry = setTimeout(connect, Math.min(15000, 1000 * 2 ** failures++));
    };

    // A tunnel can hold the first event or stop forwarding small events later. Keep the
    // stream open for presence, but do not replay buffered data over a newer poll.
    const poll = () => {
        polling = true;
        watchdog = setTimeout(disconnected, 40000);
        metadata();
    };

    const metadata = async () => {
        const seq = ++refresh;
        const { signal } = request;

        try {
            const read = (url) => api(url, undefined, { signal });
            const [detail, snapshot, presence] = await Promise.all([
                read(path),
                polling && read(`${path}/state`),
                polling && read(`${path}/presence`),
            ]);

            if (signal.aborted || seq !== refresh) {
                return;
            }

            dismiss(detail.access.capabilities);

            if (polling) {
                failures = 0;
                clearTimeout(watchdog);
                retry = setTimeout(poll, 2000);
                update({ detail, snapshot, people: presence.people, online: true, error: "" });
            } else {
                update({ detail });
            }
        } catch (error) {
            if (!signal.aborted && seq === refresh) {
                disconnected(error);
            }
        }
    };

    const on = (name, handler) => {
        const active = stream;

        active.addEventListener(name, (event) => {
            if (stream !== active) {
                return;
            }

            if (!polling) {
                clearTimeout(watchdog);
                watchdog = setTimeout(poll, 40000);
            } else if (name !== "closed" && name !== "deleted") {
                return;
            }

            handler(JSON.parse(event.data));
        });
    };

    async function connect() {
        if (stopped || ended) {
            return;
        }

        clear();
        polling = false;
        watchdog = setTimeout(disconnected, 40000);
        request = new AbortController();
        const { signal } = request;

        // Read first: EventSource does not expose a 403 or 404.
        await metadata();

        if (signal.aborted) {
            return;
        }

        stream = new EventSource(`/api/${path}/stream?client=${client}`);
        const active = stream;

        clearTimeout(watchdog);
        watchdog = setTimeout(poll, 2000);

        stream.onerror = () => {
            if (active === stream && !polling) {
                disconnected();
            }
        };

        on("ready", ({ state, presence }) => {
            failures = 0;
            update({ online: true, error: "", snapshot: state, people: presence });
            metadata();
        });
        on("state", ({ revision, value, requestId, by }) =>
            update({ snapshot: { revision, value, requestId, by } }),
        );
        on("presence", ({ people }) => update({ people }));
        on("version", metadata);
        on("thing", metadata);
        on("errors", ({ errors }) => {
            if (view.detail) {
                update({ detail: { ...view.detail, thing: { ...view.detail.thing, errors } } });
            }
        });
        on("closed", ({ reason }) => {
            if (["forbidden", "forgotten"].includes(reason)) {
                unavailable();
            } else {
                disconnected();
            }
        });
        on("deleted", () => {
            // The event may beat the response to our own DELETE.
            const { sheet, widgetPanel } = store.state;

            if (
                sheet?.type === "widget-delete" &&
                sheet.thing.id === id &&
                widgetPanel?.id === id
            ) {
                closeWidget();
                closeSheet();
                openSheet({ type: "widgets" });
            }

            unavailable();
        });
        on("ping", () => {});
    }

    addEventListener("offline", disconnected);
    addEventListener("online", connect);
    connect();

    return () => {
        stopped = true;
        removeEventListener("offline", disconnected);
        removeEventListener("online", connect);
        clear();
    };
}
