// What the menu of a session holds: the app's own rows (`stockMenu`), and how a person's own behavior for it is read
// (`readMenu`; `behavior` of a contribution to `screen:core:sheet:session`). A behavior is a plan, as data: which rows,
// in what order, and what follows a row that worked. The app alone does what a row says (`session-actions.js`), and
// checks it again on the press. Pure, for the browser, `discover.mjs`, and Node's tests.

const HERE = "this browser";

/** Each thing a row can do, its own words, and what they say beside them. */
const INTENTS = Object.freeze({
    "open-tab": ["Open in new tab"],
    "copy-link": ["Copy link"],
    "copy-folder": ["Copy folder path"],
    rename: ["Rename"],
    fork: ["Fork"],
    "new-here": ["New session in this folder"],
    pin: ["Pin to the top", HERE],
    unpin: ["Unpin from the top", HERE],
    "pin-first": ["Move pin to top"],
    "pin-last": ["Move pin to bottom"],
    "mark-read": ["Mark read", HERE],
    "mark-unread": ["Mark unread", HERE],
    archive: ["Archive"],
    unarchive: ["Unarchive"],
});

const GROUPS_MAX = 12;
const ROWS_MAX = 32;
const TEXT_MAX = 40;
/** Rows of others: Share, the list's own selection, and what modules add to a session. */
const OPAQUE = /^(?:share|select|deselect|extension:.+)$/;
const ROW_ID = /^[a-z-]+(?::[A-Za-z0-9_-]{1,40})?$/;
/** Control characters, line breaks, and what turns or hides text. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The contract, for discovery. */
export const SESSION_BEHAVIOR = Object.freeze({
    input: Object.freeze([
        "session",
        "openSessionId",
        "canSteer",
        "canStart",
        "collab",
        "selectedCount",
        "attentionCandidates",
        "stock",
    ]),
    intents: Object.freeze(Object.keys(INTENTS)),
    after: Object.freeze({
        archive: '{ open: "home" | { sessionId } }',
        fork: '{ pin?: "end" | "top", open?: "created" | "stay" }',
        "new-here": '{ pin?: "end" | "top", open?: "created" | "stay" }',
    }),
    opaque: Object.freeze(["share", "select", "deselect", "extension:<id>"]),
    limits: Object.freeze({ groups: GROUPS_MAX, rows: ROWS_MAX, text: TEXT_MAX }),
    access: "owner",
});

/** `value`, frozen all the way down. */
export function frozen(value) {
    if (typeof value === "object" && value !== null) {
        Object.values(value).forEach(frozen);
        Object.freeze(value);
    }

    return value;
}

/**
 * Pi Pocket's own menu, for these facts: each row there is now, and no other. So it also says what a person can do here.
 * `opaque`: the ids of the rows of others, `{ share, select, extensions }`.
 */
