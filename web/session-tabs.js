// Session tabs: Appearance's "Tabs" switcher puts the sessions in a strip of segments above the conversation's top bar,
// as the folded sidebar numbers them (`workspaceOrder`: Alt+1…9). One segment each, in the session's folder color; the
// open one fills, one that works pulses, one that waits for you shows in the warning color.
import { useEffect, useRef } from "preact/hooks";
import { folderColor } from "./avatar.js";
import { finishedUnseen } from "./seen.js";
import { isUnread, navigate, openId, store, workspaceOrder } from "./store.js";
import { TAB_MAX, tabSessions, tabState } from "./tab-order.js";
import { motionLevel } from "./theme.js";
import { drawnFor, html } from "./ui.js";

const STATE_WORDS = {
    waiting: ", needs you",
    working: ", working",
    failed: ", failed",
    unread: ", unread",
    idle: "",
};

function Tabs() {
    // Under a route opened over a session (PiP's board), that session's tab stays the open one.
    const conversationId = openId();
    const order = workspaceOrder();
    const tabs = tabSessions(order, conversationId, TAB_MAX, store.state.sessions);
    const strip = useRef(null);
    const previous = useRef(conversationId);

    // Load at the right position. Only a deliberate switch moves the strip.
    useEffect(() => {
        const smooth = previous.current !== conversationId && motionLevel() !== "reduced";

        previous.current = conversationId;
        strip.current?.querySelector('[aria-current="page"]')?.scrollIntoView({
            inline: "center",
            block: "nearest",
            behavior: smooth ? "smooth" : "instant",
        });
        edges();
    }, [conversationId, tabs.length > 0]);

    const edges = () => {
        const box = strip.current;

        if (!box) {
            return;
        }

        const more = [
            box.scrollLeft > 1 && "start",
            box.scrollLeft + box.clientWidth < box.scrollWidth - 1 && "end",
        ].filter(Boolean);

        if (more.length > 0) {
            box.dataset.more = more.join(" ");
        } else {
            delete box.dataset.more;
        }
    };

    useEffect(() => {
        const resized = new ResizeObserver(() => {
            const box = strip.current;

            // Opening a dock can put the selected tab outside a previously full-width strip.
            if (box && box.scrollWidth > box.clientWidth) {
                box.querySelector('[aria-current="page"]')?.scrollIntoView({
                    inline: "nearest",
                    block: "nearest",
                    behavior: "instant",
                });
            }

            edges();
        });

        resized.observe(strip.current);

        return () => resized.disconnect();
    }, []);

    return html`<nav
        class="tabstrip"
        data-part="tabstrip"
        aria-label="Sessions"
        ref=${strip}
        onScroll=${edges}
    >
        ${tabs.map((session) => {
            const open = session.id === conversationId;
            const state = tabState(session, open, isUnread(session.id) || finishedUnseen(session));
            const title = session.title ?? "New session";
            const number = order.findIndex((each) => each.id === session.id) + 1;

            return html`<button
                key=${session.id}
                class=${`tabstrip-tab ${open ? "on" : ""}`}
                data-part="tabstrip-tab"
                data-state=${state}
                aria-current=${open ? "page" : undefined}
                aria-label=${`${title}${STATE_WORDS[state]}`}
                title=${`${title}${number > 0 && number <= TAB_MAX ? ` (Alt+${number})` : ""}`}
                style=${`--folder:${folderColor(session.cwd)}`}
                onClick=${() => navigate(session.id)}
            >
                <span class="tabstrip-bar" aria-hidden="true"></span>
                <span class="tabstrip-name" data-part="tabstrip-name">${title}</span>
            </button>`;
        })}
    </nav>`;
}

const KEYS = ["sessions", "pinned", "unread", "conversationId", "over"];

/** Drawn again only when the sessions, the open one, or what is unread changes: not as an answer streams. */
export const SessionTabs = drawnFor(KEYS, Tabs);
