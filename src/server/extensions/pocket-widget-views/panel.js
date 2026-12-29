// The panel controls live above, never around, the running widget.
const places = {
    left: ["Left", "M4 5h16v14H4z", "M4 5h5v14H4z"],
    right: ["Right", "M4 5h16v14H4z", "M15 5h5v14h-5z"],
    bottom: ["Bottom", "M4 5h16v14H4z", "M4 14h16v5H4z"],
    sidebar: ["Sidebar", "M4 5h16v14H4zM9 5v14", "M4 13h5v6H4z"],
    float: ["Float", "M4 5h16v14H4z", "M11 10h6v6h-6z"],
};

export function createPanel({ html, Icon }) {
    function Menu({ model, actions, parts }) {
        const item = (label, action) =>
            action && html`<button role="menuitem" onClick=${action}>${label}</button>`;

        return html`
            ${
                model.places.length > 0 &&
                html`<div class="widget-where">
                    ${model.places.map((place) => {
                        const [name, frame, fill] = places[place];

                        return html`<button
                            key=${place}
                            role="menuitemradio"
                            aria-checked=${model.place === place}
                            aria-label=${name}
                            title=${name}
                            onClick=${() => actions.move(place)}
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
                                <path
                                    d=${frame}
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="1.5"
                                    stroke-linejoin="round"
                                />
                                <path d=${fill} fill="currentColor" />
                            </svg>
                        </button>`;
                    })}
                    ${parts.Window && html`<${parts.Window} />`}
                </div>`
            }
            ${
                model.versions.length > 1 &&
                html`<select
                    aria-label="Version"
                    value=${model.pinned ?? ""}
                    onChange=${(event) => actions.pin(Number(event.target.value) || null)}
                >
                    <option value="">Latest version</option>
                    ${[...model.versions]
                        .reverse()
                        .map(
                            (each) =>
                                html`<option key=${each.version} value=${each.version}>
                                    Version ${each.version},
                                    ${new Date(each.createdAt).toLocaleDateString()}
                                </option>`,
                        )}
                </select>`
            }
            ${item("Change…", actions.change)}
            ${item(model.favorite ? "Remove favorite" : "Favorite", actions.favorite)}
            ${item("Share…", actions.share)} ${item(model.write ? "Edit" : "Source", actions.edit)}
            ${parts.Alerts && html`<${parts.Alerts} />`} ${parts.Live && html`<${parts.Live} />`}
            ${item("Reload", actions.reload)}
            <${parts.Close} />
        `;
    }

    return function Panel({ model, actions, parts }) {
        if (model.part === "menu") {
            return html`<${Menu} model=${model} actions=${actions} parts=${parts} />`;
        }

        if (model.part === "pill") {
            return html`<i></i><span><${parts.Title} /></span><${parts.Short} />`;
        }

        const many = model.tabs.length > 1;

        return html`<div class="widget-names" role=${many ? "tablist" : undefined}>
                ${model.tabs.map(
                    (tab) =>
                        html`<button
                            key=${tab.id}
                            class="widget-tab"
                            data-tab=${tab.id}
                            role=${many ? "tab" : undefined}
                            aria-selected=${many ? tab.current : undefined}
                            aria-current=${tab.current ? "true" : undefined}
                            aria-haspopup="menu"
                            onKeyDown=${actions.key}
                            onClick=${() => actions.tab(tab.id)}
                        >
                            ${tab.wants && html`<span class="widget-wants" title="Needs you"></span>`}
                            ${tab.offline && html`<span class="widget-off" title="Not connected"></span>`}
                            <span><${parts[`title:${tab.id}`]} /></span>
                            ${!tab.current && html`<${parts[`short:${tab.id}`]} />`}
                        </button>`,
                )}
            </div>
            ${model.changing && html`<span class="widget-busy" role="status">Changing…</span>`}
            <div class="widget-do">
                <button aria-label="Fold" title="Fold (F)" onClick=${actions.fold}>
                    <${Icon} path="M6 12h12" size=${15} />
                </button>
                ${parts.Window && html`<${parts.Window} />`}
                <${parts.More} />
            </div>`;
    };
}
