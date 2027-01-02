// The Mesh UI points of knots. A module contributes a view, a card, a creation form, or actions for a knot type
// (`<module>.<name>`) or an interface (`cap:<name>`) as the key; a place view draws the knots of one place. A module's
// own page reads them with `pocket.usePoint`. The host's inspector (`KnotInspector`, the fallback of
// `pocket.knot.view`) draws any knot from `/api/knots/:id/inspector`: its summary and links, grant details for an admin
// only, and the type's inspector actions with scalar forms; an action with `danger` asks first (`pickFor` and
// `KnotFallback` choose: a type's own contribution first, then one for its interfaces, and else the inspector).
// Only while the depth feature `universalKnots` is on: `points.js` adds these points then.
import htm from "htm";
import { Component, h } from "preact";
import { useEffect, useState } from "preact/hooks";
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
    /** What the host's inspector shows this person (`knot-inspector.ts`). */
    inspect: (id, through) =>
        api(
            `knots/${encodeURIComponent(id)}/inspector${through ? `?through=${encodeURIComponent(through)}` : ""}`,
        ),
    /** An inspector action. One with `danger` needs `confirm`: its text, after the person said yes. */
    inspectorInvoke: (id, action, input, confirm, throughPlaceId) =>
        api(`knots/${encodeURIComponent(id)}/inspector/actions/${encodeURIComponent(action)}`, {
            input,
            ...(confirm === undefined ? {} : { confirm }),
            ...(throughPlaceId ? { throughPlaceId } : {}),
        }),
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

/**
 * The generic inspector of a knot: the host's inspector (`KnotInspector`). Only the type's inspector actions, with the
 * host's rules; `type` and `onAction` stay for callers of beta 4.
 */
export function GenericKnotInspector({ knot, through }) {
    return html`<${KnotInspector} id=${knot.id} through=${through} />`;
}

/** 1 scalar field of an inspector action's form. */
function FormField({ field, value, onInput }) {
    if (field.type === "boolean") {
        return html`
            <label>
                <input
                    type="checkbox"
                    checked=${value === true}
                    onChange=${(event) => onInput(event.currentTarget.checked)}
                />
                ${field.label}
            </label>
        `;
    }

    if (field.type === "choice") {
        return html`
            <label>
                ${field.label}
                <select
                    value=${value === undefined ? "" : String(value)}
                    onChange=${(event) => {
                        const picked = field.choices.find(
                            (each) => String(each) === event.currentTarget.value,
                        );

                        onInput(picked);
                    }}
                >
                    ${field.required ? null : html`<option value=""></option>`}
                    ${field.choices.map(
                        (each) => html`<option value=${String(each)}>${String(each)}</option>`,
                    )}
                </select>
            </label>
        `;
    }

    return html`
        <label>
            ${field.label}
            <input
                type=${field.type === "number" ? "number" : "text"}
                required=${field.required}
                value=${value ?? ""}
                onInput=${(event) => {
                    const text = event.currentTarget.value;

                    onInput(field.type === "number" && text !== "" ? Number(text) : text);
                }}
            />
        </label>
    `;
}

/** 1 inspector action: its form, and for an action with `danger`, the host's question before it runs. */
function InspectorAction({ knotId, action, through, onDone }) {
    const [input, setInput] = useState({});
    const [asking, setAsking] = useState(false);
    const [state, setState] = useState({});

    const run = async (confirm) => {
        setAsking(false);
        setState({ busy: true });

        try {
            const { output } = await knotsClient.inspectorInvoke(
                knotId,
                action.name,
                input,
                confirm,
                through,
            );

            setState({ output });
            onDone?.();
        } catch (error) {
            setState({ error: error.message });
        }
    };

    return html`
        <form
            class="knot-inspector-action"
            onSubmit=${(event) => {
                event.preventDefault();

                if (action.danger === undefined) {
                    void run();
                } else {
                    setAsking(true);
                }
            }}
        >
            ${action.fields.map(
                (field) => html`
                    <${FormField}
                        field=${field}
                        value=${input[field.name]}
                        onInput=${(value) => setInput({ ...input, [field.name]: value })}
                    />
                `,
            )}
            ${
                asking
                    ? html`
                      <p role="alert">${action.danger}</p>
                      <button type="button" onClick=${() => void run(action.danger)}>
                          ${action.label}
                      </button>
                      <button type="button" onClick=${() => setAsking(false)}>Cancel</button>
                  `
                    : html`<button type="submit" disabled=${state.busy === true}>${action.label}</button>`
            }
            ${state.error ? html`<p role="alert">${state.error}</p>` : null}
        </form>
    `;
}

/**
 * The host's inspector of 1 knot: what `/api/knots/:id/inspector` gives this person. Grant details come only for an
 * admin of the knot; the actions are the type's inspector actions that the person's role allows.
 */
export function KnotInspector({ id, through }) {
    const [data, setData] = useState(undefined);
    const [error, setError] = useState(undefined);
    const [round, setRound] = useState(0);

    useEffect(() => {
        let live = true;

        knotsClient.inspect(id, through).then(
            (value) => live && setData(value),
            (failure) => live && setError(failure.message),
        );

        return () => {
            live = false;
        };
    }, [id, through, round]);

    if (error !== undefined) {
        return html`<section class="knot-inspector"><p role="alert">${error}</p></section>`;
    }

    if (data === undefined) {
        return html`<section class="knot-inspector" aria-busy="true"></section>`;
    }

    const { knot, links, actions, sharing } = data;

    return html`
        <section class="knot-inspector">
            <h2 title=${knot.description ?? knot.type}>${knot.name}</h2>
            ${knot.available ? null : html`<p>${knot.type} is off. Its knot stays, read-only.</p>`}
            <dl>
                ${Object.entries(knot.summary).map(
                    ([name, value]) => html`<dt>${name}</dt><dd>${String(value)}</dd>`,
                )}
            </dl>
            ${
                links.length === 0
                    ? null
                    : html`
                      <ul class="knot-inspector-links">
                          ${links.map((link) => html`<li>${link.rel} · ${link.other.name}</li>`)}
                      </ul>
                  `
            }
            ${
                sharing === undefined
                    ? null
                    : html`
                      <ul class="knot-inspector-grants">
                          ${sharing.grants.map(
                              (grant) => html`<li>${grant.name} · ${grant.role}</li>`,
                          )}
                          ${sharing.groupGrants.map(
                              (grant) => html`<li>${grant.name} · ${grant.role}</li>`,
                          )}
                      </ul>
                  `
            }
            ${actions.map(
                (action) => html`
                    <${InspectorAction}
                        knotId=${knot.id}
                        action=${action}
                        through=${through}
                        onDone=${() => setRound(round + 1)}
                    />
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
            return html`<${KnotInspector} id=${knot.id} />`;
        }

        return html`<${view} knot=${knot} type=${type} onAction=${onAction} />`;
    }
}
