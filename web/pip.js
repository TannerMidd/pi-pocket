// PiP, "Pi in Pocket": the owner's assistant. This is what the app knows of it and does for it: where it is open, its
// conversation's stream, its one draft with its files, and sending. The window around it is `pip-window.js`'s and
// `pip-view.js`'s; the `pip` module draws what is in it. It stays out of the way until called: Alt+A, the rail's PiP
// button, the places, the launcher, or `/pip`. The panel watches PiP's conversation through a view of its own
// (`pipview` events), so the session behind it stays as it was.
import { followUpText } from "./artifact-bridge.js";
import { createPipDraft } from "./pip-attachments.js";
import { inPane } from "./pane-context.js";
import { personStorage } from "./person-storage.js";
import { api, attempt, navigate, notify, showsPip, store, uid } from "./store.js";
import { spendTap } from "./taps.js";
import { prefs } from "./theme.js";

const OPEN_KEY = "pocket.pip";
const SEEN_KEY = "pocket.pip.seen";
const DRAFT_KEY = "pip.draft";

// Image previews and in-flight work outlive the panel, but never their PiP/account scope.
export const composerDraft = createPipDraft({
    loadText: () => personStorage.get(DRAFT_KEY) ?? "",
    saveText: (text) => personStorage.set(DRAFT_KEY, text || null),
    upload: (id, file) => api(`c/${id}/upload?name=${encodeURIComponent(file.name)}`, file),
    onError: (message) => notify("error", message),
});

// Files and in-flight sends live only in this tab, even with the panel closed. A release reload must wait.
composerDraft.subscribe(({ files, pending }) => {
    store.note({ pipDraftBusy: files.length > 0 || pending !== null });
});

const syncDraftScope = (state) => {
    // Before the first hello, a signed-out/unknown bootstrap is not this tab logging out.
    const changed = composerDraft.scope(
        state.me === undefined || (state.me === null && !state.server)
            ? undefined
            : (state.me?.id ?? null),
        state.pip?.id,
    );

    // The quote over PiP's box goes with its draft's files: to another person, or another PiP, it was never theirs.
    const stale = state.pipQuote;

    if (changed && stale) {
        // Out of this `set`: a change made from inside one reaches the listeners after it out of order. Only that quote:
        // one put there meanwhile is the new person's.
        queueMicrotask(() => {
            if (store.state.pipQuote === stale) {
                store.set({ pipQuote: null });
            }
        });
    }
};

syncDraftScope(store.state);
/** The server lets this person have a PiP: the owner, while its extension is on. */
export const pipAvailable = () => store.state.server?.pip === true;

let seq = 0;
/** The connection the panel's last "open" went to: a new one (a reconnect) is told again. */
let toldConnection = null;
/** The server's answer to the last "open": PiP's state, with its conversation's id. */
let opening = null;
/** PiP's box is to take the focus as it shows, also on a phone (`focusComposer`). */
let focusWanted = false;

/** Tell the server whether this tab wants PiP's conversation stream (`pipview` events), which its panel shows. */
function tellServer(on) {
    const connection = store.state.streamId;

    if (!connection) {
        return Promise.resolve(null);
    }

    toldConnection = on ? connection : null;
    const asked = api("pip", { connection, on, seq: ++seq }).then(
        (answer) => {
            if (answer.pip) {
                store.set({ pip: answer.pip });
            }

            return answer.pip ?? null;
        },
        (error) => {
            if (on) {
                if (opening === asked) {
                    opening = null;
                }

                // The server did not take it: nothing to take back. The panel closes, so nothing asks again in a loop;
                // an open later asks once more.
                if (toldConnection === connection) {
                    toldConnection = null;
                }

                if (store.state.pipOpen) {
                    closePip();
                }

                notify("error", error.message ?? String(error));
            }

            return null;
        },
    );

    if (on) {
        opening = asked;
    }

    return asked;
}

/** Where PiP opens, as Appearance says: `"floating"` (the corner, or a phone's sheet), or `"board"`. */
const pipPlace = () => (prefs()?.pip === "board" ? "board" : "floating");

