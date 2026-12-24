// What Pi does with widgets in the session on screen, as it does it: a widget it makes grows beside the chat, and one
// it opens shows there. Only for the person whose message Pi answers, only where there is room beside the chat, and
// never with the focus or over what they have open. `showDraft` and `showQuietly` are what a layer of widgets replaces.
import { panelsBeside, store } from "./store.js";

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

function showDraft(callId) {
    store.set({ widgetPanel: { draft: callId, id: `draft:${callId}`, version: null } });
}

function showQuietly(id) {
    store.set({ widgetPanel: { id, version: null } });
}

function started(state, block) {
    const call = { conversation: state.conversationId, action: null, mine: mine(state) };

    calls.set(block.id, call);

    return call;
}

function grow(state) {
    for (const block of liveCalls(state.view)) {
        const call = calls.get(block.id) ?? started(state, block);
        const { action, name, html } = block.args;

        call.action = action ?? call.action;

        if (action !== "make" || typeof html !== "string") {
            continue;
        }

        if (!call.shown && call.mine && roomBeside(state) && !state.widgetPanel) {
            call.shown = true;
            showDraft(block.id);
        }

        // Once the answer is stored, the page in it is clipped: keep the longest one seen.
        if (html.length > (call.html?.length ?? 0)) {
            call.html = html;
            store.set({ widgetDraft: { callId: block.id, name, html } });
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
        const drawn = state.widgetPanel?.draft === entry.callId;

        if (drawn) {
            // The widget takes its draft's place. A call that failed takes the draft away.
            store.set({ widgetPanel: id ? { id, version: null } : null });
        } else if (id && call.action === "open" && call.mine && roomBeside(state)) {
            if (!state.widgetPanel) {
                showQuietly(id);
            }
        }
    }
}

/** A run that stopped or failed before its call gave a result leaves no draft behind. */
function sweep(state) {
    const draft = state.widgetPanel?.draft;

    if (draft && !state.view.live?.busy && calls.has(draft)) {
        calls.delete(draft);
        store.set({ widgetPanel: null });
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
