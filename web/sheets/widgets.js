import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { actions } from "../actions.js";
import { insertIntoComposer } from "../composer-state.js";
import { api, canSteer, closeSheet, navigate, openSheet, store } from "../store.js";
import { featureOn } from "../features.js";
import { formatBytes, html, Icon, Loader, Sheet } from "../ui.js";
import {
    forgetWidget,
    isFavorite,
    loadWidgets,
    openThisWidget,
    toggleFavorite,
    widgetList,
} from "../widget-open.js";
import { WidgetThumb } from "../widget-preview.js";
import { Short } from "../widget-said.js";
import { closeWidget } from "../widget-target.js";
import { WidgetShare } from "./widget-share.js";

const example = `<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root { color-scheme: light dark; background: Canvas; color: CanvasText; font: 1rem system-ui; }
  body { display: grid; place-content: center; min-height: 90vh; text-align: center; }
  output { font-size: 4rem; }
  button { padding: 1rem; font: inherit; }
</style>
<h1>Shared counter</h1>
<output aria-live="polite">…</output>
<button>Add one</button>
<p role="status"></p>
<script>
  const add = document.querySelector('button');
  pi.state.watch(({ count = 0 }, { pending }) => {
    document.querySelector('output').textContent = count;
    add.disabled = pending > 0;
  });
  add.onclick = async () => {
    const status = document.querySelector('p');
    status.textContent = '';
    try {
      await pi.state.change(draft => { draft.count = (draft.count ?? 0) + 1; });
    } catch (error) {
      status.textContent = error.message;
    }
  };
</script>`;

/** Widgets are off: what they are, what the saved ones still do, and the owner's button to turn them on. */
function WidgetsOff({ saved }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const owner = store.state.me?.role === "owner";

    // The server's next `hello` says that they are on, and the library takes this one's place.
    const turnOn = async () => {
        setBusy(true);
        setError("");

        try {
            const { modules } = await api("extensions/things.ts", { enabled: true });
            const failed = modules.find((module) => module.file === "things.ts")?.error;

            if (failed) {
                setError(failed);
            }
        } catch (reason) {
            setError(reason.message);
        } finally {
            setBusy(false);
        }
    };

    return html`<div class="widgets-off">
        <${Icon} name="widget" size=${22} />
        <p>
            Widgets are small tools, such as a checklist or a counter, that Pi makes and you open again from any session.
            ${
                saved
                    ? " They are off: saved widgets still open and work, but Pi cannot make or change widgets."
                    : " They are off."
            }
            ${!owner && " The owner can turn them on."}
        </p>
        ${error && html`<p class="warn" role="alert">Could not turn on widgets: ${error}</p>`}
        ${
            owner &&
            html`<button class="button primary" disabled=${busy} onClick=${turnOn}>
                ${busy ? "Turning on…" : "Turn on widgets"}
            </button>`
        }
    </div>`;
}

/** Put words in a message box for Pi, in this session or a new one: the person reads them and sends them. */
async function askPi(words) {
    if (store.state.conversationId === null) {
        const created = await actions.createSession(store.state.server?.defaultCwd);

        navigate(created.id);
    }

    insertIntoComposer(words);
}

