// Appearance → Layout. Private profiles and opt-in, data-only proposals share one review and save path.
import { useState } from "preact/hooks";
import { layoutPresets } from "../extension-ui.js";
import { layoutFields, portableView, validLayout } from "../layout-format.js";
import {
    chooseLayout,
    layoutStatus,
    previewLayout,
    refreshLayouts,
    saveLayout,
} from "../layout-profiles.js";
import { prefs } from "../theme.js";
import { html, Icon } from "../ui.js";
import { viewChoices } from "../view-choices.js";
import { viewOptions } from "../views.js";

function snapshot() {
    const p = prefs();
    const values = Object.fromEntries(layoutFields.map((key) => [key, p[key]]));

    values.views = Object.fromEntries(
        Object.entries(viewChoices()).filter(([slot]) => portableView(slot)),
    );

    return values;
}

/** Fill the places the proposal does not name from the current layout. Personal item switches and
 * order beat a preset, as they beat pocket.arrange. The underlying browser choices never change. */
function proposed(rules) {
    const now = snapshot();
    const layout = { ...now.layout };

    for (const [slot, row] of Object.entries(rules.layout ?? {})) {
        const mine = layout[slot];

        layout[slot] = { ...row, ...mine, hidden: { ...row.hidden, ...mine?.hidden } };
    }

    const views = { ...now.views };

    for (const [slot, id] of Object.entries(rules.views ?? {})) {
        if (id === null) {
            delete views[slot];
        } else {
            views[slot] = id;
        }
    }

    return { ...now, ...rules, layout, views };
}

function describe(values) {
    const panes = (node) =>
        !node
            ? "single"
            : (node.mode ??
              `${node.axis} ${Math.round(node.ratio * 100)}% (${panes(node.first)}, ${panes(node.second)})`);
    const entries = (map) =>
        Object.entries(map)
            .map(([key, value]) => `${key}: ${value ?? "Built-in"}`)
            .join(", ");

    return Object.entries(values)
        .map(([field, value]) => {
            if (field === "layout") {
                return Object.entries(value)
                    .map(([slot, row]) =>
                        [
                            row.order && `${slot} order: ${row.order.join(", ")}`,
                            row.hidden && `${slot} hidden: ${entries(row.hidden)}`,
                        ]
                            .filter(Boolean)
                            .join(" · "),
                    )
                    .join(" · ");
            }

            if (field === "views") {
                return entries(value);
            }

            if (field === "split") {
                return `Panes: ${panes(value)}`;
            }

            return `${field}: ${Array.isArray(value) ? value.join(", ") || "none" : value}`;
        })
        .join(" · ");
}

function Presets({ size, busy }) {
    const [pick, setPick] = useState("");
    const options = layoutPresets(size);
    const choice = options.find(({ key }) => String(key) === pick);

    if (!options.length) {
        return null;
    }

    const ready = () => layoutPresets(size).some(({ key }) => String(key) === pick);
    const usable = () =>
        Object.entries(choice.values.views ?? {}).every(([slot, id]) =>
            id === null || viewOptions(slot).some((each) => each.id === id && !each.failed),
        );

    const start = () => {
        if (ready() && usable()) {
            const values = proposed(choice.values);

            if (validLayout(values)) {
                previewLayout({ title: choice.title, values, ready });
            }
        }
    };

    const offer = choice && usable() && validLayout(proposed(choice.values));

    return html`
        <label class="font-menu" style="width:100%">
            Extension presets
            <select
                aria-label="Extension presets"
                value=${choice ? pick : ""}
                disabled=${busy}
                onChange=${(event) => setPick(event.currentTarget.value)}
            >
                <option value="">Review a preset…</option>
                ${options.map(({ key, title, module }) => html`
                    <option value=${key}>${title} · ${module}</option>
                `)}
            </select>
        </label>
        ${choice && html`<div class="muted small">${describe(choice.values)}</div>`}
        ${choice && !offer && html`<span class="muted small">Not available here.</span>`}
        ${offer && html`<button class="button" onClick=${start} disabled=${busy}>Try preset</button>`}
    `;
}