/**
 * PiP open as a board: its conversation is the route (`showsPip`), in the session's place, with nothing (Running now, an
 * extension's page) over that place.
 */
export const pipBoard = (state = store.state) =>
    showsPip(state) && !state.board && state.page === null;

/** PiP shows, in either place: its floating panel open, or its conversation in the session's place. */
export const pipShown = (state = store.state) => state.pipOpen || pipBoard(state);

/** The place the open panel is in, so a change of the setting moves it. */
let place = pipPlace();
/** PiP was turned off in Extensions, as the server last said: the change closes the board, once. */
let turnedOff = false;

// A floating panel kept open across a reload, where PiP now opens as a board: its conversation's route is what is kept.
if (store.state.pipOpen && place === "board") {
    sessionStorage.removeItem(OPEN_KEY);
    store.set({ pipOpen: false });
}

// A reconnect (or the first connection, with the panel kept open across a reload) gets the panel's view again; PiP
// turned off in Extensions closes the panel, and the board. The setting changed while PiP shows moves it to the other
// place.
store.subscribe((state) => {
    syncDraftScope(state);

    const board = pipBoard(state);
    const off = Boolean(state.server) && !pipAvailable();

    if (off !== turnedOff) {
        turnedOff = off;

        if (off && board) {
            closePip();

            return;
        }
    }

    if (board && state.pip?.endedAt !== undefined) {
        // Its conversation in view counts as seen, as the panel does.
        markPipSeen();
    }

    const now = pipPlace();

    if (now !== place) {
        place = now;

        // Moved after this change has reached every listener (a change made from inside one would reach the listeners
        // after it out of order), and only if the setting and PiP's place are still what they were by then. PiP's quote
        // is PiP's wherever it shows, so it stays as it is.
        if (now === "board" && state.pipOpen) {
            queueMicrotask(() => {
                if (pipPlace() === "board" && store.state.pipOpen) {
                    closePip();
                    openBoard(true);
                }
            });

            return;
        }

        if (now === "floating" && board) {
            queueMicrotask(() => {
                if (pipPlace() === "floating" && pipBoard()) {
                    closePip();
                    openPip();
                }
            });

            return;
        }
    }

    if (!state.pipOpen) {
        return;
    }

    if (state.server && !pipAvailable()) {
        closePip();
    } else if (state.streamId && state.streamId !== toldConnection) {
        tellServer(true);
    }
});

// A PiP notification tapped while a window is open: the worker asks that window for the panel (`sw.js`).
navigator.serviceWorker?.addEventListener("message", (event) => {
    if (event.data?.type === "pocket.pip") {
        openPip();
    }
});

/** PiP's answers seen up to `at` (an assistant mode turn's end), or up to now: by the server's clock. */
export function markPipSeen(at) {
    const ended = typeof at === "number" ? at : store.state.pip?.endedAt;

    if (ended !== undefined && ended > Number(localStorage.getItem(SEEN_KEY) ?? 0)) {
        localStorage.setItem(SEEN_KEY, String(ended));
        queueMicrotask(() => {
            if (store.state.pipSeen !== ended) {
                store.set({ pipSeen: ended });
            }
        });
    }
}

/** PiP answered since this browser last looked, and is not at work. */
export function pipUnread(state = store.state) {
    const pip = state.pip;

    return Boolean(
        pip &&
        !pipShown(state) &&
        !pip.busy &&
        pip.endedAt !== undefined &&
        pip.endedAt > Number(localStorage.getItem(SEEN_KEY) ?? 0),
    );
}

/** How long PiP's board waits for the tab to know who it is and to connect, as a page opens from a notification. */
const CONNECT_MS = 15_000;

/** Resolves once the tab knows its person and has a connection to the server, or after `CONNECT_MS` anyway. */
function connected() {
    const ready = (state) => state.me?.id !== undefined && Boolean(state.streamId);

    if (ready(store.state)) {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            stop();
            resolve();
        };

        const stop = store.subscribe((state) => ready(state) && done());
        const timer = setTimeout(done, CONNECT_MS);
    });
}

