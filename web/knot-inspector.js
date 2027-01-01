// The host's knot inspector (beta 5 design §2.2): the fallback of `pocket.knot.view`, so every knot has a screen. The
// server (Track A2, `/api/knots/*`) checks the caller's live role on each read and each action: this page only draws
// what it gets.
//
// - The envelope, the summary and the links, to each caller who can read the knot.
// - Roles and grant details only to a caller with the manage role (`admin`), and only as the server sends them.
// - An action only when its type marks it `inspector: true`. An action with `replay: "unsafe"` is not there unless so.
// - An action with `danger` asks first, with that text.
// - A form from the action's `inputSchema` with scalar widgets only: text, number, true or false, and a choice from an
//   `enum`. An action whose input needs more than that is not there.
import { useEffect, useState } from "preact/hooks";
import { api, attempt, notify } from "./store.js";
import { html } from "./ui.js";

/** The roles of a knot, lowest first. */
const ROLES = ["none", "viewer", "participant", "editor", "admin"];
const manages = (role) => ROLES.indexOf(role) >= ROLES.indexOf("admin");

/** The widget of 1 scalar field of an `inputSchema`, or null when it is not scalar. */
function widgetOf(schema) {
    if (typeof schema !== "object" || schema === null) {
        return null;
    }

    if (Array.isArray(schema.enum)) {
        return schema.enum.every((each) => ["string", "number", "boolean"].includes(typeof each))
            ? { kind: "choice", values: schema.enum }
            : null;
    }

    return (
        {
            string: { kind: "text" },
            number: { kind: "number" },
            integer: { kind: "number", step: 1 },
            boolean: { kind: "switch" },
        }[schema.type] ?? null
    );
}

/**
 * The form of an action: its fields, each with its widget, or null when any field needs more than a scalar widget. An
 * action with no input has no fields.
 */
export function formOf(inputSchema) {
    if (inputSchema === undefined || inputSchema === null) {
        return [];
    }

    if (inputSchema.type !== "object" || typeof inputSchema.properties !== "object") {
        return null;
    }

    const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
    const fields = [];

    for (const [name, schema] of Object.entries(inputSchema.properties)) {
        const widget = widgetOf(schema);

        if (widget === null) {
            return null;
        }

        fields.push({ name, label: schema.title ?? name, required: required.has(name), ...widget });
    }

    return fields;
}

/** The actions that the inspector offers: marked for it, with a scalar form. */
export function inspectorActions(actions = []) {
    return actions
        .filter((action) => action.inspector === true)
        .map((action) => ({ ...action, fields: formOf(action.inputSchema) }))
        .filter((action) => action.fields !== null);
}

/** A field's value from what was typed: a number field gives a number, an empty optional one nothing. */
function valueOf(field, raw) {
    if (field.kind === "switch") {
        return raw === true;
    }

    if (field.kind === "number") {
        return raw === "" || raw === undefined ? undefined : Number(raw);
    }

    if (field.kind === "choice") {
        return field.values.find((each) => String(each) === raw) ?? undefined;
    }

    return raw === "" ? undefined : raw;
}

function Field({ field, value, onChange }) {
    if (field.kind === "switch") {
        return html`<label class="setting-row">
            <span class="grow">${field.label}</span>
            <input
                type="checkbox"
                checked=${value === true}
                onChange=${(event) => onChange(event.currentTarget.checked)}
            />
        </label>`;
    }

    if (field.kind === "choice") {
        return html`<label class="ask-field">
            <span>${field.label}</span>
            <select
                value=${value ?? ""}
                onChange=${(event) => onChange(event.currentTarget.value)}
            >
                ${!field.required && html`<option value=""></option>`}
                ${field.values.map((each) => html`<option value=${String(each)}>${String(each)}</option>`)}
            </select>
        </label>`;
    }

    return html`<label class="ask-field">
        <span>${field.label}</span>
        <input
            type=${field.kind === "number" ? "number" : "text"}
            step=${field.step}
            value=${value ?? ""}
            required=${field.required}
            onInput=${(event) => onChange(event.currentTarget.value)}
        />
    </label>`;
}

