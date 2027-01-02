// The call that a session waits on, in its row of a session list: Review, and the call with its answers. The app draws
// it, and sends the answer: a module that draws the list places it (`Ask` in `session-list-service.js`), and gets
// neither the call's words nor a way to answer it.
import { useLayoutEffect, useMemo, useReducer, useRef } from "preact/hooks";
import { wholeOnTile } from "./call-parts.js";
import { fromServer } from "./seen.js";
import { nameOf } from "./sheets/paths.js";
import { actions, attempt, canSteer, notify, store, viewSynced } from "./store.js";
import { openApproval } from "./transcript-approvals.js";
import { html, Icon, shortPath, timeAgo, useMinute } from "./ui.js";

const truncate = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

/** Calls answered here whose session the list still shows as waiting on them, by the call's id. */
const isAnswered = (ask, state = store.state) => Boolean(state.answeredAsks[ask?.id]);

/** A session's only call was answered from here: it needs nobody, though the list has not heard yet. */
export const answeredHere = (session, state = store.state) =>
    session.approval !== undefined &&
    session.approval.count <= 1 &&
    isAnswered(session.approval, state);

const mark = (id, answered) =>
    store.set((state) => {
        const { [id]: _, ...rest } = state.answeredAsks;

        return { answeredAsks: answered ? { ...rest, [id]: true } : rest };
    });

// The list heard of an answer once no session waits on that call.
let heard = store.state.sessions;

store.subscribe(({ sessions, answeredAsks }) => {
    if (sessions === heard) {
        return;
    }

    heard = sessions;
    const ids = Object.keys(answeredAsks);

    if (ids.length > 0) {
        const waiting = new Set(sessions.map((session) => String(session.approval?.id)));
        const kept = ids.filter((id) => waiting.has(id));

        if (kept.length < ids.length) {
            store.set({ answeredAsks: Object.fromEntries(kept.map((id) => [id, true])) });
        }
    }
});

const sessionOf = (id) => store.state.sessions.find((each) => each.id === id);

/** Answers the call that the row showed, never another. Gives whether it did, and whether the session has more. */
async function answer(id, askId, allow) {
    const ask = sessionOf(id)?.approval;

    // One answered elsewhere meanwhile is not answered for it.
    if (ask?.id !== askId) {
        notify(
            "info",
            "That call was answered elsewhere. Look at the next one before you answer it.",
        );

        return null;
    }

    if (isAnswered(ask) || !canSteer()) {
        return null;
    }

    mark(ask.id, true);

    if ((await attempt(() => actions.approve(ask.id, allow))) === undefined) {
        mark(ask.id, false);

        return null;
    }

    notify("info", `${allow ? "Allowed" : "Denied"}: ${truncate(ask.subject, 60)}`);

    return { more: ask.count > 1 };
}

// Only the standard question has a generic title. Keep custom form titles and all tool evidence.
const piQuestion = (ask) =>
    ask.form && ask.tool === "ask" && ask.subject === "Pi asks" && ask.reason?.trim();

/** The session's folder, or "" when another has the same name: a private path never tells them apart. */
function folderName(session) {
    if (!session.cwd) {
        return "";
    }

    const home = store.state.server?.home;
    const folder = nameOf(shortPath(session.cwd, home));
    const ambiguous = store.state.sessions.some(
        (other) =>
            !other.archived &&
            other.cwd &&
            other.cwd !== session.cwd &&
            nameOf(shortPath(other.cwd, home)) === folder,
    );

    return ambiguous ? "" : folder;
}

/** The same rule as on the server: a call of one's own is the owner's or another's to allow. */
function isOwnCall({ requestedBy }) {
    const { me, server } = store.state;

    return (
        server?.approvalRule === "others" &&
        me?.role !== "owner" &&
        // Nobody known to have asked is not someone else: the server leaves that one to the owner.
        (requestedBy === undefined || requestedBy === me?.id)
    );
}

