// The message box's drafts kept in the person's storage: long pastes as placeholders, Reply's quotes and quote strips,
// and uploaded files; and the sends on their way, each with its request id, and the queued messages taken back. The
// message box (composer.js) reads and writes them.
import { draftChanged } from "./composer-state.js";
import { personStorage } from "./person-storage.js";
import { drafts, notify, store, uid } from "./store.js";
import { fingerprint } from "./text-hash.js";
import { fileUrl } from "./ui.js";

/** Pasted text this long goes into the box as a placeholder; the message goes out with the text in its place. */
export const PASTE_LINES = 20;
export const PASTE_CHARS = 2000;
/** A paste's placeholder, exactly as `pasteLabel` writes it: a looser match would take in the person's own words. */
export const PASTED = /\[Pasted text #(\d+) · \d+ (?:lines|characters)\]/g;

/** The placeholder of paste number `n`, which holds `value`. */
export function pasteLabel(n, value) {
    const lines = value.replace(/\n$/, "").split("\n").length;

    return `[Pasted text #${n} · ${lines > 1 ? `${lines} lines` : `${value.length} characters`}]`;
}

/** The whole placeholders in `text` of the pastes the box keeps, in order: each `{ start, end, n }`. */
export function pasteTokens(text, pastes) {
    return [...text.matchAll(PASTED)]
        .filter((match) => pastes[match[1]] !== undefined)
        .map((match) => ({ start: match.index, end: match.index + match[0].length, n: match[1] }));
}

/**
 * The pastes whose placeholder an edit broke (an input method's, or a phone keyboard's, which the box cannot hold back):
 * a part of it is in `text`, not the whole. Each `{ n, from, to }`, `from`..`to` being what is left of it.
 */
export function brokenPastes(text, pastes) {
    const whole = pasteTokens(text, pastes);
    const broken = [];

    for (const match of text.matchAll(/Pasted text #(\d+)/g)) {
        const n = match[1];

        if (
            pastes[n] === undefined ||
            whole.some((token) => match.index >= token.start && match.index < token.end) ||
            broken.some((each) => each.n === n)
        ) {
            continue;
        }

        const from = text[match.index - 1] === "[" ? match.index - 1 : match.index;
        const label = pasteLabel(n, pastes[n]).slice(from === match.index ? 1 : 0);
        let to = from;

        while (to - from < label.length && text[to] === label[to - from]) {
            to += 1;
        }

        // The rest of the label after a change in its middle, up to its "]".
        const close = text.indexOf("]", to);

        if (
            close !== -1 &&
            close - from <= label.length + 2 &&
            !text.slice(to, close).includes("\n")
        ) {
            to = close + 1;
        }

        broken.push({ n, from, to });
    }

    return broken;
}

const pasteKey = (id) => `pastes.${id ?? "home"}`;

/** Each conversation's pastes by number, kept with its draft so a reload keeps them. */
export function loadPastes(id) {
    try {
        return JSON.parse(personStorage.get(pasteKey(id)) ?? "{}");
    } catch {
        return {};
    }
}

/** A list of strings kept in the person's storage under `key`: none when it is missing or not one. */
function loadList(key) {
    try {
        const list = JSON.parse(personStorage.get(key) ?? "[]");

        return Array.isArray(list) ? list.filter((each) => typeof each === "string") : [];
    } catch {
        return [];
    }
}

function saveList(key, list) {
    personStorage.set(key, list.length === 0 ? null : JSON.stringify(list));
}

/**
 * Each conversation's quotes that Reply put in its box, where each one is in the draft (`{ start, end, text }`): kept
 * with it, so that a reload still draws them and keeps each one a piece. A quote typed by hand is plain text.
 */
export function loadPieces(id) {
    try {
        const list = JSON.parse(personStorage.get(`quotes.${id ?? "home"}`) ?? "[]");

        return Array.isArray(list)
            ? list.filter(
                  (each) =>
                      Number.isInteger(each?.start) &&
                      Number.isInteger(each?.end) &&
                      typeof each?.text === "string",
              )
            : [];
    } catch {
        return [];
    }
}

export const savePieces = (id, pieces) =>
    personStorage.set(
        `quotes.${id ?? "home"}`,
        pieces.length === 0 ? null : JSON.stringify(pieces),
    );
/**
 * Each conversation's passages that Reply put in strips over its box (Appearance → Quotes in the message box →
 * Separate), in order: kept with its draft, so that a reload keeps them. They go first in the next message.
 */
export const loadStrips = (id) => loadList(`quoteStrips.${id ?? "home"}`);

export function saveStrips(id, strips) {
    saveList(`quoteStrips.${id ?? "home"}`, strips);
    draftChanged(id);
}

const attachedKey = (id) => `attached.${id ?? "home"}`;
let attachmentsStopped = false;

addEventListener("pocket:signedOut", () => {
    attachmentsStopped = true;
});

/**
 * Each conversation's uploaded files, kept with its draft: the browser drops a tab in the background, or reloads it after
 * an update, and the files must still be there. A file still uploading is not kept: its upload ends with the page.
 */
export function loadAttached(id) {
    if (attachmentsStopped || !store.state.me?.id) {
        return [];
    }

    try {
        const list = JSON.parse(personStorage.get(attachedKey(id)) ?? "[]");

        return list.map(chipOf);
    } catch {
        return [];
    }
}

/** The box's chip of a file uploaded before. */
export const chipOf = (attachment) => ({
    key: uid(),
    name: attachment.name,
    size: attachment.size,
    state: "done",
    preview: /^image\/(?!heic|heif)/.test(attachment.mime ?? "") ? fileUrl(attachment.path) : null,
    attachment,
});

export function saveAttached(id, files) {
    if (attachmentsStopped || !store.state.me?.id) {
        return;
    }

    const list = files.filter((file) => file.state === "done").map((file) => file.attachment);

    personStorage.set(attachedKey(id), list.length === 0 ? null : JSON.stringify(list));
    draftChanged(id);
}

export function savePastes(id, pastes) {
    const saved = personStorage.set(
        pasteKey(id),
        Object.keys(pastes).length === 0 ? null : JSON.stringify(pastes),
    );

    if (!saved) {
        notify("warning", "This browser has no room to keep the paste after a reload.");
    }
}

/** The message with each paste's placeholder replaced by what was pasted. */
export const expandPastes = (text, pastes) =>
    text.replace(PASTED, (whole, n) => pastes[n] ?? whole);

/**
 * Each conversation's message (or command) on its way, by its id: `{ text, strips, files }`, the box's words (its
 * quotes in them), the passages of its quote strips, and the paths of the files that go. It lives here, not in the box: a box shown again meanwhile (another route, Alt+A
 * twice) holds it as on its way, and cannot send it twice. Its words and files stay in the draft until it went, and
 * meanwhile its words are all the draft holds: what comes for the box (an insert, a queued message taken back) waits
 * until it ended, so what leaves the draft once it went is only what went.
 */
export const onTheWay = new Map();
/** The boxes shown, each told when a message from its conversation went. */
export const sentListeners = new Set();
/** The queued messages whose Edit is under way: a second tap meanwhile does nothing. */
export const takingBack = new Set();
/** How many queued messages were taken back (`keepBack`): a box looks for one when it grows. */
export let takenBack = 0;
/** The request ids of the sends that ended in this page (`endSend`). */
export const ended = new Set();

export const requestKey = (id) => `sendRequest.${id}`;
export const backKey = (id) => `takenBack.${id}`;

/** The queued messages of conversation `id` taken back that no box took yet, oldest first. */
export function keptBack(id) {
    try {
        const list = JSON.parse(personStorage.get(backKey(id)) ?? "[]");

        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

/**
 * Keep `back`, a queued message of conversation `id` taken back (`{ text, attachments }`), in the
 * person's storage until a box of `id` with no send on its way takes it: the box that asked can
 * go meanwhile (another route, a session switch), or the page reload. Taken back during a send
 * (`after`, its request id), it waits until that send ended: in this page, or elsewhere (another
 * tab, before a reload) once its request id is gone. Before, the words of the box may go again.
 */
export function keepBack(id, back) {
    const after = onTheWay.get(id)?.requestId ?? null;
    const kept = { text: back.text, attachments: back.attachments, after };

    personStorage.set(backKey(id), JSON.stringify([...keptBack(id), kept]));
    takenBack += 1;
    store.set({});
}

/** The request id kept for conversation `id`, `{ what, requestId }`, or null. */
export function keptRequest(id) {
    try {
        const kept = JSON.parse(personStorage.get(requestKey(id)) ?? "null");

        return typeof kept?.requestId === "string" ? kept : null;
    } catch {
        // A damaged value is no request id: a new one replaces it.
        return null;
    }
}

/**
 * The request id of `message` (what goes: its kind, words, and files) from conversation `id`.
 * It is kept with the draft in the person's storage until the send went (`endSend`), or the
 * person changes the words (`edit`). Sent again before, from a box shown again or after a
 * reload, it goes with the same id, and the server gives back its first send instead of a
 * second; a refusal stored nothing, so the same id goes as new.
 */
function requestFor(id, message) {
    const what = fingerprint(JSON.stringify(message));
    const kept = keptRequest(id);

    if (kept?.what === what) {
        return kept.requestId;
    }

    const requestId = uid();

    personStorage.set(requestKey(id), JSON.stringify({ what, requestId }));

    return requestId;
}

/**
 * Start a send of `record` from conversation `id`'s box, with the request id of `message` (`record.requestId`; none for
 * a command that runs in the browser); null while one is on its way from there.
 */
export function beginSend(id, record, message) {
    if (onTheWay.has(id)) {
        return null;
    }

    record.requestId = message === null ? undefined : requestFor(id, message);
    onTheWay.set(id, record);
    store.set({});

    return record;
}

/**
 * The send of `record` from `id` ended. Once it went, its words, pastes, and files leave the draft, and what was put in
 * meanwhile stays; if it did not go, the words and files are still there.
 */
export function endSend(id, record, went) {
    onTheWay.delete(id);
    ended.add(record.requestId);

    // It went: its request id is done with.
    if (went && keptRequest(id)?.requestId === record.requestId) {
        personStorage.set(requestKey(id), null);
    }

    if (went) {
        // The draft held only what went, unless another tab wrote it since: that stays.
        if (drafts.get(id) === record.text) {
            drafts.set(id, "");
            savePastes(id, {});
        }

        // Its quote strips leave too; one put there meanwhile stays.
        const strips = loadStrips(id);
        const sentStrips = record.strips ?? [];

        if (sentStrips.every((strip, index) => strips[index] === strip)) {
            saveStrips(id, strips.slice(sentStrips.length));
        }

        saveAttached(
            id,
            loadAttached(id).filter((file) => !record.files.includes(file.attachment.path)),
        );
        sentListeners.forEach((listener) => listener(id, record));
    }

    store.set({});
}
