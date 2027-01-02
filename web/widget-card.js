// A widget in the chat: its preview where Pi made or opened it, growing while Pi writes it, and a line where Pi changed
// it. A click opens it in the place the person had it.
import { renderView } from "./views.js";
import { featureOn } from "./store-state.js";
import { canAskForWidget } from "./media.js";
import { actions } from "./actions.js";
import { navigate, store } from "./store.js";
import { useState } from "preact/hooks";
import { html, Icon } from "./ui.js";
import { openThisWidget, widgetList, widgetMention } from "./widget-open.js";
import { widgets } from "./widget-target.js";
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

    const beside = widgets().widgets.some(
        (each) => !each.folded && (each.id === thing || each.id === `draft:${call.id}`),
    );

    const { widgetDraft, conversationId, me } = store.state;
    const parts = {};

    if (!beside && (action === "make" || action === "open")) {
        if (thing) {
            parts.Preview = () =>
                html`<${WidgetThumb} id=${thing} version=${details.version} name=${name} />`;
        } else if (action === "make" && widgetDraft?.callId === call.id && widgetDraft.html) {
            parts.Preview = () => html`<${ScaledPage}>
                <${InertPage} source=${widgetDraft.html} title=${name} />
            <//>`;
        }
    }

    const open = () => {
        if (
            thing &&
            me &&
            store.state.me?.id === me.id &&
            store.state.me.role === me.role &&
            store.state.conversationId === conversationId
        ) {
            openThisWidget(thing);
        }
    };

    const model = {
        available: featureOn("things"),
        conversationId,
        id: thing,
        name,
        making: !thing && action === "make",
        changed: action === "edit" || action === "write",
    };
    const plain = () =>
        thing ? html`<button class="link" onClick=${open}>${name}</button>` : name;

    return renderView("core:widget-card", plain, () => ({
        model,
        parts,
        actions: { open: thing ? open : undefined },
    }));
}

/** The page that Pi writes now, as far as it is written, with nothing run. */
export function WidgetDraft({ callId }) {
    const draft = store.state.widgetDraft;

    return html`<div class="widget-draft">
        ${draft?.callId === callId && html`<${InertPage} source=${draft.html} title=${draft.name ?? "New widget"} />`}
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
    const { conversationId, view, me } = store.state;
    const where = conversationId === null ? "a new session" : view.conversation?.title;

    const send = async (event) => {
        event.preventDefault();

        if (
            !words.trim() ||
            busy ||
            !canAskForWidget() ||
            store.state.me?.id !== me?.id ||
            store.state.conversationId !== conversationId
        ) {
            return;
        }

        setBusy(true);
        setError("");

        try {
            if (store.state.conversationId === null) {
                const created = await actions.createSession(store.state.server?.defaultCwd);

                if (
                    store.state.me?.id !== me.id ||
                    store.state.conversationId !== null ||
                    !canAskForWidget()
                ) {
                    setBusy(false);

                    return;
                }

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
