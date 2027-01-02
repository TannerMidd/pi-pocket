// The lists share one public place. Only this boundary sees sessions' paths and the real sheet targets.
import { useEffect, useState } from "preact/hooks";
import { folderColor } from "../avatar.js";
import { shownArtifacts } from "../artifact-service.js";
import { featureOn } from "../store-state.js";
import { api, closeSheet, navigate, notify, openSheet, store } from "../store.js";
import { formatBytes, html, Icon, Loader, Sheet, timeAgo } from "../ui.js";
import { renderView } from "../views.js";

export function ArtifactRows({ all = false, entries, failed, remove }) {
    const { conversationId, me, sheet } = store.state;
    const parts = {};
    const targets = new Map();
    const colors = new Map();
    const items = [];

    for (const entry of entries ?? []) {
        const { id, title, type } = entry;
        const session = all ? entry.session : conversationId;

        if (all && !colors.has(session)) {
            const cwd = store.state.sessions.find((each) => each.id === session)?.cwd;

            colors.set(session, folderColor(cwd));
        }

        // The overview gives only the current version. The session sheet has all of them.
        for (const row of all ? [entry] : [...entry.versions].reverse()) {
            const version = all ? entry.current : row.version;
            const key = `${session}:${id}:${version}`;
            const at = all ? entry.updatedAt : row.createdAt;

            targets.set(key, { session, id, version });
            items.push(
                Object.freeze({
                    key,
                    session,
                    id,
                    title,
                    type,
                    version,
                    at,
                    versions: all ? entry.versions : entry.versions.length,
                    kind: entry.kind ?? type,
                    sessionTitle: all ? entry.sessionTitle : undefined,
                    color: colors.get(session),
                    size: formatBytes(row.size),
                    age: timeAgo(at),
                }),
            );

            if (remove) {
                parts[`delete:${key}`] = () => html`<button
                    class="icon-button artifact-delete"
                    title="Delete this artifact"
                    aria-label=${`Delete ${title}`}
                    onClick=${() => {
                        if (
                            me?.id === store.state.me?.id &&
                            me?.role === store.state.me?.role &&
                            store.state.sheet === sheet &&
                            shownArtifacts(store.state)?.includes(entry)
                        ) {
                            remove(entry);
                        }
                    }}
                >
                    <${Icon} name="trash" size=${16} />
                </button>`;
            }
        }
    }

    const open = (key) => {
        const row = targets.get(key);

        if (
            !row ||
            store.state.sheet !== sheet ||
            !me ||
            me.id !== store.state.me?.id ||
            me.role !== store.state.me.role ||
            conversationId !== store.state.conversationId ||
            (store.state.me.sessions && !store.state.me.sessions.includes(row.session))
        ) {
            return;
        }

        const viewer = { type: "viewer", id: row.id, version: row.version };

        if (all) {
            closeSheet();
            navigate(row.session, { sheet: viewer });
        } else if (row.session === store.state.conversationId) {
            openSheet(viewer);
        }
    };

    if (failed) {
        parts.Error = () => html`<p class="warn">${failed}</p>`;
    }

    const model = {
        all,
        available: featureOn("artifacts"),
        conversationId,
        items: Object.freeze(items),
        loading: !entries && !failed,
    };
    const plain = () =>
        parts.Error?.() ??
        (model.loading
            ? html`<${Loader} label="Looking" />`
            : items.length === 0
              ? html`<p class="muted">No artifacts yet.</p>`
              : items.map(
                    (row) => html`<button class="dialog-row" onClick=${() => open(row.key)}>
                ${row.title} · v${row.version}
            </button>`,
                ));

    return renderView("core:artifacts", plain, () => ({ model, actions: { open }, parts }));
}

/** All artifacts, across sessions: a tap opens the current version in its session. */
export function AllArtifactsSheet() {
    const [entries, setEntries] = useState(null);
    const [failed, setFailed] = useState(null);

    useEffect(() => {
        let open = true;

        api("artifacts").then(
            (list) => open && setEntries(list),
            (error) => {
                if (open) {
                    setFailed(error.message);
                    notify("error", error.message);
                }
            },
        );

        return () => {
            open = false;
        };
    }, []);

    return html`<${Sheet} title="All artifacts" onClose=${closeSheet} wide=${true} size="list">
        <${ArtifactRows} all=${true} entries=${entries} failed=${failed} />
    <//>`;
}