/** 1 action with its form. `danger` asks first, in the host's words and the type's. */
function Action({ knot, action, through, onDone }) {
    const [values, setValues] = useState({});
    const [busy, setBusy] = useState(false);
    const ready = action.fields.every(
        (field) =>
            !field.required ||
            field.kind === "switch" ||
            valueOf(field, values[field.name]) !== undefined,
    );

    const run = (event) => {
        event.preventDefault();

        if (action.danger && !confirm(`${action.label ?? action.name}: ${action.danger}`)) {
            return;
        }

        const input = {};

        for (const field of action.fields) {
            const value = valueOf(field, values[field.name]);

            if (value !== undefined) {
                input[field.name] = value;
            }
        }

        setBusy(true);
        attempt(() =>
            api(`knots/${encodeURIComponent(knot.id)}/actions/${encodeURIComponent(action.name)}`, {
                input,
                ...(through ? { throughPlaceId: through } : {}),
            }),
        )
            .then((answer) => {
                if (answer !== undefined) {
                    notify("info", `${action.label ?? action.name}: done.`);
                    onDone();
                }
            })
            .finally(() => setBusy(false));
    };

    return html`<form class="knot-action" data-action=${action.name} onSubmit=${run}>
        ${action.fields.map(
            (field) => html`<${Field}
                key=${field.name}
                field=${field}
                value=${values[field.name]}
                onChange=${(value) => setValues({ ...values, [field.name]: value })}
            />`,
        )}
        <button class="button small" type="submit" disabled=${busy || !ready}>
            ${action.label ?? action.name}
        </button>
    </form>`;
}

/** The inspector of knot `id`, read as this person (through the place `through`, when given). */
export function KnotInspector({ id, through }) {
    const [state, setState] = useState({ status: "loading" });
    const [turn, reload] = useState(0);

    useEffect(() => {
        let gone = false;
        const query = through ? `?through=${encodeURIComponent(through)}` : "";
        const path = `knots/${encodeURIComponent(id)}`;

        Promise.all([api(`${path}${query}`), api(`${path}/links`), api("knots/types")]).then(
            ([knot, links, types]) => {
                if (!gone) {
                    const type = types.items?.find((each) => each.id === knot.type);

                    setState({ status: "ready", knot, links: links.items ?? [], type });
                }
            },
            (error) => !gone && setState({ status: "failed", error }),
        );

        return () => {
            gone = true;
        };
    }, [id, through, turn]);

    if (state.status === "loading") {
        return html`<div class="knot-inspector muted small">Loading…</div>`;
    }

    if (state.status === "failed") {
        // A knot with no role and a missing one both answer 404: say the same for both.
        return html`<div class="knot-inspector muted">
            ${state.error?.status === 404 ? "Not found." : state.error?.message}
        </div>`;
    }

    const { knot, links, type } = state;
    const summary = Object.entries(knot.summary ?? {});
    const actions = knot.available === false ? [] : inspectorActions(type?.actions);
    const grants = manages(knot.access?.role) && Array.isArray(knot.grants) ? knot.grants : null;

    return html`<section class="knot-inspector" data-part="knot-inspector" data-knot=${knot.id}>
        <header>
            <h3>${knot.name}</h3>
            <span class="muted small">${type?.title ?? knot.type}</span>
        </header>
        ${knot.description && html`<p>${knot.description}</p>`}
        ${
            summary.length > 0 &&
            html`<dl class="knot-summary">
                ${summary.map(
                    ([name, value]) => html`<div class="setting-row" key=${name}>
                        <dt class="setting-text">${name}</dt>
                        <dd class="small">${String(value)}</dd>
                    </div>`,
                )}
            </dl>`
        }
        ${
            links.length > 0 &&
            html`<div class="label">Links</div>
                <ul class="knot-links">
                    ${links.map(
                        (link) => html`<li key=${link.id}>
                            <span class="muted small">${link.rel}</span> ${link.other?.name ?? link.to}
                        </li>`,
                    )}
                </ul>`
        }
        ${
            grants &&
            html`<div class="label">Roles</div>
                <ul class="knot-grants" data-part="knot-grants">
                    ${grants.map(
                        (grant) => html`<li key=${`${grant.kind}:${grant.subject}`}>
                            ${grant.name ?? grant.subject} <span class="muted small">${grant.role}</span>
                        </li>`,
                    )}
                </ul>`
        }
        ${
            actions.length > 0 &&
            html`<div class="label">Actions</div>
                ${actions.map(
                    (action) => html`<${Action}
                        key=${action.name}
                        knot=${knot}
                        action=${action}
                        through=${through}
                        onDone=${() => reload(turn + 1)}
                    />`,
                )}`
        }
    </section>`;
}