/** What a tile's ⋯ does: the things that are not "open". Share and Delete take the sheets that do them. */
function TileMenu({ item, onClose }) {
    const menu = useRef(null);
    const starred = isFavorite(item.id);
    const admin = item.effectiveRole === "admin";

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
        <button role="menuitem" onClick=${choose(() => toggleFavorite(item))}>
            ${starred ? "Remove favorite" : "Favorite"}
        </button>
        <button
            role="menuitem"
            onClick=${choose(() =>
                openSheet({
                    type: "widget-share",
                    thing: item,
                    version: item.newestVersion,
                    admin,
                    pinned: false,
                }),
            )}
        >
            Share…
        </button>
        ${
            admin &&
            html`<button
                role="menuitem"
                class="warn"
                onClick=${choose(() => openSheet({ type: "widget-delete", thing: item, admin }))}
            >
                Delete…
            </button>`
        }
    </div>`;
}

function Tile({ item }) {
    const [menu, setMenu] = useState(false);
    const more = useRef(null);
    const starred = isFavorite(item.id);

    const close = (refocus) => {
        setMenu(false);

        if (refocus) {
            more.current.focus({ preventScroll: true });
        }
    };

    return html`<li class="widget-tile">
        <button
            class="widget-open-tile"
            onClick=${() => openThisWidget(item.id)}
            onContextMenu=${(event) => {
                event.preventDefault();
                setMenu(true);
            }}
        >
            <${WidgetThumb} id=${item.id} version=${item.newestVersion} name=${item.name} />
            <span class="widget-tile-line">
                <span class="widget-name" title=${item.description || item.name}>
                    ${starred && html`<span class="widget-starred" aria-label="Favorite">★ </span>`}${item.name}
                </span>
                <${Short} id=${item.id} />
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
            ><${Icon} name="more" size=${16} /></button>
            ${menu && html`<${TileMenu} item=${item} onClose=${close} />`}
        </span>
    </li>`;
}

function Library() {
    const [query, setQuery] = useState("");
    const [error, setError] = useState("");
    const online = store.state.connection === "open";
    const on = featureOn("things");
    const all = widgetList();
    const needle = query.trim().toLowerCase();
    const found = all?.filter((item) =>
        `${item.name} ${item.description ?? ""}`.toLowerCase().includes(needle),
    );
    const saved = all?.length > 0;
    // Off, with nothing saved, there is nothing to search.
    const search = on || saved || query !== "";

    useEffect(() => {
        setError("");

        if (online) {
            loadWidgets({ fresh: true })?.catch((reason) => setError(reason.message));
        }
    }, [online]);

    const create =
        on &&
        canSteer() &&
        html`<button class="button" onClick=${() => openSheet({ type: "widget-edit" })}>
            New widget
        </button>`;

    const onKey = (event) => {
        if (event.key === "Enter" && !event.isComposing && found?.[0]) {
            openThisWidget(found[0].id);
        }
    };

    return html`<${Sheet} title="Widgets" onClose=${closeSheet} size="wide" className="widget-library" actions=${create}>
        ${!on && html`<${WidgetsOff} saved=${saved} />`}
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
                    onInput=${(e) => setQuery(e.currentTarget.value)}
                />
            </div>`
        }
        <div role="status">
            ${
                error
                    ? html`<p class="warn">${error}</p>`
                    : !all
                      ? online
                          ? html`<${Loader} label="Loading widgets" />`
                          : html`<p>Offline. Reconnecting to your library…</p>`
                      : found.length === 0 &&
                        search &&
                        html`<div class="widgets-none">
                            <p class="muted">
                                ${needle ? "No matching widgets." : "No widgets yet. Ask Pi for one."}
                            </p>
                            ${
                                on &&
                                canSteer() &&
                                html`<button
                                    class="button"
                                    onClick=${() => askPi(`Make a widget: ${query.trim()}`)}
                                >
                                    ${needle ? `Ask Pi to make “${query.trim()}”` : "Ask Pi"}
                                </button>`
                            }
                        </div>`
            }
        </div>
        ${
            found?.length > 0 &&
            html`<ul class="widget-list">
                ${found.map((item) => html`<${Tile} key=${item.id} item=${item} />`)}
            </ul>`
        }
    <//>`;
}

