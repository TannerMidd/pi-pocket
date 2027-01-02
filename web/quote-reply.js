import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { passageAction } from "./pip.js";
import { rangeText } from "./quote-text.js";
import { safeMode } from "./safe-mode.js";
import { quoteReply, store } from "./store.js";
import { prefs } from "./theme.js";
import { html, Icon, usePresence } from "./ui.js";
import { listViews, renderContribution } from "./views.js";

// Whoever cannot write to Pi has no message box to put the quote in.
const canReply = () =>
    prefs().quoteReply !== false &&
    Boolean(document.querySelector('[data-part="composer"] :is(textarea, [data-composer-input])'));

const coarse = matchMedia("(pointer: coarse)").matches;
const HEIGHT = 32;
let sequence = 0;

const QUOTE_ROOT = ".reply, .step-body, .shell-card, .prompt-body";

function selected() {
    const selection = getSelection();

    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        return null;
    }

    const range = selection.getRangeAt(0);
    const within = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest(QUOTE_ROOT);
    // A triple-click can end the range at the start of the next block: that end does not count.
    const end =
        range.endOffset === 0 && range.endContainer !== range.startContainer
            ? range.commonAncestorContainer
            : range.endContainer;
    const from = within(range.startContainer);
    const to = within(end) ?? (within(range.commonAncestorContainer) ? from : null);

    if (!from || from !== to) {
        return null;
    }

    const text = rangeText(range).trim();

    if (text === "") {
        return null;
    }

    const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);

    if (rects.length === 0) {
        return null;
    }

    const first = rects[0];
    const last = rects[rects.length - 1];
    // The button must stay inside the scrolling area, not over the top bar or the message box.
    const view = from.closest(".scroller")?.getBoundingClientRect() ?? {
        top: 0,
        bottom: visualViewport?.height ?? innerHeight,
    };
    const selectionTop = Math.min(...rects.map((rect) => rect.top));
    const selectionBottom = Math.max(...rects.map((rect) => rect.bottom));

    if (selectionBottom <= view.top || selectionTop >= view.bottom) {
        return null;
    }

    const above = first.top - HEIGHT - 8;
    // On a touch screen the system's selection handle hangs under the last line: sit below it.
    const under = last.bottom + (coarse ? 26 : 8);
    let below = coarse || above < view.top;
    let top = below ? under : above;

    if (below && top + HEIGHT > view.bottom) {
        below = false;
        top = above;
    }

    if (top < view.top || top + HEIGHT > view.bottom) {
        const minTop = view.top + 8;
        const maxTop = view.bottom - HEIGHT - 8;

        if (maxTop < minTop) {
            return null;
        }

        top = Math.max(minTop, Math.min(top, maxTop));
    }

    const anchor = below ? last.right : first.left;
    const { me, conversationId } = store.state;

    return { text, top, anchor, below, conversationId, person: me?.id, key: ++sequence };
}

export function QuoteReplyButton() {
    const [at, setAt] = useState(null);
    const [shownAt, leaving] = usePresence(at, 150);
    const pill = useRef(null);

    // Measure what actually drew: a contribution can change size, draw nothing, or go away under a live selection.
    useLayoutEffect(() => {
        const node = pill.current;

        if (!node || leaving) {
            return;
        }

        const fit = () => {
            const { anchor, below } = shownAt;
            const width = node.offsetWidth;
            const left = Math.max(
                8,
                Math.min(anchor - (below ? width : 0), innerWidth - width - 8),
            );

            node.style.left = `${left}px`;
        };

        const watch = new ResizeObserver(fit);

        fit();
        watch.observe(node);

        return () => watch.disconnect();
    }, [shownAt, leaving]);

    useEffect(() => {
        let timer = 0;

        const look = () => {
            clearTimeout(timer);
            // Dragging a handle changes the selection all the time: show the button once it holds still.
            timer = setTimeout(() => setAt(selected()), 160);
        };

        document.addEventListener("selectionchange", look);
        addEventListener("scroll", look, true);
        addEventListener("resize", look);

        return () => {
            clearTimeout(timer);
            document.removeEventListener("selectionchange", look);
            removeEventListener("scroll", look, true);
            removeEventListener("resize", look);
        };
    }, []);

    if (
        !shownAt ||
        shownAt.person !== store.state.me?.id ||
        shownAt.conversationId !== store.state.conversationId
    ) {
        return null;
    }

    const done = () => {
        // Never act on a previous selection while the new one is still settling or the pill is leaving.
        if (leaving || selected()?.text !== shownAt.text) {
            return false;
        }

        getSelection()?.removeAllRanges();
        setAt(null);

        return true;
    };

    const reply = () => {
        if (!canReply() || !done()) {
            return;
        }

        quoteReply(shownAt.text);

        if (!coarse) {
            requestAnimationFrame(() =>
                document
                    .querySelector('[data-part="composer"] :is(textarea, [data-composer-input])')
                    ?.focus(),
            );
        }
    };

    const askPip = passageAction(shownAt, done);
    const additions = safeMode()
        ? askPip &&
          html`<button type="button" class="quote-reply-action" onClick=${askPip}>Ask PiP</button>`
        : listViews("core:passage").map((entry) =>
              renderContribution(
                  entry,
                  () => null,
                  () => ({
                      model: { conversationId: shownAt.conversationId, key: shownAt.key },
                      actions: { askPip, dismiss: done },
                  }),
              ),
          );

    // Pressing a button must not take the selection away before the click reads it.
    const keep = (event) => event.preventDefault();

    return html`<div
        class=${`quote-reply-button ${leaving ? "leaving" : ""}`}
        data-part="quote-reply-button"
        data-placement=${shownAt.below ? "below" : "above"}
        data-state=${leaving ? "closing" : undefined}
        inert=${leaving}
        ref=${pill}
        style=${`top:${shownAt.top}px`}
        onPointerDown=${keep}
        onMouseDown=${keep}
    >
        ${
            canReply() &&
            html`<button type="button" class="quote-reply-action" onClick=${reply}>
                <${Icon} name="reply" size=${14} stroke=${2} />
                <span>Reply</span>
            </button>`
        }
        ${additions}
    </div>`;
}
