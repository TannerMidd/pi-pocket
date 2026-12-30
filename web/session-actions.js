// What a person does with a session: which actions there are now (`session-menu.js`, or the owner's own behavior), and what
// each does. Every control of the app for one of them comes here: the rows of a session's menu (`sheets/session.js`), and
// those that offer it directly for the open session (`openActions`): the title's menu, the launcher, and `/new`. Each
// press is taken once and looked at again. No module hears what came of it.
import { isNetworkError, NETWORK_ERROR_MESSAGE } from "./api-client.js";
import { sessionActions } from "./extension-ui.js";
import { takePress } from "./press.js";
import { behaviorSlot, screenTarget } from "./screens.js";
import { finishedUnseen } from "./seen.js";
import { frozen, readMenu, stockMenu } from "./session-menu.js";
import { atWork } from "./session-tree.js";
import {
    deselectInList,
    markRead,
    selectedInList,
    selectFromList,
    setArchived,
    visitNow,
    wantsAttention,
} from "./sessions.js";
import {
    actions,
    canSteer,
    collab,
    isUnread,
    navigate,
    notify,
    scoped,
    sessionUnread,
    setUnread,
    store,
    worktreeReleasedOf,
} from "./store.js";
import { movePin, togglePin } from "./theme.js";
import { copyText } from "./ui.js";
import { behaviorKey, readBehavior } from "./views.js";

const BEHAVIOR = behaviorSlot(screenTarget("core", "sheet", "session"));
const linkOf = (id) => `${location.origin}/s/${id}`;

export const sessionOf = (id) => store.state.sessions.find((each) => each.id === id);
const saysWhy = (error) =>
    isNetworkError(error) ? NETWORK_ERROR_MESSAGE : (error?.message ?? String(error));

const copy = (text, what) =>
    copyText(text).then(
        () => notify("info", `Copied the ${what}.`),
        () => notify("error", `Could not copy the ${what}.`),
    );

// ─── What a row does ─────────────────────────────────────────────────────────

/** A new session is on its way: one at a time, however it is made here. */
let making = false;

/** Pin a session at the end, or before the others. Says what this browser did not keep, or null. */
function pinNew(id, where) {
    try {
        togglePin(id);
    } catch {
        return "This browser could not pin it.";
    }

    try {
        if (where === "top") {
            movePin(id, false);
        }

        return null;
    } catch {
        return "It is pinned, but this browser could not move it to the top.";
    }
}

/**
 * Make a session, then what follows, once: a failure is said, never tried again. It opens only for the person who
 * pressed, where they pressed. Anyone who moved, or stays, gets the way to it in a notice. Resolves to whether it is made.
 */
async function make(create, { opened, made, failed }, { pin, open }) {
    if (making) {
        return false;
    }

    making = true;
    const from = visitNow();
    const me = store.state.me?.id;
    let id;

    try {
        ({ id } = await create());
    } catch (error) {
        notify("error", `${failed}${saysWhy(error)}`);

        return false;
    } finally {
        making = false;
    }

    if (store.state.me?.id !== me) {
        return true;
    }

    const problem = pin ? pinNew(id, pin) : null;
    const goes = open === "created" && visitNow() === from;

    if (goes) {
        navigate(id);
    }

    if (problem) {
        notify("warning", `${made} ${problem}`, goes ? undefined : () => navigate(id), "Open");
    } else if (!goes) {
        notify("info", made, () => navigate(id), "Open");
    } else if (opened) {
        notify("info", opened);
    }

    return true;
}

/** What each intent of `session-menu.js` does with a session. `after` is what the row says follows. */
const EFFECTS = {
    "open-tab": ({ id }) => window.open(linkOf(id), "_blank", "noopener"),
    "copy-link": ({ id }) => copy(linkOf(id), "link"),
    "copy-folder": ({ cwd }) => copy(cwd, "folder path"),
    rename: ({ id }) => store.set({ sheet: { type: "rename", id } }),
    fork: ({ id }, after) =>
        make(
            () => actions.forkSession(id),
            {
                opened: "Opened the fork. The original is unchanged.",
                made: "Made a fork. The original is unchanged.",
                failed: "Could not fork: ",
            },
            after,
        ),
    "new-here": ({ cwd }, after) =>
        make(() => actions.createSession(cwd), { made: "Made a new session.", failed: "" }, after),
    pin: ({ id }) => togglePin(id),
    unpin: ({ id }) => togglePin(id),
    "pin-first": ({ id }) => movePin(id, false),
    "pin-last": ({ id }) => movePin(id, true),
    "mark-read": (session) => markRead([session]),
    "mark-unread": ({ id }) => setUnread(id, true),
    archive: ({ id }, after) => setArchived([id], true, { after }),
    unarchive: ({ id }) => setArchived([id], false),
};

// ─── Which rows there are ────────────────────────────────────────────────────

/** The rows that are not the app's to change here: who else gets in, the list's selection, and what modules add. */
function othersOf({ id }, selected) {
    // People invited to one session start none, and invite nobody.
    const share = canSteer() && !scoped() && collab();

    return [
        share && {
            id: "share",
            label: "Share",
            opens: true,
            run: () => store.set({ sheet: { type: "invite", session: id } }),
        },
        ...sessionActions().map((action) => ({
            id: `extension:${action.key}`,
            label: action.label,
            hint: action.module,
            run: () => action.run([id]),
        })),
        selected > 0
            ? {
                  id: "deselect",
                  label: "Deselect all",
                  hint: `${selected} selected`,
                  run: deselectInList,
              }
            : { id: "select", label: "Select", run: () => selectFromList(id) },
    ].filter(Boolean);
}