function Editor({ sheet, perform, pending, problem }) {
    const { thing, version, write = true } = sheet;
    const [name, setName] = useState("");
    const [description, setDescription] = useState("");
    const [source, setSource] = useState(thing ? null : "");
    const [error, setError] = useState("");
    const [retry, setRetry] = useState(0);
    const online = store.state.connection === "open";
    const bytes = useMemo(() => new TextEncoder().encode(source ?? "").length, [source]);
    const large = bytes > 2097152;

    useEffect(() => {
        if (!thing || !online || source !== null) {
            return;
        }

        const request = new AbortController();
        const { signal } = request;

        setError("");
        api(`things/${thing.id}/versions/${version}`, undefined, { signal }).then(
            (data) => !signal.aborted && setSource(data.html),
            (reason) => !signal.aborted && setError(reason.message),
        );

        return () => request.abort();
    }, [thing, version, retry, online, source === null]);

    const startExample = () => {
        setName(name || "Shared counter");
        setSource(example);
    };

    const save = () =>
        perform(async () => {
            if (thing) {
                await api(`things/${thing.id}/versions`, {
                    html: source,
                    expectedVersion: thing.newestVersion,
                });

                return () => openThisWidget(thing.id);
            }

            const result = await api("things", {
                name: name.trim(),
                description: description.trim(),
                html: source,
            });

            return () => openThisWidget(result.thing.id);
        });
    const title = !thing ? "New widget" : `${write ? "Edit" : "Source"} · v${version}`;

    return html`<${Sheet} title=${title} onClose=${closeSheet} size="wide" className="widget-editor">
        <div class="widget-form">
            ${
                thing
                    ? html`<strong>${thing.name}</strong>`
                    : html`
                <label>Name<input
                    autofocus
                    required
                    maxlength="80"
                    value=${name}
                    onInput=${(e) => setName(e.currentTarget.value)}
                /></label>
                <label>Description (optional)<input
                    maxlength="500"
                    value=${description}
                    onInput=${(e) => setDescription(e.currentTarget.value)}
                /></label>`
            }
            ${
                source !== null
                    ? html`
                <div class="widget-row">
                    <label class="grow" for="widget-source">HTML · ${formatBytes(bytes)} / 2 MB</label>
                    ${
                        !thing &&
                        !source &&
                        html`<button class="button" onClick=${startExample}>
                        Try a counter
                    </button>`
                    }
                </div>
                <textarea
                    id="widget-source"
                    class="mono"
                    spellcheck=${false}
                    autocapitalize="off"
                    autocomplete="off"
                    readonly=${!write || pending}
                    placeholder="Paste a complete HTML document"
                    value=${source}
                    onInput=${(e) => setSource(e.currentTarget.value)}
                ></textarea>`
                    : error
                      ? html`<p class="warn">${error}
                    <button class="button" onClick=${() => setRetry(retry + 1)}>Retry</button>
                </p>`
                      : online && html`<${Loader} label="Loading source" />`
            }
            ${
                write &&
                html`<div class="muted small">
                ${
                    thing
                        ? `Saves a new version after v${thing.newestVersion}. Shared data stays live across all versions.`
                        : "Private until you share it. The server owner also has access."
                }
                Scripts can reach HTTPS sites. Keep secrets out of HTML and shared data.
            </div>`
            }
            ${!online && html`<div role="status">Offline. Reconnecting…</div>`}
            ${large && html`<div role="alert">HTML must be 2 MB or less.</div>`}
            ${problem}
            ${
                write &&
                html`<button
                class="button primary"
                disabled=${pending || !online || (!thing && !name.trim()) || !source?.trim() || large}
                onClick=${save}
            >${pending ? "Saving…" : thing ? "Save new version" : "Create widget"}</button>`
            }
        </div>
    <//>`;
}

function Remove({ sheet, perform, pending, problem }) {
    const { thing } = sheet;
    const remove = () =>
        perform(async () => {
            await api(`things/${thing.id}`, undefined, { method: "DELETE" });
            forgetWidget(thing.id);

            return () => {
                closeWidget(thing.id);
                closeSheet();
                openSheet({ type: "widgets" });
            };
        });

    return html`<${Sheet} title="Delete widget?" onClose=${closeSheet} size="small">
        <p>Delete <strong>${thing.name}</strong>, every version, all shared data and public links for everyone? This cannot be undone. Sent messages stay in chat.</p>
        ${problem}
        <div class="widget-row">
            <button class="button grow" onClick=${closeSheet}>Cancel</button>
            <button class="button danger" onClick=${remove} disabled=${pending}>Delete widget</button>
        </div>
    <//>`;
}

export function WidgetSheet({ sheet }) {
    const [pending, setPending] = useState(false);
    const [error, setError] = useState("");
    const busy = useRef(false);

    const perform = async (operation) => {
        if (busy.current || store.state.sheet !== sheet) {
            return;
        }

        busy.current = true;
        setPending(true);
        setError("");

        try {
            const after = await operation();

            if (store.state.sheet === sheet) {
                after?.();
            }
        } catch (reason) {
            setError(reason.message);
        } finally {
            busy.current = false;
            setPending(false);
        }
    };

    const problem = error && html`<div role="alert" class="warn">${error}</div>`;
    const Body = {
        widgets: Library,
        "widget-delete": Remove,
        "widget-edit": Editor,
        "widget-share": WidgetShare,
    }[sheet.type];

    return html`<${Body} sheet=${sheet} perform=${perform} pending=${pending} problem=${problem} />`;
}