/** A command that does not show whole is not allowed from here. Forms open where they wait. */
function Call({ session, ask, showFolder, onFold, onAnswer }) {
    const panel = useRef(null);
    const { me, sessions } = store.state;
    const steers = me != null && canSteer();
    const answering = isAnswered(ask);
    const ownCall = isOwnCall(ask);
    const folder = useMemo(
        () => showFolder && folderName(session),
        [showFolder, session, sessions],
    );

    useMinute();

    const inTranscript = () =>
        !store.state.board &&
        !store.state.page &&
        viewSynced(ask.conversationId) &&
        store.state.view.approvals?.some((each) => each.id === ask.id);

    const fold = () => {
        if (panel.current?.contains(document.activeElement)) {
            panel.current.parentElement
                .querySelector("[data-review]")
                ?.focus({ preventScroll: true });
        }

        onFold();
    };

    // Open or the session title can lead to the card. Keep Review until that same call arrives,
    // and let the person open Review again while the card is already there.
    useLayoutEffect(() => {
        let shown = inTranscript();

        return store.subscribe(() => {
            const previous = shown;

            shown = inTranscript();

            if (!previous && shown) {
                fold();
            }
        });
    }, [ask.id, ask.conversationId]);

    const open = (event) => {
        const alreadyHere = inTranscript();

        openApproval(ask, event);

        if (alreadyHere) {
            fold();
        }
    };

    const whole = wholeOnTile(ask);
    const ago = timeAgo(fromServer(ask.at));
    const question = piQuestion(ask);
    const restriction =
        ask.form && ask.requestedBy && ask.requestedBy !== me?.id
            ? "You can decline, but not answer."
            : !ask.form && ownCall
              ? "You can deny, but not allow."
              : "";
    const tooLong =
        ask.form || ask.customization || whole
            ? ""
            : `${ask.reason ? " · " : ""}too long to allow from here`;

    return html`<div class="need-ask" data-part="session-ask" ref=${panel}>
        ${
            !question &&
            html`<div
                class=${`need-command ${whole ? "" : "long"}`}
                data-part="session-ask-command"
                title=${ask.subject}
            >
                <code>
                    <span class="need-tool"><${Icon} name="shield" size=${11} />${ask.tool}</span>
                    ${ask.subject}
                </code>
            </div>`
        }
        <div
            class=${question ? "need-question" : "need-why"}
            data-part="session-ask-reason"
            title=${question ? ask.subject : undefined}
        >${ask.reason}${tooLong}</div>
        ${steers && restriction && html`<div class="need-why">${restriction}</div>`}
        <div class="need-foot">
            <span class="need-context">
                ${
                    folder &&
                    html`<span class="need-project" title=${`Session folder: ${folder}`}>
                        <${Icon} name="folder" size=${12} />${folder}
                    </span>`
                }
                <span class="need-age">
                    ${ago === "now" ? "just now" : `${ago} ago`}
                </span>
                ${ask.count > 1 && html`<span>+${ask.count - 1} more</span>`}
                ${
                    !steers &&
                    html`<span>${me == null ? "Checking access…" : "Read-only for you"}</span>`
                }
            </span>
            ${
                steers &&
                !ask.form &&
                html`<button
                    class="need-button"
                    data-part="session-deny"
                    disabled=${answering}
                    onClick=${() => onAnswer(ask.id, false)}
                >
                    Deny
                </button>`
            }
            ${
                steers &&
                ask.form &&
                html`<button
                    class="need-button"
                    data-part="session-decline"
                    title="Decline it from here; answer it where it waits"
                    disabled=${answering}
                    onClick=${() => onAnswer(ask.id, false)}
                >
                    Decline
                </button>`
            }
            ${
                steers && !ask.form && !ask.customization && whole && !ownCall
                    ? html`<button
                          class="need-button primary"
                          data-part="session-allow"
                          disabled=${answering}
                          onClick=${() => onAnswer(ask.id, true)}
                      >
                          Allow
                      </button>`
                    : html`<button
                          class="need-button primary"
                          data-part="session-ask-open"
                          title=${ask.form ? "See the question" : "See the whole call where it waits"}
                          onClick=${open}
                      >
                          Open
                      </button>`
            }
        </div>
    </div>`;
}

/** What a waiting call reads of the store: drawn again on its own when one of these changes. */
const reads = (id) => {
    const { me, server, answeredAsks } = store.state;
    const session = sessionOf(id);

    return [session, me, server, isAnswered(session?.approval), answeredAsks];
};

/**
 * Review on a row, and while `open` the call under it. `onToggle` hears a tap on Review (and when the call shows in the
 * conversation instead), `onAnswered({ more })` that this person answered it: `more` when another waits behind it.
 */
export function SessionAsk({ id, open = false, showFolder = true, onToggle, onAnswered }) {
    const [, again] = useReducer((count) => count + 1, 0);
    const shown = useRef(null);

    shown.current = reads(id);
    useLayoutEffect(
        () =>
            store.subscribe(() => {
                if (reads(id).some((value, at) => !Object.is(value, shown.current[at]))) {
                    again();
                }
            }),
        [id],
    );

    const [session] = shown.current;
    const ask = session?.approval;

    if (!session?.waiting || !ask) {
        return null;
    }

    const label = store.state.me != null && canSteer() ? "Review" : "View";
    const about = piQuestion(ask) ? ask.subject : `${ask.tool} · ${ask.subject}`;

    const onAnswer = async (askId, allow) => {
        const answered = await answer(id, askId, allow);

        if (answered) {
            onAnswered?.(answered);
        }
    };

    return html`<span class="session-quick" data-part="session-quick">
            <button
                class="quick-pill attn"
                data-part="session-review"
                data-review=${id}
                title=${about}
                aria-label=${`${label}: ${session.title ?? "New session"}`}
                aria-expanded=${open}
                onClick=${() => onToggle?.()}
            >
                ${label}
            </button>
        </span>
        ${
            open &&
            html`<${Call}
                session=${session}
                ask=${ask}
                showFolder=${showFolder}
                onFold=${() => onToggle?.()}
                onAnswer=${onAnswer}
            />`
        }`;
}
