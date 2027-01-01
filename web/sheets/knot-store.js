// Tools → Extensions → Knots (beta 5 design §2.2, step 2): where knots are kept, for the owner only. While the move to
// the indexed tables waits (knots read-only until a verified backup) or is held (knots that do not fit the new limits),
// 1 line says so, with Try again, and each knot that does not fit, with Open. Nobody else sees it (`GET /api/knots/store`).
import { useEffect, useState } from "preact/hooks";
import { KnotInspector } from "../knot-points.js";
import { api, attempt, store } from "../store.js";
import { html } from "../ui.js";

export function KnotStore() {
    const owner = store.state.me?.role === "owner" && store.state.me.sessions === undefined;
    const [state, setState] = useState(null);
    const [busy, setBusy] = useState(false);
    const [open, setOpen] = useState(null);

    useEffect(() => {
        if (owner) {
            api("knots/store").then(setState, () => setState(null));
        }
    }, [owner]);

    if (!owner || !state?.line) {
        return null;
    }

    const retry = () => {
        setBusy(true);
        attempt(() => api("knots/store/retry", {}))
            .then((answer) => answer !== undefined && setState(answer))
            .finally(() => setBusy(false));
    };

    return html`<section class="library-group" data-part="knot-store">
        <h3>Knots</h3>
        <div class="setting wrap">
            <p class="small warn grow">${state.line}</p>
            ${
                state.mode === "held" &&
                html`<button class="button small" disabled=${busy} onClick=${retry}>Try again</button>`
            }
        </div>
        ${(state.held?.knots ?? []).map(
            (knot) => html`<div key=${`${knot.id}:${knot.over}`}>
                <div class="setting-row">
                    <div class="setting-text">
                        <span>${knot.name}</span>
                        <span>${knot.type} · ${knot.over} over by ${knot.by}</span>
                    </div>
                    <button
                        class="button small"
                        aria-expanded=${open === knot.id}
                        onClick=${() => setOpen(open === knot.id ? null : knot.id)}
                    >
                        Open
                    </button>
                </div>
                ${open === knot.id && html`<${KnotInspector} id=${knot.id} />`}
            </div>`,
        )}
    </section>`;
}
