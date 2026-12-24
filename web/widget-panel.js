import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { api, navigate, openSheet, panelsBeside, store } from "./store.js";
import { html, Icon, Loader } from "./ui.js";
import { attachWidget } from "./widget-bridge.js";
import { watchWidget } from "./widget-live.js";
import { closeWidget, openWidget } from "./widget-target.js";
import { ChangeWidget, WidgetDraft } from "./widget-card.js";
import { isFavorite, toggleFavorite } from "./widget-open.js";
import { changing } from "./widget-work.js";

function ConfirmSend({ message, session, online }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const title = store.state.sessions.find((item) => item.id === session)?.title;
    const cancel = useRef(null);

    useLayoutEffect(() => {
        // A script cannot take focus from someone typing in the conversation.
        const previous = document.activeElement;

        if (!previous?.matches(".widget-frame")) {
            return;
        }

        cancel.current.focus();

        return () => {
            if (document.activeElement?.closest(".widget-review")) {
                previous.focus({ preventScroll: true });
            }
        };
    }, []);

    const confirm = async () => {
        setBusy(true);

        try {
            await message.confirm();
        } catch (reason) {
            setError(reason.message);
            setBusy(false);
        }
    };

    return html`<section class="widget-review" aria-label="Review widget message" aria-live="polite">
        <strong>Send to Pi in ${title || `session ${session}`}?</strong>
        <p class="muted small">Everyone in this session can see the message. Pi can act on it as you.</p>
        <pre dir="ltr" tabindex="0">${message.json}</pre>
        ${error && html`<p role="alert" class="warn">${error}</p>`}
        <div class="widget-row">
            <button ref=${cancel} class="button grow" disabled=${busy} onClick=${message.cancel}>Cancel</button>
            <button class="button primary" disabled=${busy || !online} onClick=${confirm}>
                ${busy ? "Sending…" : error ? "Retry send" : "Send to Pi"}
            </button>
        </div>
    </section>`;
}

function Frame({ live, version, session }) {
    const { id, name } = live.detail.thing;
    const [url, setUrl] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [message, setMessage] = useState(null);
    const frame = useRef(null);
    const bridge = useRef(null);

    useLayoutEffect(() => {
        const request = new AbortController();
        const { signal } = request;

        api(`things/${id}/frame`, { version }, { signal })
            .then((data) => {
                if (signal.aborted) {
                    return;
                }

                const signed = new URL(data.url, location.origin);

                if (
                    signed.origin !== location.origin ||
                    signed.pathname !== `/widget/frame/${id}/${version}` ||
                    !signed.searchParams.get("t")
                ) {
                    setError("Invalid widget frame address.");
                } else {
                    setUrl(signed.href);
                }
            })
            .catch((reason) => !signal.aborted && setError(reason.message));

        return () => request.abort();
    }, [id, version]);

    useLayoutEffect(() => {
        if (!url || error) {
            return;
        }

        bridge.current = attachWidget(frame.current, {
            id,
            version,
            session,
            url,
            current: () =>
                store.state.widgetPanel?.id === id && store.state.conversationId === session,
            report: setNotice,
            review: setMessage,
            loaded: () => setLoading(false),
            failed: setError,
        });

        return () => {
            bridge.current.dispose();
            bridge.current = null;
        };
    }, [url, error, id, version, session]);
    useLayoutEffect(() => bridge.current?.update(live), [live, url]);

    if (error) {
        return html`<p class="widget-status warn" role="alert">${error} Use Reload widget to try again.</p>`;
    }

    return html`
        ${
            notice &&
            html`<div class="widget-row widget-status" role="alert">
            <span class="grow">${notice}</span>
            <button class="icon-button" aria-label="Dismiss error" onClick=${() => setNotice("")}>
                <${Icon} name="close" />
            </button>
        </div>`
        }
        ${message && html`<${ConfirmSend} message=${message} session=${session} online=${live.online} />`}
        ${loading && html`<${Loader} label="Starting widget" />`}
        ${
            url &&
            html`<iframe
            ref=${frame}
            class="widget-frame"
            title=${`${name} · widget v${version}`}
            sandbox="allow-scripts allow-modals"
            referrerpolicy="no-referrer"
            src=${url}
        ></iframe>`
        }`;
}

function Status({ live, session, version }) {
    const { thing, access } = live.detail;
    const errors = thing.errors?.version === version ? thing.errors.items : [];
    const me = store.state.me.id;

    const choose = (event) => {
        const target = store.state.widgetPanel;

        navigate(Number(event.target.value));
        openWidget(target.id, target.version);
    };

    return html`<details class="widget-status">
        <summary>
            <span class="widget-dot" data-live=${String(live.online)}></span>
            ${live.online ? `${live.people.length} here` : "Offline"} · ${access.role} · ${thing.scope}
            ${errors.length > 0 && html`<span class="warn"> · Errors (${errors.length})</span>`}
        </summary>
        <div class="widget-form">
            ${thing.description && html`<div>${thing.description}</div>`}
            <div>By ${thing.ownerName} · Shared data r${live.snapshot?.revision ?? 0}. All versions use the same data. Scripts can reach HTTPS sites.</div>
            ${live.people.length > 0 && html`<div>Here now: ${live.people.map((p) => p.name + (p.personId === me ? " (you)" : "")).join(", ")}</div>`}
            ${
                session
                    ? html`<div>Messages require confirmation in ${store.state.view.conversation?.title || `session ${session}`}.</div>`
                    : html`<label>Open beside a session to send messages
                <select value="" onChange=${choose}>
                    <option value="" disabled>Choose a session…</option>
                    ${store.state.sessions.filter((s) => !s.archived && !s.parentId).map((s) => html`<option key=${s.id} value=${s.id}>${s.title || `Session ${s.id}`}</option>`)}
                </select>
            </label>`
            }
            ${errors.map((item) => html`<div class="warn">${item.name} · ${item.kind}: ${item.text}</div>`)}
            ${
                access.capabilities.admin &&
                html`<button
                class="button danger"
                onClick=${() => openSheet({ type: "widget-delete", thing, admin: true })}
            >Delete widget</button>`
            }
        </div>
    </details>`;
}

