// A widget in the chat: its preview where Pi made or opened it, growing while Pi writes it, and a line where Pi changed
// it. A click opens it in the place the person had it.
import { actions } from "./actions.js";
import { navigate, store } from "./store.js";
import { useState } from "preact/hooks";
import { html, Icon } from "./ui.js";
import { openThisWidget, widgetList, widgetMention } from "./widget-open.js";
import { InertPage, ScaledPage, WidgetThumb } from "./widget-preview.js";

export function WidgetCard({ call, result }) {
    const args = call.args ?? {};
    const { action } = args;
    const details = result?.details;
    const thing = typeof details?.thing === "string" ? details.thing : null;
    const name =
        details?.name ??
        args.name ??
        widgetList()?.find((item) => item.id === (thing ?? args.thing))?.name ??
        "Widget";

    if (result?.isError) {
        return null;
    }

    const open = store.state.widgetPanel;
    const beside = open && (open.id === thing || open.draft === call.id);

    if (!thing) {
        const source = store.state.widgetDraft?.callId === call.id && store.state.widgetDraft.html;

        return html`<div class="widget-card">
            ${
                action === "make" &&
                source &&
                !beside &&
                html`<${ScaledPage}>
                    <${InertPage} source=${source} title=${name} />
                <//>`
            }
            <span class="widget-card-line muted">
                <span class="widget-name">${name}</span>
                ${action === "make" ? "making…" : "changing…"}
            </span>
        </div>`;
    }

    const preview = (action === "make" || action === "open") && !beside;

    return html`<button class="widget-card widget-open" onClick=${() => openThisWidget(thing)}>
        ${preview && html`<${WidgetThumb} id=${thing} version=${details.version} name=${name} />`}
        <span class="widget-card-line">
            <${Icon} name="widget" size=${14} />
            <span class="widget-name">${name}</span>
            ${(action === "edit" || action === "write") && html`<span class="muted">changed</span>`}
        </span>
    </button>`;
}

/** The widget that Pi writes now, drawn beside the chat: its page as far as it is written, with nothing run. */
export function WidgetDraft({ callId, onClose }) {
    const draft = store.state.widgetDraft;
    const page = draft?.callId === callId ? draft : null;

    return html`
        <header class="ext-panel-bar">
            <div class="ext-panel-title"><h2>${page?.name ?? "New widget"}</h2></div>
            <span class="muted small" role="status">Pi is making it…</span>
            <button class="icon-button" title="Close" aria-label="Close" onClick=${onClose}>
                <${Icon} name="close" />
            </button>
        </header>
        <div class="widget-draft">
            ${page && html`<${InertPage} source=${page.html} title=${page.name ?? "New widget"} />`}
        </div>`;
}

/**
 * One line under a widget that changes it: Pi gets the words in the session on screen, which the field names, or in a
 * new one.
 */
export function ChangeWidget({ id, name, onDone }) {
    const [words, setWords] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const { conversationId, view } = store.state;
    const where = conversationId === null ? "a new session" : view.conversation?.title;

    const send = async (event) => {
        event.preventDefault();

        if (!words.trim() || busy) {
            return;
        }

        setBusy(true);
        setError("");

        try {
            if (store.state.conversationId === null) {
                const created = await actions.createSession(store.state.server?.defaultCwd);

                navigate(created.id);
            }

            // The person's words come first: they name a new session.
            await actions.submit(
                `${words.trim()}\n\nChange the widget ${widgetMention({ id, name })}.`,
                [],
                "followUp",
            );
            onDone();
        } catch (reason) {
            setError(reason.message);
            setBusy(false);
        }
    };

    return html`<form class="widget-change" onSubmit=${send}>
        <input
            value=${words}
            autofocus
            disabled=${busy}
            maxlength="4000"
            aria-label=${`Change ${name}. Pi does it in ${where || "this session"}.`}
            placeholder=${`Change it in ${where || "this session"}…`}
            onInput=${(event) => setWords(event.currentTarget.value)}
            onKeyDown=${(event) => event.key === "Escape" && (event.stopPropagation(), onDone())}
        />
        <button class="icon-button" aria-label="Send" title="Send" disabled=${busy || !words.trim()}>
            <${Icon} name="up" />
        </button>
        ${error && html`<p class="warn small" role="alert">${error}</p>`}
    </form>`;
}