function ProfileBody({ status }) {
    const { base, preview, dirty, stale, canUndo, size, busy, items, available, error } = status;
    const [naming, setNaming] = useState(false);
    const [name, setName] = useState("");
    const current = items.find((item) => item.id === base?.id);

    const choose = (id) => {
        if ((!dirty && !preview) || confirm("Discard this tab’s layout changes?")) {
            chooseLayout(id);
            setNaming(false);
        }
    };

    const remove = () =>
        confirm(`Remove “${base.name}” from all your devices? This cannot be undone.`) &&
        saveLayout("remove");

    const create = async (event) => {
        event.preventDefault();

        if (await saveLayout("create", name.trim(), snapshot())) {
            setNaming(false);
        }
    };

    const picker = html`
        <label class="font-menu" style="width:100%">
            Use in ${size === "phone" ? "phone" : "wide"} windows
            <select
                aria-label="Saved layout"
                disabled=${busy}
                value=${base?.id ?? ""}
                onChange=${(event) => {
                    const id = event.currentTarget.value;

                    event.currentTarget.value = base?.id ?? "";
                    choose(id);
                }}
            >
                <option value="">This browser only</option>
                ${base && !current && html`<option value=${base.id}>${base.name}</option>`}
                ${items.map(({ id, name }) => html`<option value=${id}>${name}</option>`)}
            </select>
        </label>
    `;
    const copy = html`
        <form class="look-duplicate" onSubmit=${create}>
            <input
                aria-label="New layout name"
                placeholder="Layout name"
                maxlength="32"
                value=${name}
                onInput=${(event) => setName(event.currentTarget.value)}
            />
            <button class="button primary" disabled=${busy || !name.trim()}>Save layout</button>
            <button class="button ghost" type="button" onClick=${() => setNaming(false)}>
                Cancel
            </button>
        </form>
    `;
    const begin = () => {
        setName(preview?.title ?? "");
        setNaming(true);
    };
    const conflict = current
        ? "Changed elsewhere. Use the latest or save your changes as a copy."
        : "Removed elsewhere. Save a copy to keep your changes.";
    const update = () => saveLayout("update", base.name, snapshot());

    return html`
        <div class="layout-area-body">
            <div class="layout-actions">
                ${!preview && picker}
                ${stale && html`<span role="alert" class="small">${conflict}</span>`}
                ${error && html`
                    <span role="alert" class="small">${error}</span>
                    <button class="button ghost" disabled=${busy} onClick=${refreshLayouts}>
                        Retry
                    </button>
                `}
                ${preview && html`
                    <button class="button" disabled=${busy} onClick=${() => previewLayout(undefined)}>
                        End preview
                    </button>
                `}
                ${dirty && !stale && !naming && html`
                    <button class="button primary" disabled=${busy || !available} onClick=${update}>
                        Save
                    </button>
                `}
                ${dirty && !naming && html`
                    <button
                        class="button"
                        disabled=${busy || !available}
                        onClick=${() => choose(base.id)}
                    >
                        ${stale && current ? "Use latest" : "Discard changes"}
                    </button>
                `}
                ${canUndo && !naming && html`
                    <button class="button" disabled=${busy} onClick=${() => saveLayout("undo")}>
                        Undo save
                    </button>
                `}
                ${naming ? copy : html`
                    <button class="button" disabled=${busy} onClick=${begin}>Save as…</button>
                `}
                ${current && !dirty && !preview && !naming && html`
                    <button class="button ghost" disabled=${busy} onClick=${remove}>Remove</button>
                `}
                <span class="small muted">
                    ${base && !preview
                        ? "Save updates all your devices using this layout. Changes stay in this tab until you save."
                        : "Save the look, views, panes and rail pins for your other devices. Sessions, access grants and motion stay here."}
                </span>
                ${!preview && !naming && !dirty && html`<${Presets} size=${size} busy=${busy} />`}
            </div>
        </div>
    `;
}

export function SavedLayouts() {
    const [open, setOpen] = useState(false);
    const status = layoutStatus();
    const { base, dirty, preview, stale, error } = status;
    const title = preview ? `Preview: ${preview.title}` : (base?.name ?? "This browser only");
    const note = stale ? " · Conflict" : dirty ? " · Unsaved" : error ? " · Check" : "";

    return html`<div
        class=${`sheet-list layout-area saved-layouts ${open ? "open" : ""}`}
        style="overflow-wrap:anywhere"
    >
        <button
            class="layout-area-head"
            aria-expanded=${open ? "true" : "false"}
            onClick=${() => setOpen(!open)}
        >
            <span>Saved layouts</span>
            <span class="layout-state">${title}${note}</span>
            <${Icon} name="chevron" size=${14} />
        </button>
        ${open && html`<${ProfileBody} status=${status} key=${status.size} />`}
    </div>`;
}