export function stockMenu({ session, canSteer, canStart }, { share, select, extensions }) {
    const { archived, pinned, pinFirst, pinLast, released, unread } = session;
    const starts = canStart && !released;
    const does = (intent, after) => ({ id: intent, intent, ...(after && { after }) });
    const theirs = (id) => ({ id });

    return frozen(
        [
            ["Open and copy", does("open-tab"), does("copy-link"), does("copy-folder")],
            [
                "This session",
                canSteer && does("rename"),
                starts && does("fork", { open: "created" }),
                starts && does("new-here", { open: "created" }),
                share && theirs(share),
            ],
            [
                "In this browser",
                !archived && does(pinned ? "unpin" : "pin"),
                pinned && !pinFirst && does("pin-first"),
                pinned && !pinLast && does("pin-last"),
                // Unread for any reason (a mark, a finished run not seen, new chat) offers Mark read, which clears all of
                // them: rows have no hover button for it.
                !archived && does(unread ? "mark-read" : "mark-unread"),
            ],
            ["Extensions", ...extensions.map(theirs)],
            ["Session list", select && theirs(select)],
            [null, canSteer && (archived ? does("unarchive") : does("archive", { open: "home" }))],
        ]
            .map(([title, ...items]) => ({ title, items: items.filter(Boolean) }))
            .filter(({ items }) => items.length > 0),
    );
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function only(value, names, at) {
    const extra = Object.keys(value).find((name) => !names.includes(name));

    if (extra !== undefined) {
        throw new Error(`${at}: there is no ${JSON.stringify(extra)}`);
    }
}

function textOf(value, at) {
    if (
        typeof value !== "string" ||
        value.trim() === "" ||
        value.length > TEXT_MAX ||
        UNSEEN.test(value)
    ) {
        throw new Error(`${at}: give up to ${TEXT_MAX} characters on 1 line`);
    }

    return value.trim();
}

/** What follows a row that worked, checked. Undefined for a row that nothing follows. */
function afterOf(intent, given, { session, openSessionId, attentionCandidates }, at) {
    const creates = intent === "fork" || intent === "new-here";

    if (given !== undefined && !isRecord(given)) {
        throw new Error(`${at}.after is an object`);
    }

    if (intent === "archive") {
        only(given ?? {}, ["open"], `${at}.after`);
        const open = given?.open ?? "home";

        if (open !== "home") {
            if (!isRecord(open)) {
                throw new Error(`${at}.after.open is "home" or { sessionId }`);
            }

            only(open, ["sessionId"], `${at}.after.open`);

            if (!attentionCandidates.some(({ id }) => id === open.sessionId)) {
                throw new Error(`${at}.after.open: choose one of attentionCandidates`);
            }
        }

        // Only the session that is open leaves a place to fill.
        return { open: session.id === openSessionId ? open : "home" };
    }

    if (!creates) {
        if (given !== undefined) {
            throw new Error(`${at}: nothing can follow ${intent}`);
        }

        return undefined;
    }

    only(given ?? {}, ["pin", "open"], `${at}.after`);
    const { pin, open = "created" } = given ?? {};

    if (![undefined, "end", "top"].includes(pin) || !["created", "stay"].includes(open)) {
        throw new Error(`${at}.after: pin is "end" or "top", and open is "created" or "stay"`);
    }

    return { ...(pin && { pin }), open };
}

/** What a row does, in the app's own words: nothing that a behavior calls it can hide this. */
function wordsOf(intent, after) {
    const [words] = INTENTS[intent];

    if (intent === "archive") {
        return after.open === "home" ? words : `${words}, then open another session`;
    }

    const pinned = after?.pin ? `${words}, pinned` : words;

    return after?.open === "stay" ? `${pinned}, and stay here` : pinned;
}

function ownRow(given, input, at) {
    only(given, ["id", "intent", "label", "after"], at);
    const { intent, id = intent, label } = given;

    if (typeof intent !== "string" || !Object.hasOwn(INTENTS, intent)) {
        throw new Error(`${at}: intent is one of ${Object.keys(INTENTS).join(", ")}`);
    }

    // The id says what the row does, to a view that draws the rows and to who reads a report.
    if (typeof id !== "string" || !ROW_ID.test(id) || id.split(":")[0] !== intent) {
        throw new Error(`${at}: its id is "${intent}", or "${intent}:<name>"`);
    }

    const after = afterOf(intent, given.after, input, at);
    const words = wordsOf(intent, after);
    const shown = label === undefined ? words : textOf(label, `${at}.label`);

    return {
        id,
        intent,
        label: shown,
        hint: shown === words ? (INTENTS[intent][1] ?? null) : words,
        caution: intent === "archive",
        ...(after && { after }),
    };
}

/**
 * The rows that show, from a plan: the app's own (`stock`), or what a behavior gave back. Throws in words for its author.
 * A row that cannot be used now is left out, and a row of others that the plan does not name comes where it always is.
 */
export function readMenu(plan, input, stock) {
    if (typeof plan?.then === "function") {
        Promise.resolve(plan).catch(() => {});

        throw new Error("behavior returns its rows at once, not a promise");
    }

    if (!Array.isArray(plan) || plan.length > GROUPS_MAX) {
        throw new Error(`behavior returns up to ${GROUPS_MAX} groups, as { title, items }`);
    }

    let given;

    try {
        given = structuredClone(plan);
    } catch {
        throw new Error("behavior returns plain data: a row says what it does as intent");
    }

    const now = stock.flatMap(({ title, items }) => items.map((each) => ({ ...each, title })));
    const intents = new Set(now.map(({ intent }) => intent).filter(Boolean));
    const theirs = now.filter(({ intent }) => intent === undefined);
    const seen = new Set();
    let count = 0;

    const groups = given.map((group, index) => {
        const at = `groups[${index}]`;

        if (!isRecord(group) || !Array.isArray(group.items)) {
            throw new Error(`${at} is { title, items }`);
        }

        only(group, ["title", "items"], at);
        const items = [];

        for (const [place, item] of group.items.entries()) {
            const here = `${at}.items[${place}]`;

            // `condition && row` leaves these.
            if (item === false || item === null || item === undefined) {
                continue;
            }

            if (!isRecord(item) || ++count > ROWS_MAX + theirs.length) {
                throw new Error(`${here}: give up to ${ROWS_MAX} rows, each an object`);
            }

            const opaque = item.intent === undefined && OPAQUE.test(item.id);

            if (opaque) {
                only(item, ["id"], `${here}, a row of the app or of another module`);
            }

            const row = opaque ? { id: item.id } : ownRow(item, input, here);

            if (seen.has(row.id)) {
                throw new Error(`${here}: ${row.id} is there already`);
            }

            seen.add(row.id);

            if (opaque ? theirs.some(({ id }) => id === row.id) : intents.has(row.intent)) {
                items.push(row);
            }
        }

        const title = group.title ?? null;

        return { title: title === null ? null : textOf(title, `${at}.title`), items };
    });

    for (const { id, title } of theirs.filter((each) => !seen.has(each.id))) {
        const home = groups.find((group) => group.title === title);

        if (home) {
            home.items.push({ id });
        } else {
            groups.push({ title, items: [{ id }] });
        }
    }

    return frozen(groups.filter(({ items }) => items.length > 0));
}
