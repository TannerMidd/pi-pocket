// What Pi does with widgets in the session on screen, as it does it: a widget it makes grows beside the chat, and one
// it opens shows there. Only for the person whose message Pi answers, only where there is room beside the chat, and
// never with the focus or over what they have open.
import { panelsBeside, store } from "./store.js";
import { html } from "./ui.js";
import { WidgetDraft } from "./widget-card.js";
import { activeIn, closeDraft, openDraft, openWidget, widgets } from "./widget-target.js";

/** The calls seen while they ran: only these act when their result comes, so old messages open nothing. */
const calls = new Map();

/** The `widget` calls of the answer being written and of the tools at work. */
function liveCalls(view) {
    const blocks = view.live?.generation?.message?.blocks ?? [];

    return blocks.filter((block) => block.type === "toolCall" && block.name === "widget");
}

/** Pi answers this person: the newest message a person sent here is theirs, and no schedule or agent sent it. */
function mine(state) {
    let asked = null;

    // Rows are kept in no order once earlier ones are loaded: the newest has the greatest id.
    for (const entry of state.view.entries.values()) {
        if (entry.kind === "user" && !(asked?.id > entry.id)) {
            asked = entry;
        }
    }

    return (
        Boolean(asked) &&
        state.view.authors?.[asked.id] === state.me?.id &&
        !/^(\[from: [^\]]*\] )?\[(scheduled|via )/.test(asked.text)
    );
}

/** Nothing of the person's would be covered or replaced. */
const roomBeside = (state) =>
    panelsBeside() &&
    !state.sheet &&
    !state.launcher &&
    !state.page &&
    !state.board &&
    !state.browserOpen &&
    !state.filesOpen &&
    state.extPanel === null;

function started(state, block) {
    const call = { conversation: state.conversationId, action: null, mine: mine(state) };

    calls.set(block.id, call);

    return call;
}

function grow(state) {
    for (const block of liveCalls(state.view)) {
        const call = calls.get(block.id) ?? started(state, block);
        const { action, name, html: page } = block.args;

        call.action = action ?? call.action;

        if (action !== "make" || typeof page !== "string") {
            continue;
        }

        if (!call.shown && call.mine && roomBeside(state) && activeIn("right") === null) {
            call.shown = true;
            openDraft(block.id, {
                name: name ?? "New widget",
                render: () => html`<${WidgetDraft} callId=${block.id} />`,
            });
        }

        // Once the answer is stored, the page in it is clipped: keep the longest one seen.
        if (page.length > (call.html?.length ?? 0)) {
            call.html = page;
            store.set({ widgetDraft: { callId: block.id, name, html: page } });
        }
    }
}

function finish(state) {
    if (calls.size === 0) {
        return;
    }

    for (const entry of state.view.entries.values()) {
        const call = entry.kind === "toolResult" && calls.get(entry.callId);

        if (!call || call.conversation !== state.conversationId) {
            continue;
        }

        calls.delete(entry.callId);
        const id = entry.isError ? null : entry.details?.thing;

        // The widget takes its draft's place. A call that failed takes the draft away.
        if (call.shown) {
            if (id && widgets().widgets.some((each) => each.id === `draft:${entry.callId}`)) {
                openWidget(id, null, { focus: false, from: entry.callId });
            } else {
                closeDraft(entry.callId);
            }
        } else if (id && call.action === "open" && call.mine) {
            // Beside the chat where that covers nothing of theirs, else a pill.
            openWidget(id, null, { focus: false, folded: !roomBeside(state) });
        }
    }
}

/** A run that stopped or failed before its call gave a result leaves no draft behind. */
function sweep(state) {
    for (const [callId, call] of calls) {
        // Only the session on the screen says how its widget grows.
        if (call.shown && (call.conversation !== state.conversationId || !state.view.live?.busy)) {
            calls.delete(callId);
            closeDraft(callId);
        }
    }
}

let busy = false;

store.subscribe((state) => {
    // What this sets calls it again.
    if (busy || !state.view?.live) {
        return;
    }

    busy = true;

    try {
        grow(state);
        finish(store.state);
        sweep(store.state);
    } finally {
        busy = false;
    }
});

/** Whether Pi is changing the widget now, in the session on screen. */
export const changing = (id) =>
    liveCalls(store.state.view).some(
        ({ args }) => args.thing === id && (args.action === "edit" || args.action === "write"),
    );