function Viewer({ target, leaving, beside }) {
    const { id } = target;
    const [live, setLive] = useState({ people: [], online: false });
    const [attempt, setAttempt] = useState(0);
    const detail = live.detail;
    const thing = detail?.thing;
    const version = target.version ?? thing?.newestVersion;
    const session = store.state.conversationId;
    const write = detail?.access.capabilities.write;
    const choose = (event) => openWidget(id, Number(event.target.value) || null);

    const [asking, setAsking] = useState(false);
    const starred = isFavorite(id);

    const reload = () => {
        setLive({ people: [], online: false });
        setAttempt((n) => n + 1);
    };

    useLayoutEffect(() => {
        if (!leaving) {
            return watchWidget(id, setLive);
        }
    }, [id, attempt, leaving]);

    return html`
        <header class="ext-panel-bar">
            ${
                !beside &&
                html`<button class="icon-button ext-panel-back" aria-label="Close widget" onClick=${closeWidget}>
                <${Icon} name="back" />
            </button>`
            }
            <button
                class="icon-button"
                aria-label="All widgets"
                title="All widgets"
                onClick=${() => openSheet({ type: "widgets" })}
            ><${Icon} name="widget" /></button>
            <div class="ext-panel-title"><h2 title=${thing?.name}>${thing?.name ?? "Widget"}</h2></div>
            ${changing(id) && html`<span class="muted small" role="status">Changing…</span>`}
            ${
                thing &&
                html`<button
                    class="icon-button widget-star-bar"
                    aria-pressed=${starred}
                    aria-label="Favorite"
                    title=${starred ? "Remove from favorites" : "Favorite"}
                    onClick=${() => toggleFavorite(thing)}
                ><${Icon} name="star" /></button>`
            }
            <button class="icon-button" title="Reload widget" aria-label="Reload widget" onClick=${reload}>
                <${Icon} name="reload" />
            </button>
            ${
                beside &&
                html`<button class="icon-button" title="Close widget" aria-label="Close widget" onClick=${closeWidget}>
                <${Icon} name="close" />
            </button>`
            }
        </header>
        ${live.error && html`<div class="widget-status" role="alert">${live.error}</div>`}
        ${!detail && !live.error && html`<${Loader} label="Opening widget" />`}
        ${
            detail &&
            html`
            <div class="widget-row widget-tools">
                <select
                    aria-label="Version history"
                    class="grow"
                    value=${target.version ?? ""}
                    disabled=${!live.online}
                    onChange=${choose}
                >
                    <option value="">Latest · v${thing.newestVersion}</option>
                    ${[...detail.versions].reverse().map(
                        (v) => html`<option key=${v.version} value=${v.version}>
                        v${v.version} · ${new Date(v.createdAt).toLocaleString()}
                    </option>`,
                    )}
                </select>
                ${
                    write &&
                    html`<button
                        class="button"
                        aria-expanded=${asking}
                        onClick=${() => setAsking(!asking)}
                    >Change</button>`
                }
                <button
                    class="button"
                    disabled=${!live.online}
                    onClick=${() => openSheet({ type: "widget-edit", thing, version, write })}
                >${write ? "Edit" : "Source"}</button>
                <button
                    class="button"
                    onClick=${() => openSheet({ type: "widget-share", thing, version, admin: detail.access.capabilities.admin, pinned: target.version !== null })}
                >Share</button>
            </div>
            <${Status} live=${live} session=${session} version=${version} />
            ${
                !leaving &&
                live.snapshot &&
                html`<${Frame}
                key=${`${version}:${session}`}
                live=${live}
                version=${version}
                session=${session}
            />`
            }
            ${asking && html`<${ChangeWidget} id=${id} name=${thing.name} onDone=${() => setAsking(false)} />`}`
        }`;
}

export function WidgetPanel({ leaving }) {
    const last = useRef(store.state.widgetPanel);
    const beside = panelsBeside();

    useBack(!beside && !leaving, closeWidget);
    last.current = store.state.widgetPanel ?? last.current;

    return html`<section
        class=${`widget-panel ext-panel wide window ${leaving ? "leaving" : ""}`}
        data-part="extension-panel"
        role=${beside ? "region" : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label="Widget"
        tabindex="-1"
        inert=${leaving}
    >
        ${
            last.current.draft
                ? html`<${WidgetDraft} callId=${last.current.draft} onClose=${closeWidget} />`
                : html`<${Viewer}
                      key=${last.current.id}
                      target=${last.current}
                      beside=${beside}
                      leaving=${leaving}
                  />`
        }
    </section>`;
}