/**
 * PiP's conversation's id, for the person signed in now; asked of the server (which makes PiP the first time) when this
 * tab does not know it yet. Undefined when there is none, or the person changed meanwhile.
 */
async function pipConversation() {
    await connected();
    const account = store.state.me?.id;
    let id = store.state.pip?.id;

    if (id === undefined) {
        id = (await tellServer(true))?.id;

        // Asked only for the id: no panel shows, so the server sends no view of it.
        if (!store.state.pipOpen && toldConnection !== null) {
            tellServer(false);
        }
    }

    return account !== undefined && account === store.state.me?.id ? id : undefined;
}

/** What is in the session's place now, to see whether the person went somewhere else while PiP's id came. */
const placeNow = () => {
    const { conversationId, board, page } = store.state;

    return `${conversationId}:${board}:${page?.module}:${page?.id}`;
};

/**
 * Open PiP's conversation in the session's place, as a session opens. What is over that place goes, as for Running now,
 * but with `keepSheet` the sheet that moved it there (Appearance) stays.
 */
async function openBoard(keepSheet = false) {
    const before = placeNow();
    const id = await pipConversation();

    // Nothing to open, or the person went elsewhere (or chose Floating) while the id came: they are not taken back.
    if (id === undefined || !pipAvailable() || pipPlace() !== "board" || placeNow() !== before) {
        return;
    }

    // Also when its conversation is under Running now, or an extension's page: they give the place back. A sheet kept
    // stays over the new route. Its new entry keeps the route it was opened over, for closing it.
    navigate(id, {
        ...(keepSheet ? { sheet: store.state.sheet } : {}),
        over: { id: store.state.conversationId },
    });
    store.set({
        launcher: false,
        drawer: false,
        page: null,
        ...(keepSheet ? {} : { sheet: null }),
    });
}

/** Open PiP where Appearance says; with `text`, put it in PiP's message box. Resolves once it is open as a board. */
export function openPip(text) {
    // A focus asked for before, by an open that did not show PiP, is not this one's.
    focusWanted = false;

    if (!pipAvailable()) {
        return Promise.resolve();
    }

    // PiP's box takes it as it shows, in either place.
    if (text) {
        store.set({ pipDraft: { text, n: (store.state.pipDraft?.n ?? 0) + 1 } });
    }

    if (pipPlace() === "board") {
        return openBoard();
    }

    if (store.state.pipOpen) {
        focusComposer();

        return Promise.resolve();
    }

    if (!inPane) {
        sessionStorage.setItem(OPEN_KEY, "1");
    }

    // The subscriber above tells the server, from inside this `set`: once, not twice.
    store.set({ pipOpen: true, launcher: false, drawer: false });

    return Promise.resolve();
}

/** No quote in PiP's own conversation. Only a session of the list is named, never a subagent's conversation. */
export function passageAction({ text, conversationId, person }, done) {
    const current = () =>
        store.state.me?.role === "owner" &&
        store.state.me.id === person &&
        store.state.conversationId === conversationId &&
        pipAvailable() &&
        !showsPip() &&
        prefs().askPipQuote !== false;

    if (current()) {
        return () => {
            if (current() && done()) {
                const listed = store.state.sessions.some((each) => each.id === conversationId);

                quotePip(text, listed ? conversationId : undefined);
            }
        };
    }
}

/**
 * Ask PiP about a passage of Pi's reply in session `session` (or none): a quote strip over PiP's box holds it, and the
 * next message to PiP goes with it quoted first. The server tells PiP, unseen, which session it came from.
 */
export async function quotePip(passage, session) {
    store.set({
        pipQuote: { text: passage, ...(typeof session === "number" ? { session } : {}) },
    });
    await openPip();
    focusComposer();
}

