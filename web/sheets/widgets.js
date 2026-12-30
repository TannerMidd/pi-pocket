import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { actions } from "../actions.js";
import { insertIntoComposer } from "../composer-state.js";
import { api, canSteer, closeSheet, navigate, openSheet, store } from "../store.js";
import { featureOn } from "../store-state.js";
import { canAskForWidget } from "../media.js";
import { sectionsBody, useOpenSheet } from "../screen-view.js";
import { renderView, viewData } from "../views.js";
import { formatBytes, html, Loader, Sheet } from "../ui.js";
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

/** The switch stays in core. No module gets an action that can turn another module on. */
function EnableWidgets() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    // The server's next `hello` says that they are on, and the library takes this one's place.
    const turnOn = async () => {
        if (store.state.me?.role !== "owner" || featureOn("things")) {
            return;
        }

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

    return html`${error && html`<p class="warn" role="alert">Could not turn on widgets: ${error}</p>`}
        <button class="button primary" disabled=${busy} onClick=${turnOn}>
            ${busy ? "Turning on…" : "Turn on widgets"}
        </button>`;
}

/** Put words in a message box for Pi, in this session or a new one: the person reads them and sends them. */
async function askPi(words) {
    if (store.state.conversationId === null) {
        const created = await actions.createSession(store.state.server?.defaultCwd);

        navigate(created.id);
    }

    insertIntoComposer(words);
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
    const { me, conversationId, sheet } = store.state;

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

    const current = () =>
        me &&
        me.id === store.state.me?.id &&
        me.role === store.state.me.role &&
        conversationId === store.state.conversationId &&
        sheet === store.state.sheet;

    const apply = (run) => (id) => {
        if (!current() || !found?.some((item) => item.id === id)) {
            return;
        }

        const item = widgetList()?.find((each) => each.id === id);

        if (item) {
            run(item);
        }
    };

    const ask = () => {
        if (current() && canAskForWidget()) {
            askPi(`Make a widget: ${query.trim()}`);
        }
    };

    const actions = {
        open: apply(({ id }) => openThisWidget(id)),
        favorite: apply(toggleFavorite),
        share: apply((item) =>
            openSheet({
                type: "widget-share",
                thing: item,
                version: item.newestVersion,
                admin: item.effectiveRole === "admin",
                pinned: false,
            }),
        ),
        remove: apply((item) => {
            if (item.effectiveRole === "admin") {
                openSheet({ type: "widget-delete", thing: item, admin: true });
            }
        }),
        search: (text) => current() && typeof text === "string" && setQuery(text.slice(0, 200)),
    };
    const parts = {};
    // A view with `data: { toolbar: true }` places the header's button itself. When it goes, the header has it again.
    const placed = viewData("core:widgets")?.toolbar === true;

    if (create && placed) {
        parts.New = () => create;
    }

    // A draft started at home may also create a session. Only a tap on this control may do it.
    if (found?.length === 0 && canAskForWidget()) {
        parts.Ask = () => html`<button class="button" onClick=${ask}>
            ${needle ? `Ask Pi to make “${query.trim()}”` : "Ask Pi"}
        </button>`;
    }

    if (error) {
        parts.Error = () => html`<p class="warn">${error}</p>`;
    }

    if (!on && me?.role === "owner") {
        parts.Enable = () => html`<${EnableWidgets} />`;
    }

    const describe = () => {
        const items = (found ?? []).map(
            ({ id, name, description, newestVersion, effectiveRole }) => {
                parts[`preview:${id}`] = () =>
                    html`<${WidgetThumb} id=${id} version=${newestVersion} name=${name} />`;
                parts[`short:${id}`] = () => html`<${Short} id=${id} />`;

                return Object.freeze({
                    id,
                    name,
                    description,
                    version: newestVersion,
                    favorite: isFavorite(id),
                    removable: effectiveRole === "admin",
                });
            },
        );

        return {
            model: {
                available: on,
                conversationId,
                loading: !all,
                online,
                query,
                saved,
                items: Object.freeze(items),
            },
            actions,
            parts,
            required: parts.Enable ? ["Enable"] : [],
        };
    };

    const plain = () => html`
        ${parts.Enable?.()}
        ${parts.New?.()}
        ${parts.Error?.()}
        ${!all && !error && html`<${Loader} label="Loading widgets" />`}
        ${all && html`<input type="search" aria-label="Search widgets" value=${query} onInput=${(e) => actions.search(e.currentTarget.value)} />`}
        ${found?.map(
            (item) => html`<button class="dialog-row" onClick=${() => actions.open(item.id)}>
            ${item.name}
        </button>`,
        )}
    `;

    return html`<${Sheet} title="Widgets" onClose=${closeSheet} size="wide" className="widget-library" actions=${!placed && create}>
        ${renderView("core:widgets", plain, describe)}
    <//>`;
}

function Editor({ sheet, perform, pending, problem }) {
    const open = useOpenSheet("widget-edit");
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

    const details = thing
        ? html`<strong>${thing.name}</strong>`
        : html`<label>Name<input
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
            /></label>`;
    const code =
        source !== null
            ? html`<div class="widget-row">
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
              ? html`<p class="warn">
                    ${error}
                    <button class="button" onClick=${() => setRetry(retry + 1)}>Retry</button>
                </p>`
              : online && html`<${Loader} label="Loading source" />`;
    const note =
        write &&
        html`<div class="muted small">
            ${
                thing
                    ? `Saves a new version after v${thing.newestVersion}. Shared data stays live across all versions.`
                    : "Private until you share it. The server owner also has access."
            }
            Scripts can reach HTTPS sites. Keep secrets out of HTML and shared data.
        </div>`;
    const status =
        (!online || large || problem) &&
        html`${!online && html`<div role="status">Offline. Reconnecting…</div>`}
            ${large && html`<div role="alert">HTML must be 2 MB or less.</div>`}
            ${problem}`;
    const submit =
        write &&
        html`<button
            class="button primary"
            disabled=${pending || !online || (!thing && !name.trim()) || !source?.trim() || large}
            onClick=${save}
        >${pending ? "Saving…" : thing ? "Save new version" : "Create widget"}</button>`;

    return html`<${Sheet} title=${title} onClose=${closeSheet} size="wide" className="widget-editor">
        <div class="widget-form">
            ${sectionsBody(open, title, closeSheet, [
                ["Details", details],
                ["Source", code],
                ["Note", note],
                ["Status", status],
                ["Save", submit],
            ])}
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
