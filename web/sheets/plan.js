import DOMPurify from "dompurify";
import { Marked } from "marked";
import { useEffect, useMemo, useState } from "preact/hooks";
import { planProposed } from "../composer-bars.js";
import { featureOn } from "../store-state.js";
import {
    actions,
    api,
    attempt,
    canSteer,
    closeSheet,
    collab,
    insertIntoComposer,
    notify,
    store,
} from "../store.js";
import { copyText, escapeHtml, html, Sheet, taskCheckbox } from "../ui.js";
import { renderView, viewData } from "../views.js";

// Keep drafts out of the transcript's image, file, link and extension handlers.
const literal = ({ raw }) => escapeHtml(raw);
const parser = new Marked({
    renderer: { html: literal, image: literal, link: literal, checkbox: taskCheckbox },
});
const purify = DOMPurify(window);
const PAGE = 16_000;

function preview(text) {
    try {
        const markup = purify.sanitize(parser.parse(text), {
            ALLOWED_TAGS: [
                "p",
                "br",
                "hr",
                "strong",
                "em",
                "del",
                "code",
                "pre",
                "blockquote",
                "ol",
                "ul",
                "li",
                "h1",
                "h2",
                "h3",
                "h4",
                "h5",
                "h6",
                "table",
                "thead",
                "tbody",
                "tr",
                "td",
                "th",
            ],
            ALLOWED_ATTR: ["start"],
            ALLOW_DATA_ATTR: false,
            ALLOW_ARIA_ATTR: false,
        });

        return html`<div
            class="md plan-preview"
            tabindex="0"
            dangerouslySetInnerHTML=${{ __html: markup }}
        />`;
    } catch {
        return html`<div class="plan-plain" tabindex="0">${text}</div>`;
    }
}

function PlanText({ text }) {
    const [page, setPage] = useState(0);
    const pages = Math.ceil(text.length / PAGE);
    const markdown = useMemo(() => (pages <= 1 ? preview(text) : null), [text]);

    if (markdown) {
        return markdown;
    }

    const boundary = (index) => {
        const offset = index * PAGE;

        return /[\uDC00-\uDFFF]/.test(text.charAt(offset)) ? offset - 1 : offset;
    };

    return html`<nav class="plan-pages" aria-label="Plan pages">
        <button class="button" disabled=${page === 0} onClick=${() => setPage(page - 1)}>
            Previous
        </button>
        <span aria-live="polite">${page + 1} of ${pages}</span>
        <button class="button" disabled=${page + 1 === pages} onClick=${() => setPage(page + 1)}>
            Next
        </button>
    </nav>
    <div class="plan-plain" key=${page} tabindex="0">
        ${text.slice(boundary(page), boundary(page + 1))}
    </div>`;
}

function current({ id, draft, on, at }) {
    const { conversationId, view } = store.state;

    return (
        id != null &&
        id === conversationId &&
        id === view.conversation?.id &&
        draft.rev === view.plan?.draft?.rev &&
        on === view.plan.on &&
        at === view.plan.at
    );
}

function editable(sheet) {
    const { me, view } = store.state;

    return (
        current(sheet) &&
        canSteer() &&
        view.conversation.kind !== "subagent" &&
        !(collab() && view.turns?.on && view.turns.driver !== me?.id)
    );
}

function ready() {
    const { view } = store.state;

    return featureOn("plan") && view.plan?.on && !view.live.busy && planProposed(view);
}

/**
 * A plan that Pi wrote, to read and decide on. A view arranges it (`core:plan-draft`): the plan's words and Approve are
 * the app's own, so what a person approves is what they read.
 */
export function PlanSheet({ sheet }) {
    const { id, draft, on, at } = sheet;
    const { rev } = draft;
    const [text, setText] = useState(null);
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);
    const fresh = current(sheet);

    useEffect(() => {
        if (!fresh || store.state.sheet !== sheet) {
            return;
        }

        const controller = new AbortController();
        const { signal } = controller;

        api(`c/${id}/plan?rev=${rev}`, undefined, { signal })
            .then((data) => {
                if (signal.aborted) {
                    return;
                }

                if (data?.rev !== rev || typeof data.text !== "string") {
                    throw new Error("Could not load this revision. Reopen the plan.");
                }

                setText(data.text);
            })
            .catch((reason) => {
                if (!signal.aborted) {
                    setError(reason.message);
                }
            });

        return () => controller.abort();
    }, [sheet, fresh]);

    const copy = () =>
        attempt(async () => {
            await copyText(text);
            notify("info", "Plan copied.");
        });

    const request = () => {
        if (store.state.sheet === sheet && editable(sheet)) {
            insertIntoComposer(`Please revise plan v${rev}: `);
        }
    };

    const approve = () =>
        attempt(async () => {
            if (saving || store.state.sheet !== sheet || !editable(sheet) || !ready()) {
                return;
            }

            setSaving(true);

            try {
                await actions.approvePlan(id, { rev, planAt: at });

                if (store.state.sheet === sheet) {
                    closeSheet();
                }
            } finally {
                setSaving(false);
            }
        });
    const loaded = fresh && text !== null;
    const canEdit = loaded && editable(sheet);
    const parts = {};
    const copyButton = loaded && html`<button class="button" onClick=${copy}>Copy</button>`;
    // A view with `data: { toolbar: true }` places the header's button itself. When it goes, the header has it again.
    const placed = viewData("core:plan-draft")?.toolbar === true;

    if (copyButton && placed) {
        parts.Copy = () => copyButton;
    }

    if (loaded) {
        parts.Text = () => html`<${PlanText} text=${text} />`;
    }

    if (canEdit && on && featureOn("plan")) {
        parts.Approve = () =>
            html`<button
                class="button primary"
                disabled=${saving || !ready()}
                onClick=${approve}
            >
                Approve v${rev}
            </button>`;
    }

    const message = loaded
        ? null
        : !fresh
          ? "The plan changed. Close this sheet and reopen the plan."
          : error || "Loading plan…";
    const plain = () => html`
        ${parts.Copy?.()}
        ${message === null ? parts.Text() : html`<p role="status">${message}</p>`}
        ${parts.Approve && html`<div class="sheet-actions plan-actions">${parts.Approve()}</div>`}
    `;

    return html`<${Sheet}
        title=${`Plan · v${rev}`}
        size="wide"
        onClose=${closeSheet}
        actions=${!placed && copyButton}
    >
        ${renderView("core:plan-draft", plain, () => ({
            model: { conversationId: id, rev, message, canEdit, saving },
            actions: { request },
            parts,
            required: Object.keys(parts).filter((name) => name !== "Copy"),
        }))}
    <//>`;
}