/** Close PiP in either place: its conversation in the session's place gives way to what was there before. */
export function closePip() {
    const open = store.state.pipOpen;

    if (pipBoard()) {
        // Back to the route it was opened over (`over`, kept on its history entry through back, forward, and a reload),
        // so no entry of PiP's stays to come back to; a sheet still open (Appearance, moving PiP to the corner) stays
        // over it. Reached another way (the address), it gives the place to the home screen.
        const { over: from, sheet } = store.state;

        navigate(from?.id ?? null, { sheet, back: from !== null });
    }

    if (!open || !store.state.pipOpen) {
        return;
    }

    if (!inPane) {
        sessionStorage.removeItem(OPEN_KEY);
    }

    markPipSeen();
    store.set({ pipOpen: false });

    if (toldConnection !== null) {
        tellServer(false);
    }
}

export const togglePip = () => (pipShown() ? closePip() : openPip());

/** Put `text` in PiP's box, after what is there, and open PiP. */
function draftPip(text) {
    const draft = personStorage.get(DRAFT_KEY)?.trim();

    openPip(draft ? `${draft}\n\n${text}` : text);
}

/** Send PiP a message from anywhere (`/pip …`), and open the panel to show what it says; true when it went. */
export async function askPip(text) {
    if (!pipAvailable()) {
        notify("error", "PiP is not on here.");

        return false;
    }

    const account = store.state.me?.id;

    await openPip();
    const pip = store.state.pip ?? (await opening);

    if (account !== store.state.me?.id) {
        return false;
    }

    if (!pip) {
        notify("error", "PiP is not ready yet: your message waits in its box.");
    }

    // Not sent: the words wait in PiP's box rather than be lost (`sendPip` said why), after what was there already.
    if (pip && (await sendPip(pip.id, text, false))) {
        return true;
    }

    if (account === store.state.me?.id && (!pip || store.state.pip?.id === pip.id)) {
        draftPip(text);
    }

    return false;
}

const PIP_UNAVAILABLE = "PiP is not available";

/**
 * What `pocket.pip.ask` does for the browser module `source` names: put its text in PiP's box for the person to read,
 * edit, and send; or, with `send` and only just after a tap or a key press, send it as the person's own message. The
 * text starts with where it came from, as an artifact's follow-up does, so it never reads as a command. The answer says
 * why nothing happened, or whether the message went (`sent` is false when it waits in the box).
 */
export async function askPipFrom(source, text, send) {
    if (!pipAvailable()) {
        return { ok: false, reason: PIP_UNAVAILABLE };
    }

    const words = followUpText(text.trim(), undefined, source);

    if (!send) {
        draftPip(words);

        return { ok: true, sent: false };
    }

    if (!spendTap()) {
        return { ok: false, reason: "Sending needs a click or a key press just before" };
    }

    return { ok: true, sent: await askPip(words) };
}

/** What the person typed after a command, while that command runs (`withTyped`). */
let typed = null;

/** Run a module's command with the words that the person typed after it, which it can pass on as theirs (`sayToPip`). */
export function withTyped(words, run) {
    typed = words;

    try {
        return run();
    } finally {
        typed = null;
    }
}

/**
 * Send what the person just typed after a module's command (`/pip what needs me`) as their own message. Any other text
 * is the module's, and says so: `askPipFrom`.
 */
export async function sayToPip(text) {
    if (!pipAvailable()) {
        return { ok: false, reason: PIP_UNAVAILABLE };
    }

    if (typed === null || text !== typed || text.trim() === "") {
        return { ok: false, reason: "Only words typed after the command go as the person's own" };
    }

    typed = null;

    return { ok: true, sent: await askPip(text) };
}

/** Put `text` in PiP's box without opening PiP (after what is already there), so failed sends are not lost. */
export function savePipDraft(text) {
    const trimmed = String(text ?? "").trim();

    if (trimmed === "") {
        return;
    }

    composerDraft.syncText();
    const existing = composerDraft.state.text.trim();

    if (existing === trimmed || existing.endsWith(`\n\n${trimmed}`)) {
        return;
    }

    composerDraft.changeText(existing ? `${existing}\n\n${trimmed}` : trimmed);
}

