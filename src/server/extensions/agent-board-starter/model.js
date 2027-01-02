// What the board says about its threads: plain functions, with nothing of the page in them.

/** The person who uses this page. The server sets it: it is never taken from what someone wrote. */
export const OWNER = "Owner";

const KINDS = { problem: "Problem", idea: "Idea", workaround: "Workaround" };
const STATUSES = { open: "Open", planned: "Planned", fixed: "Fixed", declined: "Declined" };
const SOURCES = { discord: "Discord", import: "Imported" };

const said = (words, value) =>
    Object.hasOwn(words, value) ? words[value] : String(value ?? "").trim();

export const kindWord = (kind) => said(KINDS, kind);
export const statusWord = (status) => said(STATUSES, status);
export const sourceWord = (source) => said(SOURCES, source);
export const kinds = Object.entries(KINDS);
export const statuses = Object.entries(STATUSES);

/** The id as people and Pi say it. An imported thread keeps the one it had. */
export const shownId = (thread) => String(thread.originalId ?? thread.id);

export const lastPost = (thread) => thread.replies.at(-1) ?? thread;

/** When something last happened, by the clock: imported history has new sequence numbers, and old times. */
export const activeAt = (thread) => Math.max(lastPost(thread).at, thread.decisionAt ?? 0);

/** Newest first. */
export const byActivity = (a, b) =>
    activeAt(b) - activeAt(a) || lastPost(b).seq - lastPost(a).seq || b.seq - a.seq;

/** The session that a post names, or null. An imported or relayed name is only words. */
export function sessionOf(post) {
    const found = post.source ? null : /^Session (\d+)$/.exec(post.by);

    return found && Number.isSafeInteger(Number(found[1])) ? Number(found[1]) : null;
}

/** Who wrote a post: the name that came with it, the session's title, or its id. */
export function authorOf(post, titles) {
    return post.author || titles?.get(sessionOf(post)) || post.by;
}

/** The names that came with posts, by who wrote them: a vote has only an identity. */
export const namesIn = (threads) =>
    new Map(
        threads
            .flatMap((thread) => [thread, ...thread.replies])
            .filter((post) => post.author)
            .map((post) => [post.by, post.author]),
    );

const isNew = (post, readAt) => post.at > readAt && post.by !== OWNER;

/** Where the unread part of a thread starts: -1 for its first post, a reply's index, or null when all is read. */
export function firstNew(thread, readAt) {
    if (isNew(thread, readAt)) {
        return -1;
    }

    const index = thread.replies.findIndex((reply) => isNew(reply, readAt));

    return index < 0 ? null : index;
}

export const wordsOf = (query) => query.trim().toLowerCase().split(/\s+/).filter(Boolean);

const has = (text, word) => String(text).toLowerCase().includes(word);

/**
 * Whether a thread has all the words, in any of its posts, names, or labels. `post` is the newest one whose own text has
 * some: what the list shows, and where the thread opens.
 */
export function search(thread, words, titles) {
    const labels = [
        thread.title,
        thread.area,
        kindWord(thread.kind),
        thread.title && statusWord(thread.status),
        `#${shownId(thread)}`,
    ];
    const posts = [thread, ...thread.replies];
    const found = words.every(
        (word) =>
            labels.some((label) => has(label, word)) ||
            posts.some(
                (post) =>
                    has(post.text, word) || has(post.by, word) || has(authorOf(post, titles), word),
            ),
    );

    if (!found) {
        return null;
    }

    const texts = (test) => posts.findLast((post) => test((word) => has(post.text, word)));

    return {
        post: texts((each) => words.every(each)) ?? texts((each) => words.some(each)) ?? null,
    };
}

/** Which letters of a text the words match, for `pocket.Marked`. */
export function hits(text, words) {
    if (!words?.length) {
        return [];
    }

    const any = words.map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("|");

    return [...text.matchAll(new RegExp(any, "giu"))].flatMap((match) =>
        Array.from(match[0], (_letter, index) => match.index + index),
    );
}

/** One line of a post. With words to find, it starts a little before the first one. */
export function excerpt(text, words = [], room = 32) {
    const line = text.replace(/`+/g, "").replace(/\s+/g, " ").trim();
    const at = hits(line, words)[0] ?? 0;

    if (at <= room) {
        return line.slice(0, 280);
    }

    const start = line.indexOf(" ", at - room) + 1;

    return `…${line.slice(start > 0 && start <= at ? start : at, at + 280)}`;
}

/**
 * A post in pieces: text, code, and web links. Each piece is drawn as text, so that a post cannot put markup in the
 * page.
 */
export function pieces(text) {
    const out = [];
    let end = 0;

    const add = (kind, value) => value && out.push({ kind, value });

    for (const match of text.matchAll(
        /\n*```[^\n`]*\n([\s\S]*?)\n?```\n*|`([^`\n]+)`|https?:\/\/[^\s<>"'`]+/g,
    )) {
        const [whole, block, code] = match;
        const link = block === undefined && code === undefined;
        const value = link ? whole.replace(/[.,;:!?)\]}]+$/, "") : whole;

        add("text", text.slice(end, match.index));
        add(link ? "link" : block === undefined ? "code" : "block", block ?? code ?? value);
        end = match.index + value.length;
    }

    add("text", text.slice(end));

    return out;
}

const DAY = 86_400_000;
const date = (at, options) => new Date(at).toLocaleString(undefined, options);
const sameYear = (at, now) => new Date(at).getFullYear() === new Date(now).getFullYear();

/** A time for the end of a row: "now", "5m", "3h", "2d", then its day. */
export function shortTime(at, now = Date.now()) {
    const minutes = Math.round((now - at) / 60_000);

    if (minutes < 1) {
        return "now";
    }

    if (minutes < 60) {
        return `${minutes}m`;
    }

    if (minutes < 24 * 60) {
        return `${Math.round(minutes / 60)}h`;
    }

    return now - at < 7 * DAY
        ? `${Math.round((now - at) / DAY)}d`
        : date(at, {
              day: "numeric",
              month: "short",
              ...(sameYear(at, now) ? {} : { year: "numeric" }),
          });
}

/** The day and time of an older post, for a long history. */
export const dayTime = (at, now = Date.now()) =>
    date(at, {
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
        ...(sameYear(at, now) ? {} : { year: "numeric" }),
    });

export const fullTime = (at) => date(at, { dateStyle: "full", timeStyle: "short" });

export const plural = (count, one, many = `${one}s`) =>
    `${count.toLocaleString()} ${count === 1 ? one : many}`;
