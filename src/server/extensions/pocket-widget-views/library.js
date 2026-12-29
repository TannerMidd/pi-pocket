// The library, including the tile menu. The previews are inert, scoped mounts, not HTML.
export function createLibrary(pocket) {
    const { html, Icon, Loader, useState, useRef, useEffect } = pocket;

    function WidgetsOff({ saved, parts }) {
        const owner = !!parts.Enable;

        return html`<div class="widgets-off">
            <${Icon} name="widget" size=${22} />
            <p>
                Widgets are small tools, such as a checklist or a counter, that Pi makes and you
                open again from any session.
                ${
                    saved
                        ? " They are off: saved widgets still open and work, but Pi cannot make or change widgets."
                        : " They are off."
                }
                ${!owner && " The owner can turn them on."}
            </p>
            ${owner && html`<${parts.Enable} />`}
        </div>`;
    }

    /** What a tile's ⋯ does: the things that are not "open". Share and Delete take the sheets that do them. */
    function TileMenu({ item, onClose, actions }) {
        const menu = useRef(null);
        const starred = item.favorite;
        const admin = item.removable;

        useEffect(() => {
            menu.current.querySelector("button").focus({ preventScroll: true });

            const outside = (event) =>
                !menu.current?.parentElement.contains(event.target) && onClose(false);

            document.addEventListener("pointerdown", outside);

            return () => document.removeEventListener("pointerdown", outside);
        }, []);

        const choose = (act) => () => {
            onClose(false);
            act();
        };

        return html`<div
            class="widget-menu"
            role="menu"
            ref=${menu}
            onKeyDown=${(event) => {
                if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    onClose(true);
                }
            }}
        >
            <button role="menuitem" onClick=${choose(() => actions.favorite(item.id))}>
                ${starred ? "Remove favorite" : "Favorite"}
            </button>
            <button role="menuitem" onClick=${choose(() => actions.share(item.id))}>Share…</button>
            ${
                admin &&
                html`<button
                    role="menuitem"
                    class="warn"
                    onClick=${choose(() => actions.remove(item.id))}
                >
                    Delete…
                </button>`
            }
        </div>`;
    }

    function Tile({ item, actions, parts }) {
        const [menu, setMenu] = useState(false);
        const more = useRef(null);
        const starred = item.favorite;

        const close = (refocus) => {
            setMenu(false);

            if (refocus) {
                more.current.focus({ preventScroll: true });
            }
        };

        return html`<li class="widget-tile">
            <button
                class="widget-open-tile"
                onClick=${() => actions.open(item.id)}
                onContextMenu=${(event) => {
                    event.preventDefault();
                    setMenu(true);
                }}
            >
                <${parts[`preview:${item.id}`]} />
                <span class="widget-tile-line">
                    <span class="widget-name" title=${item.description || item.name}>
                        ${starred && html`<span class="widget-starred" aria-label="Favorite">★ </span>`}${item.name}
                    </span>
                    <${parts[`short:${item.id}`]} />
                </span>
            </button>
            <span class="widget-more">
                <button
                    ref=${more}
                    class="icon-button"
                    aria-label=${`More for ${item.name}`}
                    aria-haspopup="menu"
                    aria-expanded=${menu}
                    onClick=${() => setMenu(!menu)}
                >
                    <${Icon} name="more" size=${16} />
                </button>
                ${menu && html`<${TileMenu} item=${item} onClose=${close} actions=${actions} />`}
            </span>
        </li>`;
    }

    return function Library({ model, actions, parts }) {
        const { available: on, items: found, query } = model;
        const needle = query.trim();
        const search = on || model.saved || query !== "";

        const onKey = (event) => {
            if (event.key === "Enter" && !event.isComposing && found?.[0]) {
                actions.open(found[0].id);
            }
        };

        return html`
            ${!on && html`<${WidgetsOff} saved=${model.saved} parts=${parts} />`}
            ${
                search &&
                html`<div class="widget-row">
                    <input
                        class="grow"
                        type="search"
                        value=${query}
                        autofocus
                        placeholder="Search widgets"
                        aria-label="Search widgets"
                        maxlength="200"
                        onKeyDown=${onKey}
                        onInput=${(e) => actions.search(e.currentTarget.value)}
                    />
                </div>`
            }
            <div role="status">
                ${
                    parts.Error
                        ? html`<${parts.Error} />`
                        : model.loading
                          ? model.online
                              ? html`<${Loader} label="Loading widgets" />`
                              : html`<p>Offline. Reconnecting to your library…</p>`
                          : found.length === 0 &&
                            search &&
                            html`<div class="widgets-none">
                                <p class="muted">
                                    ${needle ? "No matching widgets." : "No widgets yet. Ask Pi for one."}
                                </p>
                                ${
                                    actions.ask &&
                                    html`<button class="button" onClick=${actions.ask}>
                                        ${needle ? `Ask Pi to make “${query.trim()}”` : "Ask Pi"}
                                    </button>`
                                }
                            </div>`
                }
            </div>
            ${
                found?.length > 0 &&
                html`<ul class="widget-list">
                    ${found.map((item) => html`<${Tile} key=${item.id} item=${item} actions=${actions} parts=${parts} />`)}
                </ul>`
            }
        `;
    };
}