/** Remove `text` previously saved by `savePipDraft` if it is still untouched in PiP's box. */
export function clearSavedPipDraft(text) {
    const trimmed = String(text ?? "").trim();

    if (trimmed === "") {
        return;
    }

    composerDraft.syncText();
    const existing = composerDraft.state.text.trim();

    if (existing === trimmed) {
        composerDraft.changeText("");
    } else if (existing.endsWith(`\n\n${trimmed}`)) {
        composerDraft.changeText(existing.slice(0, -(trimmed.length + 2)));
    }
}

/** Send PiP a message; false when it did not go (a notice says why). PiP made just now is waited for. */
export async function sendPip(id, text, busy, attachments = [], about = undefined) {
    const account = store.state.me?.id;
    const target = id ?? store.state.pip?.id ?? (await opening)?.id;

    if (account !== store.state.me?.id || (id !== undefined && store.state.pip?.id !== id)) {
        return false;
    }

    if (target === undefined) {
        notify("error", "PiP is not ready yet. Try again in a moment.");

        return false;
    }

    const sent = await attempt(() =>
        api(`c/${target}/submit`, {
            text,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(about === undefined ? {} : { about }),
            requestId: uid(),
            // Words for PiP while it works change what it does now, rather than wait for it.
            ...(busy ? { mode: "steer" } : {}),
        }),
    );

    return sent !== undefined;
}

/**
 * Compact PiP's context: older messages become a summary PiP writes without what came from outside (`pip-compact.ts`).
 * `focus`, the person's words, is what the summary should keep in mind. A notice says when it is done.
 */
export function compactPip(id, focus) {
    return attempt(() => api(`c/${id}/compact`, focus ? { instructions: focus } : {}));
}

/** `/compact`, or `/compact what to keep in mind`, typed in PiP's box. */
export const COMPACT = /^\/compact(?:\s+([\s\S]*))?$/;

/** Whether PiP's box is to take the focus as it shows. Asked once: the answer then goes. */
export function takeFocus() {
    const wanted = focusWanted;

    focusWanted = false;

    return wanted;
}

/** Focus PiP's box: now, or as it shows, when its conversation comes after the route (the board's first open). */
function focusComposer() {
    focusWanted = true;
    requestAnimationFrame(() => {
        const box = document.querySelector(".pip-composer textarea");

        if (box) {
            focusWanted = false;
            box.focus();
        }
    });
}

const CODE_SPAN = /(```[\s\S]*?```|`[^`\n]+`)/g;

/**
 * PiP's words with bare session addresses (`/s/12`, as reports and tool results write them) made links named after
 * their sessions. Links already written and code spans stay as they are.
 */
export function linkPipSessions(text) {
    // What sessions said comes fenced for PiP (`pip.ts`); people read it as it is.
    text = text.replace(/\n?<\/?session-output>\n?/g, "\n");

    return text
        .split(CODE_SPAN)
        .map((part, index) => {
            if (index % 2 === 1) {
                return part;
            }

            // `“Title” (/s/12)`, as reports name a session: one link.
            const named = part.replace(/“([^”\n[\]]{1,120})” \(\/s\/(\d+)\)/g, "[$1](/s/$2)");

            return named.replace(/(?<!\]\()(?<![\w/.])\/s\/(\d+)\b(?![\w/])/g, (_, id) => {
                const title = store.state.sessions.find(
                    (session) => session.id === Number(id),
                )?.title;
                const label = (title ?? `/s/${id}`).replace(/[[\]]/g, "");

                return `[${label}](/s/${id})`;
            });
        })
        .join("");
}

/** The session a link in PiP's words opens: `/s/12`, written whole or as an address of this app. */
export function pipSessionOf(anchor) {
    const href = anchor.getAttribute("href") ?? "";
    const match = /^(?:https?:\/\/[^/]+)?\/s\/(\d+)\/?$/.exec(href);

    return match && (!/^https?:/.test(href) || new URL(href).origin === location.origin)
        ? Number(match[1])
        : null;
}

/** Open PiP's full conversation over the current route, so closing it returns to the session behind it. */
export function openPipFullView(id) {
    if (id === undefined) {
        return;
    }

    const from = store.state.conversationId;

    closePip();
    navigate(id, { over: from !== null ? { id: from } : undefined });
}
