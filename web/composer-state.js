// What waits for a message box: text and files put in for it, Reply's quotes and PiP's quote, and each conversation's
// draft.
import { store } from "./store-state.js";
import { personStorage } from "./person-storage.js";

/**
 * Put text into the message box in the session's place (after what is there: on a new paragraph, or with `inline`,
 * after a space), and files to attach, and close any sheet so it shows. The box of the conversation in that place
 * then takes it (`takeInsert`), also when it waits for a send. Only the file viewer's Mention may use the caret.
 */
export function insertIntoComposer(text, files = [], { inline = false, fileMention = false } = {}) {
    waitingInserts.push({ text, files, inline, fileMention, for: store.state.conversationId });
    store.set((state) => ({
        sheet: null,
        composerInsert: { n: (state.composerInsert?.n ?? 0) + 1, fileMention },
    }));
}

/**
 * What `insertIntoComposer` put that no box took yet, in order, each for the conversation it was put in (null: put with
 * none open, for the next box that shows).
 */
let waitingInserts = [];

/** Drop what waits for a box: the account changes (`reloadAccount` in `store.js`). */
export function forgetInserts() {
    waitingInserts = [];
}

/**
 * Take, once, what `insertIntoComposer` put for `conversationId` that no box took yet: its files, and its text after
 * `current` (the box's words), or null for none. Null when nothing waits for it. `underQuote`: `current` ends in a quote
 * that is a piece, which inline text goes under: joined to its line, the quote would be plain text.
 */
export function takeInsert(current, conversationId, underQuote = false) {
    const forThis = (insert) => insert.for === conversationId || insert.for === null;
    const mine = waitingInserts.filter(forThis);

    if (mine.length === 0) {
        return null;
    }

    waitingInserts = waitingInserts.filter((insert) => !forThis(insert));
    let text = current;

    for (const insert of mine) {
        if (insert.text !== "") {
            const gap = !insert.inline ? "\n\n" : underQuote && text === current ? "\n" : " ";

            text =
                text.trim() === ""
                    ? insert.text
                    : `${text.replace(/\s+$/, "")}${gap}${insert.text}`;
        }
    }

    return {
        // Keep batches in their original order. Other boxes and delayed inserts use the appended text.
        mention: mine.length === 1 && mine[0].fileMention ? mine[0].text : null,
        files: mine.flatMap((insert) => insert.files ?? []),
        text: mine.some((insert) => insert.text !== "") ? text : null,
    };
}

/**
 * Whether the conversation in the session's place is PiP's (as a board): as its view says, which comes before PiP's id
 * may, after a reload, or as PiP's id says.
 */
export const showsPip = (state = store.state) =>
    state.conversationId !== null &&
    (state.conversationId === state.pip?.id || state.view.conversation?.pip === true);

/** Reply to a passage of the conversation shown: on PiP's board, it is PiP's quote. */
export function quoteReply(text) {
    store.set((state) =>
        showsPip(state)
            ? { pipQuote: { text } }
            : { replyQuotes: [...state.replyQuotes, { text }] },
    );
}

/**
 * Take away `quote` from the box that holds it, never another one put there meanwhile: dismissed, or as a send takes it.
 * A send holds its quote while it goes, so no box shown again meanwhile offers it twice.
 */
export function dropQuote(quote) {
    if (!quote) {
        return;
    }

    if (store.state.replyQuotes.includes(quote)) {
        store.set((state) => ({ replyQuotes: state.replyQuotes.filter((each) => each !== quote) }));
    } else if (quote === store.state.pipQuote) {
        store.set({ pipQuote: null });
    }
}

/** A send to PiP that did not go gives its quote back, unless another took its place meanwhile. */
export function giveBackQuote(quote) {
    if (quote && store.state.pipQuote === null) {
        store.set({ pipQuote: quote });
    }
}

/**
 * Whether `part` of a message box (a file, the quote) is in `going`, what a send on its way holds. The rule, the same
 * in the session's box and PiP's: a send on its way locks what it sends (its words, files, and quote), which shows as
 * on its way and cannot be changed or removed, by a key, dictation, or a ×. The rest stays free: a file added
 * meanwhile, and in PiP's box, which empties as it sends, the next words.
 */
export const onItsWay = (going, part) => Boolean(part) && going?.includes(part) === true;

// Storage events only reach other tabs. Notify this tab's visible rows by id, never with draft text.
export const draftListeners = new Set();
export const draftChanged = (id) => draftListeners.forEach((listener) => listener(id));

// Per-person, per-conversation drafts survive reloads, including the automatic ones after a live edit.
export const drafts = {
    get: (id) => personStorage.get(`draft.${id ?? "home"}`) ?? "",
    set(id, text) {
        const saved = personStorage.set(`draft.${id ?? "home"}`, text || null);

        draftChanged(id);

        return saved;
    },
};
