// One protected read-only mount. Only the standard public conversation rows go to the module that draws it.
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { earlierPane, watchPane } from "./pane-views.js";
import { PARTS } from "./shipped-points.js";
import { viewRows } from "./transcript-views.js";
import { itemsOf } from "./turns.js";
import { html } from "./ui.js";
import { loadedFrom } from "./view-merge.js";
import { renderView, viewKey } from "./views.js";

const empty = Object.freeze([]);

function prose(view, from) {
    if (!view) {
        return empty;
    }

    // A reader gets only authored prompts and text blocks. It never gets the authors' identities.
    const authors = {};
    const entries = [];

    for (const id of view.order.slice(from)) {
        const entry = view.entries.get(id);

        if (entry.kind === "user") {
            authors[id] = true;
        }

        if (entry.kind !== "other") {
            entries.push(entry);
        }
    }

    const blocks = view.live.generation?.message?.blocks;
    const partial = blocks?.length ? { kind: "assistant", blocks } : null;

    return viewRows(itemsOf(entries, partial), authors, (entry) => entry.text);
}

export function WorkspacePane({ session, open }) {
    const { id } = session;
    const root = useRef(null);
    const [{ view, status }, draw] = useState({ view: null, status: "loading" });
    const provider = viewKey(PARTS.Pane);
    const from = view ? loadedFrom(view) : 0;
    const rows = useMemo(() => prose(view, from), [view, from]);
    const select = () => open(id);

    useLayoutEffect(() => {
        if (provider) {
            return watchPane(id, root.current, draw);
        }
    }, [id, provider]);

    return html`<div
        ref=${root}
        data-part="workspace-pane"
        style="display:flex;flex:1;min-width:0;min-height:0;overflow:hidden"
    >
        ${renderView(
            PARTS.Pane,
            () => html`<button class="link" onClick=${select}>Open ${session.title}</button>`,
            () => ({
                model: {
                    conversationId: id,
                    session,
                    rows,
                    status,
                    busy: Boolean(view?.live.busy),
                    hasEarlier: from > 0,
                },
                actions: { open: select, earlier: () => earlierPane(id) },
            }),
        )}
    </div>`;
}
