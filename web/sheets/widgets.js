import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, canSteer, closeSheet, openSheet, store } from "../store.js";
import { featureOn } from "../features.js";
import { formatBytes, html, Icon, Loader, Sheet, timeAgo } from "../ui.js";
import { closeWidget, openWidget } from "../widget-target.js";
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

function Library() {
    const [query, setQuery] = useState("");
    const [mine, setMine] = useState(false);
    const [result, setResult] = useState(null);
    const [error, setError] = useState("");
    const [refresh, setRefresh] = useState(0);
    const owner = mine ? store.state.me.id : "";
    const online = store.state.connection === "open";
    const on = featureOn("things");
    const saved = result?.length > 0;
    // Off, with nothing saved, there is nothing to search.
    const search = on || saved || query !== "" || mine;

    useEffect(() => {
        setResult(null);
        setError("");

        if (!online) {
            return;
        }

        const request = new AbortController();

        const load = async () => {
            const params = new URLSearchParams({ kind: "html-widget", limit: 100 });
            const items = new Map();

            if (query.trim()) {
                params.set("q", query.trim());
            }

            if (owner) {
                params.set("owner", owner);
            }

            for (let i = 0; i < 5; i++) {
                const page = await api(`things?${params}`, undefined, { signal: request.signal });

                for (const item of page.items) {
                    items.set(item.id, item);
                }

                if (!page.nextCursor) {
                    break;
                }

                params.set("cursor", page.nextCursor);
            }

            if (!request.signal.aborted) {
                setResult([...items.values()]);
            }
        };

        const timer = setTimeout(
            () => {
                load().catch((reason) => !request.signal.aborted && setError(reason.message));
            },
            query ? 180 : 0,
        );

        return () => {
            clearTimeout(timer);
            request.abort();
        };
    }, [online, owner, query, refresh]);

    const create =
        on &&
        canSteer() &&
        html`<button
        class="button primary"
        onClick=${() => openSheet({ type: "widget-edit" })}
    >New widget</button>`;

    return html`<${Sheet} title="Widgets" onClose=${closeSheet} size="list" actions=${create}>
        ${!on && html`<${WidgetsOff} saved=${saved} />`}
        ${
            search &&
            html`<div class="widget-row">
            <input
                class="grow"
                type="search"
                value=${query}
                autofocus
                placeholder="Search all widgets"
                aria-label="Search widgets"
                maxlength="200"
                onInput=${(e) => setQuery(e.currentTarget.value)}
            />
            <button
                class="button"
                aria-pressed=${mine}
                onClick=${() => setMine(!mine)}
            >Mine</button>
            <button
                class="icon-button"
                aria-label="Refresh widgets"
                onClick=${() => setRefresh(refresh + 1)}
            ><${Icon} name="reload" /></button>
        </div>`
        }
        <div role="status">
            ${
                !online
                    ? html`<p>Offline. Reconnecting to your library…</p>`
                    : error
                      ? html`<p class="warn">${error}</p>`
                      : !result
                        ? html`<${Loader} label="Loading widgets" />`
                        : result.length === 0 &&
                          search &&
                          html`<p class="muted">${
                              query || mine
                                  ? "No matching widgets. Try another search or turn off Mine."
                                  : canSteer()
                                    ? "No widgets yet. Paste HTML in New widget, try the shared counter, or ask Pi to make a widget."
                                    : "No one has shared a widget with you yet."
                          }</p>`
            }
        </div>
        ${
            result?.length > 0 &&
            html`<div class="overview-group widget-list">
            ${result.map(
                (item) => html`<button
                key=${item.id}
                class="overview-row dialog-row"
                onClick=${() => openWidget(item.id)}
            >
                <${Icon} name="widget" size=${16} />
                <span class="overview-main">
                    <span class="overview-title">${item.name}</span>
                    ${item.description && html`<span class="widget-description">${item.description}</span>`}
                    <span class="muted small">
                        ${item.ownerName} · ${item.scope} · ${item.effectiveRole} · ${timeAgo(item.updatedAt)}
                    </span>
                </span>
                <span class="overview-version">v${item.newestVersion}</span>
            </button>`,
            )}
        </div>`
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

                return () => openWidget(thing.id);
            }

            const result = await api("things", {
                name: name.trim(),
                description: description.trim(),
                html: source,
            });

            return () => openWidget(result.thing.id);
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

            return () => {
                closeWidget(sheet.thing.id);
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
