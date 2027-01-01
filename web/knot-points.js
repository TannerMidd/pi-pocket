// The Mesh UI points of knots. A module contributes a view, a card, a creation form, or actions for a knot type
// (`<module>.<name>`) or an interface (`cap:<name>`) as the key; a place view draws the knots of one place. A module's
// own page reads them with `pocket.usePoint`: the app has no knot screen yet, so nothing of the app draws the generic
// card, inspector and fallback here (`pickFor` and `KnotFallback` are for that screen: a type's own contribution first,
// then one for its interfaces, and else the generic inspector).
// Only while the depth feature `universalKnots` is on: `points.js` adds these points then.
import htm from "htm";
import { Component, h } from "preact";
import { api } from "./api-client.js";

// Not `./ui.js`: it imports `points.js`, which imports this file.
const html = htm.bind(h);

const keyed = (title) => ({ mode: "keyed", title });

/** The 5 points, by name. Each key is a knot type or an interface: `acme-docs.document`, `cap:text-document`. */
export const KNOT_POINTS = Object.freeze({
    "pocket.knot.view": keyed("Knot views"),
    "pocket.knot.card": keyed("Knot cards"),
    "pocket.knot.actions": {
        mode: "list",
        title: "Knot actions",
        validate: ({ keys }) => keys.length > 0 || "name a knot type or an interface in key",
    },
    "pocket.knot.make": keyed("Make a knot"),
    "pocket.place.view": { mode: "list", title: "Place views" },
});

/** What a knot answers to, most specific first: its type, then its type's interfaces. */
export function knotKeys(knot, types) {
    const type = types?.find((each) => each.id === knot.type);

    return [knot.type, ...(type?.interfaces ?? [])];
}

/** The contribution of a keyed point for a knot: its type's own, else its first interface's. */
export function pickFor(contributions, knot, types) {
    for (const key of knotKeys(knot, types)) {
        const found = contributions.find((each) => [each.key].flat().includes(key));

        if (found !== undefined) {
            return found;
        }
    }

    return undefined;
}

/** The actions of a list point that fit a knot: every contribution for its type or one of its interfaces. */
export function actionsFor(contributions, knot, types) {
    const keys = new Set(knotKeys(knot, types));

    return contributions.filter((each) => [each.key].flat().some((key) => keys.has(key)));
}

/** The server's knots, for the generic views. Each call is checked against the person's live role. */
export const knotsClient = Object.freeze({
    list: (query = {}) => api(`knots?${new URLSearchParams(query)}`),
    types: () => api("knots/types"),
    get: (id, through) =>
        api(
            `knots/${encodeURIComponent(id)}${through ? `?through=${encodeURIComponent(through)}` : ""}`,
        ),
    invoke: (id, action, input, throughPlaceId) =>
        api(`knots/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`, {
            input,
            ...(throughPlaceId ? { throughPlaceId } : {}),
        }),
    links: (id, direction = "both") =>
        api(`knots/${encodeURIComponent(id)}/links?direction=${encodeURIComponent(direction)}`),
    /** The live stream of a knot whose type has `liveHub`: ready, presence, knot, event, closed, deleted. */
    stream: (id) => new EventSource(`/api/knots/${encodeURIComponent(id)}/stream`),
});

/** One line for a knot: its name, and its type when the type is off. */
export function GenericKnotCard({ knot }) {
    return html`
        <span class="knot-card" title=${knot.description ?? knot.type}>
            ${knot.name}${knot.available ? "" : html` <small>(${knot.type} is off)</small>`}
        </span>
    `;
}

/** The inspector: the knot's summary, and a button for each action its role allows. */
export function GenericKnotInspector({ knot, type, onAction }) {
    const granted = new Set(knot.access.capabilities);
    const actions = knot.available
        ? (type?.actions ?? []).filter((each) => granted.has(each.capability))
        : [];

    return html`
        <section class="knot-inspector">
            <h2>${knot.name}</h2>
            ${knot.available ? null : html`<p>${knot.type} is off. Its knot stays, read-only.</p>`}
            <dl>
                ${Object.entries(knot.summary).map(
                    ([name, value]) => html`<dt>${name}</dt><dd>${String(value)}</dd>`,
                )}
            </dl>
            ${actions.map(
                (each) => html`
                    <button type="button" onClick=${() => onAction?.(each.name)}>${each.label}</button>
                `,
            )}
        </section>
    `;
}

/** Draws a contributed view, and the generic inspector when it throws. */
export class KnotFallback extends Component {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    render({ view, knot, type, onAction }) {
        if (this.state.failed || typeof view !== "function") {
            return html`<${GenericKnotInspector} knot=${knot} type=${type} onAction=${onAction} />`;
        }

        return html`<${view} knot=${knot} type=${type} onAction=${onAction} />`;
    }
}