/** What a behavior gets: no title, folder, or words of a session. */
function factsOf(session, selected) {
    const { sessions, pinned } = store.state;
    const { id } = session;
    const archived = Boolean(session.archived);
    const pins = pinned.filter((each) => sessions.some((one) => one.id === each && !one.archived));
    const unread = (each) =>
        isUnread(each.id) || finishedUnseen(each) || Boolean(collab() && sessionUnread(each));

    return {
        session: {
            id,
            archived,
            pinned: pins.includes(id),
            pinFirst: pins[0] === id,
            pinLast: pins.at(-1) === id,
            unread: unread(session),
            busy: Boolean(session.busy),
            waiting: Boolean(session.waiting),
            active: Boolean(atWork(session)),
            released: Boolean(worktreeReleasedOf(session)),
        },
        openSessionId: store.state.conversationId,
        canSteer: canSteer(),
        canStart: canSteer() && !scoped(),
        collab: Boolean(collab()),
        selectedCount: selected,
        attentionCandidates: sessions
            .filter((each) => each.id !== id && wantsAttention(each))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map((each) => ({
                id: each.id,
                waiting: Boolean(each.waiting),
                busy: Boolean(each.busy),
                unread: unread(each),
            })),
    };
}

/** The facts of a session now, the rows of others, and the app's own menu for them. `selected`: how many in the list. */
function lookAt(session, selected = selectedInList()) {
    const facts = frozen(factsOf(session, selected));
    const others = othersOf(session, selected);
    const stock = stockMenu(facts, {
        share: others.find(({ id }) => id === "share")?.id,
        select: others.find(({ id }) => id === "select" || id === "deselect")?.id,
        extensions: others.filter(({ id }) => id.startsWith("extension:")).map(({ id }) => id),
    });

    return { facts, others, stock };
}

/** The menu that shows: `{ groups, key }`, the key naming the version of the behavior that made it, or null. */
export function menuOf(session, selected) {
    const { facts, others, stock } = lookAt(session, selected);
    const own = readBehavior(BEHAVIOR, (behavior) =>
        readMenu(behavior(Object.freeze({ ...facts, stock })), facts, stock),
    );
    const byId = new Map(others.map((each) => [each.id, each]));

    return {
        key: own?.key ?? null,
        groups: (own?.value ?? readMenu(stock, facts, stock)).map(({ title, items }) => ({
            title,
            items: items.map((each) => byId.get(each.id) ?? each),
        })),
    };
}

/**
 * Do what a row says that showed, for one press that was taken. It looks at everything again: whether what the person
 * pressed still `stands`, the person, the version that made the row, the session, and whether the app has that row for it
 * now. `leave` closes what the row is in. Gives what the row gives, or false when it did nothing.
 */
export function dispatch(row, id, { me, key, stands, leave }) {
    const { state } = store;
    const session = sessionOf(id);

    if (
        !session ||
        !stands() ||
        state.auth ||
        state.launcher ||
        state.me?.id !== me ||
        behaviorKey(BEHAVIOR) !== key
    ) {
        return false;
    }

    const { others, stock } = lookAt(session);
    const other = row.intent ? null : others.find((each) => each.id === row.id);

    if (row.intent) {
        const there = stock.some(({ items }) => items.some(({ intent }) => intent === row.intent));

        // On its way to the archive or back already.
        if (!there || (row.intent === "archive" && state.moving[id] !== undefined)) {
            return false;
        }
    } else if (!other) {
        return false;
    }

    if (row.intent !== "rename" && !other?.opens) {
        leave?.();
    }

    return other ? other.run() : EFFECTS[row.intent](session, row.after);
}

// ─── The same, from a control outside the menu ───────────────────────────────

const sameRow = (a, b) =>
    a.label === b.label && a.hint === b.hint && JSON.stringify(a.after) === JSON.stringify(b.after);

/**
 * The actions of the open session, for a control that offers one directly. Gives a function from an intent to what it is
 * now, or null when the open conversation has no such row in its menu: then the control does what it does without this.
 * `{ intent, label, hint, changed, run }`: `changed` when the owner's behavior says something else than the app, whose
 * words `hint` then has. A behavior with more rows of an intent gives the one with its plain id, else the first. One that
 * leaves an intent out only moves it out of the menu: the control keeps the app's own. `run(event)` wants the press.
 */
export function openActions({ stands = () => true, leave } = {}) {
    const { conversationId: id, me, view } = store.state;
    const session = view.conversation?.id === id && sessionOf(id);

    if (!session) {
        return () => null;
    }

    // No list opened these, so none of its selection counts.
    const { facts, stock } = lookAt(session, 0);
    const usual = readMenu(stock, facts, stock).flatMap(({ items }) => items);
    const { groups, key } = menuOf(session, 0);
    const rows = groups.flatMap(({ items }) => items);

    const shown = {
        me: me?.id,
        key,
        leave,
        stands: () =>
            store.state.conversationId === id &&
            store.state.view.conversation?.id === id &&
            stands(),
    };

    return (intent) => {
        const own = usual.find((each) => each.intent === intent);

        if (!own) {
            return null;
        }

        const row =
            rows.find((each) => each.intent && each.id === intent) ??
            rows.find((each) => each.intent === intent) ??
            own;

        return {
            intent,
            label: row.label,
            hint: row.hint,
            changed: !sameRow(row, own),
            run: (event) => (takePress(event) ? dispatch(row, id, shown) : false),
        };
    };
}
