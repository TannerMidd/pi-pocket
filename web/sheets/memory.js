// Memory: the lessons Pi keeps, for this session's project, for everywhere, and for this session alone. The app fetches
// and saves them, and draws those that wait for a decision (`Waiting`, `LessonCall`). The sheet is a view
// (`core:memory`): the memory module's own is `src/server/extensions/memory/sheet.js`.
import { useEffect, useRef, useState } from "preact/hooks";
import { provideCore } from "../points.js";
import { featureOn } from "../store-state.js";
import {
    api,
    attempt,
    canSteer,
    closeSheet,
    navigate,
    notify,
    openSheet,
    store,
} from "../store.js";
import { prefs, setPrefs } from "../theme.js";
import { focusLost, html, Loader, Sheet, timeAgo } from "../ui.js";
import { renderView, viewData } from "../views.js";

/** Memory needs its extension, and a conversation to say which project: `id`, or the one open. */
export const memoryAvailable = (id) =>
    (id ?? store.state.conversationId) !== null && featureOn("memory");

const path = (id, rest = "", pendingOnly = false) =>
    `c/${id}/memory${rest}${pendingOnly ? "?pending=all" : ""}`;

/** The lessons last fetched, keyed by person, conversation, and view: the menu can show its hint while asking again. */
let last = null;
/**
 * The fetch under way for each conversation, `{ rev, promise }`: the sheet, the menu, and each memory call ask once
 * together, PiP's calls and the open session's too.
 */
const asking = new Map();

function fetchLessons(id, rev, key, pendingOnly) {
    const fetching = asking.get(key);

    if (fetching?.rev === rev) {
        return fetching.promise;
    }

    const asked = { rev, promise: api(path(id, "", pendingOnly)) };

    asking.set(key, asked);
    // A fetch that failed is not kept: the next one asks again.
    asked.promise.catch(() => {
        if (asking.get(key) === asked) {
            asking.delete(key);
        }
    });

    return asked.promise;
}

/** Whose lessons, and which: another person's or session's are never shown for these. */
const keyOf = (id, pendingOnly) => {
    const { me } = store.state;

    return `${me?.id}:${me?.role}:${id}:${pendingOnly ? "pending" : "applying"}`;
};

/** What a fetch is good for: the lessons, the connection, the feature, or this person's role changed since. */
const revision = (state) =>
    `${state.memoryRev ?? 0}:${state.streamId ?? ""}:${featureOn("memory")}:${state.me?.role ?? ""}`;

/**
 * The lessons that apply in conversation `id` (the one open when absent), fetched when it shows and again whenever
 * they change on the server, together with load failure and retry state.
 */
function useMemoryState(conversationId, pendingOnly = false) {
    const id = conversationId ?? store.state.conversationId;
    const { me } = store.state;
    const key = keyOf(id, pendingOnly);
    // Followed here, not read from the render: a call's card in the conversation is not drawn again on every change.
    const [rev, setRev] = useState(() => revision(store.state));

    useEffect(() => {
        const stop = store.subscribe((state) => setRev(revision(state)));

        // A change between the first draw and this effect told no one: read the state once more.
        setRev(revision(store.state));

        return stop;
    }, []);
    const on = memoryAvailable(id) && (!pendingOnly || me?.role === "owner");
    const [data, setData] = useState(last?.key === key ? last : null);
    const [error, setError] = useState(null);
    // The server said no: who may read lessons is the app's to say.
    const [refused, setRefused] = useState(false);
    // Asked again a few times when a fetch fails (a dropped connection, a restart), rather than loading for ever.
    const [retry, setRetry] = useState(0);
    const [attemptId, setAttemptId] = useState(0);

    const reload = () => {
        setError(null);
        setRetry(0);
        setAttemptId((count) => count + 1);
    };

    useEffect(() => {
        let live = true;
        let timer;

        if (!on) {
            return undefined;
        }

        setError(null);
        fetchLessons(id, `${rev}:${attemptId}`, key, pendingOnly).then(
            (fetched) => {
                if (live) {
                    // An older running server ignores the new query: never label its scoped view as an all-project queue.
                    last = {
                        key,
                        data:
                            pendingOnly && fetched.pendingAll !== true
                                ? { restartRequired: true }
                                : fetched,
                    };
                    setData(last);
                    setError(null);
                }
            },
            (failure) => {
                if (!live) {
                    return;
                }

                if (failure?.status === undefined && retry < 3) {
                    timer = setTimeout(() => setRetry(retry + 1), 2000 * (retry + 1));
                } else {
                    setRefused(failure?.status >= 400 && failure.status < 500);
                    setError(failure?.message || "Could not load memories.");
                }
            },
        );

        return () => {
            live = false;
            clearTimeout(timer);
        };
    }, [key, rev, on, retry, attemptId]);

    return {
        data: !on ? null : data?.key === key ? data.data : last?.key === key ? last.data : null,
        error: !on ? null : error,
        refused: on && error !== null && refused,
        reload,
    };
}

/**
 * The lessons that apply in conversation `id` (the one open when absent), fetched when it shows and again whenever
 * they change on the server.
 */
export function useMemory(conversationId, pendingOnly = false) {
    return useMemoryState(conversationId, pendingOnly).data;
}

/** Fetch again after a write here, without waiting for the server's word. */
function refresh() {
    store.set((state) => ({ memoryRev: (state.memoryRev ?? 0) + 1 }));
}

/** How many lessons apply here, everywhere, and in this session, in words; for the owner, how many wait. */
function memoryHint(data) {
    if (!data) {
        return "";
    }

    const live = data.lessons.filter((lesson) => !lesson.pending);
    const count = (scope) => live.filter((lesson) => lesson.scope === scope).length;
    const session = count("session");
    const waiting = data.owner
        ? data.lessons.filter((lesson) => lesson.pending || lesson.proposal).length
        : 0;
    const parts = [
        data.project ? `${count("project")} here` : null,
        `${count("everywhere")} everywhere`,
        session > 0 ? `${session} this session` : null,
        waiting > 0 ? `${waiting} to approve` : null,
    ];

    return parts.filter(Boolean).join(" · ");
}

/** The last fetch for a module's controls, of the lessons that apply here and of the owner's whole queue. */
const kept = { applying: null, pending: null };

/**
 * The lessons as they are now, for what is drawn outside this file's components: it fetches once for each change, also
 * when that fails, and the app draws again after. Null until they are known.
 */
function current(id, pendingOnly) {
    const kind = pendingOnly ? "pending" : "applying";
    const key = keyOf(id, pendingOnly);
    const rev = revision(store.state);
    const before = kept[kind];

    if (before?.key !== key || before.rev !== rev) {
        const asked = { key, rev, data: before?.key === key ? before.data : null };

        kept[kind] = asked;
        fetchLessons(id, rev, key, pendingOnly).then(
            (data) => {
                if (kept[kind] === asked) {
                    asked.data = data;
                    store.set({});
                }
            },
            () => {},
        );
    }

    return kept[kind].data;
}

/** The owner's queue across every project and session: how many wait, or that an older server cannot list them. */
function queue(id) {
    if (!memoryAvailable(id) || store.state.me?.role !== "owner") {
        return null;
    }

    const data = current(id, true);

    if (!data) {
        return null;
    }

    return data.pendingAll === true
        ? { count: data.lessons.length, restart: false }
        : { count: 0, restart: true };
}

const canRemember = () => memoryAvailable() && canSteer();

/** A message as the start of a lesson. */
function lessonFrom(text) {
    const flat = text.replace(/\s+/g, " ").trim();

    return flat.length > 300 ? `${flat.slice(0, 299)}…` : flat;
}

// What a module's own controls for memory use (`pocket.use("core:memory")`). The server checks each call.
provideCore(
    "memory",
    Object.freeze({
        /** Memory is on, and a session is open. */
        available: () => memoryAvailable(),
        /** How many lessons apply here, in words, such as "2 here · 1 everywhere": "" until they are known. */
        hint: () =>
            memoryAvailable() ? memoryHint(current(store.state.conversationId, false)) : "",
        /** Open the sheet of lessons, with `draft` as the start of a new one: one line, cut to a lesson's length. */
        open(draft) {
            if (memoryAvailable()) {
                openSheet({
                    type: "memory",
                    ...(typeof draft === "string" && { draft: lessonFrom(draft) }),
                });
            }
        },
        /** This person can save a lesson here. It may have to wait for the owner. */
        canRemember,
        /**
         * What waits for the owner across every project and session: `count`, and `restart` when the server must restart
         * to list it. Null for everyone else, and until it is known. `id` is PiP's conversation: the server answers
         * only for the owner's own.
         */
        queue: (id = store.state.conversationId) => queue(id),
        /** Open the sheet of what waits for the owner. */
        review(id = store.state.conversationId) {
            if (queue(id) !== null) {
                openSheet({ type: "memory", conversationId: id, pendingOnly: true });
            }
        },
        /** Save a lesson for this project, as its person wrote it. Says whether it waits for the owner. */
        async remember(text) {
            if (!canRemember()) {
                throw new Error("You cannot save a lesson here.");
            }

            const { pending } = await remember(String(text));

            return { pending: pending === true };
        },
        /** How this browser shows a lesson that waits, in activity that is folded: `"card"` or `"badge"`. */
        folded: () => (prefs().foldedLessons === "badge" ? "badge" : "card"),
        setFolded(as) {
            if (as === "card" || as === "badge") {
                setPrefs({ foldedLessons: as });
            }
        },
    }),
);

/**
 * In safe mode, the owner's review queue across every project: PiP's strip, in its
 * floating panel and above its box as a board. It shows only while something waits for approval (or the server must
 * restart to list them): with none, nothing. `before` runs ahead of the sheet opening (the panel closes first).
 */
export function PendingMemories({ id, before }) {
    const data = useMemory(id, true);
    const count = data?.pendingAll === true ? data.lessons.length : 0;

    if (!data?.restartRequired && count === 0) {
        return null;
    }

    const hint = data.restartRequired ? "Restart required" : `${count} pending`;

    return html`<div class="pip-memory">
        <button
            type="button"
            class="button small ghost"
            aria-label="Pending memories"
            aria-describedby="pip-memory-count"
            onClick=${() => {
                before?.();
                openSheet({ type: "memory", conversationId: id, pendingOnly: true });
            }}
        >
            <span>Pending memories</span>
            <span
                id="pip-memory-count"
                class=${`pip-memory-count ${count > 0 ? "waiting" : ""}`}
                aria-live="polite"
                aria-atomic="true"
            >
                ${hint}
            </span>
        </button>
    </div>`;
}

/** Save a lesson by hand: for this project, everywhere, or this session. */
export async function remember(text, scope = "project", conversationId) {
    const id = conversationId ?? store.state.conversationId;
    const lesson = await api(path(id), { text, scope });

    refresh();

    return lesson;
}

/** What the owner saw waiting, sent with Approve: the server approves only if it still waits. */
function approval(lesson) {
    if (lesson.pending) {
        return { text: lesson.text };
    }

    return lesson.proposal?.forget ? { forget: true } : { text: lesson.proposal?.text };
}

const proposer = (proposal) => (proposal.byPi ? "Pi" : proposal.mine ? "You" : proposal.byName);

const proposes = (proposal) => {
    const verb = proposal.byPi || !proposal.mine ? "proposes" : "propose";

    return proposal.forget ? `${verb} forgetting it.` : `${verb}:`;
};

const forgetsOnApprove = (lesson) => !lesson.pending && lesson.proposal?.forget === true;

/** Where a lesson applies, said where it waits: everywhere's reach every session and PiP. */
const reach = (lesson) =>
    lesson.scope === "everywhere"
        ? "all sessions & PiP"
        : lesson.scope === "session"
          ? (lesson.projectName ?? "this session only")
          : (lesson.projectName ?? "this project");

/**
 * The scopes the sheet offers here, `[scope, label, short label for a phone]`: a project's when the session has one
 * (PiP has none), and the session's own when the server keeps them (an older one has no `limits.session`).
 */
function scopesOf(data) {
    return [
        data.project ? ["project", "This project", "Project"] : null,
        ["everywhere", "Everywhere"],
        data.limits.session !== undefined
            ? data.project
                ? ["session", "This session", "Session"]
                : ["session", "PiP only"]
            : null,
    ].filter(Boolean);
}

/** Change a lesson, and fetch them again either way: after a refusal (it changed since), the sheet shows what waits now. */
async function change(id, lessonId, rest = "", body = {}, pendingOnly = false) {
    try {
        await api(path(id, `/${encodeURIComponent(lessonId)}${rest}`, pendingOnly), body);
    } finally {
        refresh();
    }
}

/** Who saved a lesson: "Pi", "you", or a name, and for whom when Pi saved it for someone else. */
function authorOf(lesson) {
    const mine = lesson.by === store.state.me?.id;

    return {
        by: lesson.byPi ? "Pi" : mine ? "you" : lesson.byName,
        forWhom: lesson.byPi && !mine ? lesson.byName : null,
    };
}

/** The buttons that decide on a lesson that waits for the owner: what Approve sends is what is on screen. */
function Decide({ lesson, act }) {
    const forgets = forgetsOnApprove(lesson);

    return html`<button
            class=${`button small ${forgets ? "danger" : "primary"}`}
            aria-label=${forgets ? "Approve: forget this lesson" : undefined}
            onClick=${() =>
                act(
                    "/approve",
                    approval(lesson),
                    forgets
                        ? "Forgotten: Pi no longer goes by it."
                        : "Approved: Pi goes by it from its next message.",
                )}
        >
            Approve
        </button>
        <button class="button small ghost" onClick=${() => act("/discard", {}, "Discarded.")}>
            Discard
        </button>`;
}

/**
 * A lesson that waits for the owner, whole: its words, what would change, who asks, and the decision. The owner can
 * also give it other words here, or forget it.
 */
function Waiting({ lesson, id, pendingOnly, maxLength }) {
    const [draft, setDraft] = useState(null);
    const [forgetting, setForgetting] = useState(false);
    const root = useRef(null);
    const wasEditing = useRef(false);
    const editing = draft !== null;
    const { by, forWhom } = authorOf(lesson);
    const { proposal } = lesson;

    useEffect(() => {
        if (editing) {
            root.current?.querySelector("textarea")?.focus({ preventScroll: true });
        } else if (wasEditing.current && focusLost()) {
            root.current?.querySelector("[data-edit]")?.focus({ preventScroll: true });
        }

        wasEditing.current = editing;
    }, [editing]);

    const act = (rest, body, done) =>
        attempt(async () => {
            await change(id, lesson.id, rest, body, pendingOnly);
            setDraft(null);
            setForgetting(false);

            if (rest === "/approve") {
                notify("info", done);
            }
        });

    if (editing) {
        return html`<div
            class="lesson"
            ref=${root}
            onKeyDown=${(event) => {
                if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                    event.preventDefault();
                    event.stopPropagation();
                    setDraft(null);
                }
            }}
        >
            <textarea
                rows="3"
                aria-label="Edit lesson"
                maxlength=${maxLength}
                value=${draft}
                onInput=${(event) => setDraft(event.currentTarget.value)}
            ></textarea>
            <div class="row lesson-actions">
                <button class="button small ghost" onClick=${() => setDraft(null)}>Cancel</button>
                <button
                    class="button small primary"
                    disabled=${draft.trim() === ""}
                    onClick=${() => act("", { text: draft })}
                >
                    Save
                </button>
            </div>
        </div>`;
    }

    return html`<div class=${`lesson ${lesson.pending ? "pending" : ""}`} ref=${root}>
        <div class="lesson-text">${lesson.text}</div>
        ${
            proposal &&
            html`<div class="lesson-proposal">
                <span class="muted small">${proposer(proposal)} ${proposes(proposal)}</span>
                ${proposal.text && html`<div class="lesson-text">${proposal.text}</div>`}
            </div>`
        }
        <div class="lesson-foot">
            <div class="muted small lesson-source">
                <span>${by}</span>
                ${forWhom && html`<span> for ${forWhom}</span>`}
                ${
                    lesson.from &&
                    html` · <a
                            href=${`/s/${lesson.from.id}`}
                            onClick=${(event) => {
                                event.preventDefault();
                                closeSheet();
                                navigate(lesson.from.id);
                            }}
                        >
                            ${lesson.from.title}
                        </a>`
                }
                <span> · ${timeAgo(lesson.updatedAt ?? lesson.createdAt)}</span>
                <span> · for ${reach(lesson)}</span>
            </div>
            <div class="row lesson-actions">
                <${Decide} lesson=${lesson} act=${act} />
                ${
                    lesson.mine &&
                    html`<button
                        class="button small ghost"
                        data-edit
                        onClick=${() => setDraft(lesson.text)}
                    >
                        Edit
                    </button>`
                }
                ${
                    lesson.mine &&
                    !lesson.pending &&
                    html`<button
                        class=${`button small ghost ${forgetting ? "danger" : ""}`}
                        onClick=${() => (forgetting ? act("/remove", {}) : setForgetting(true))}
                        onBlur=${() => setForgetting(false)}
                    >
                        <span class="label-swap">
                            <span class=${forgetting ? "off" : ""}>Forget</span>
                            <span class=${forgetting ? "" : "off"}>Forget it</span>
                        </span>
                    </button>`
                }
            </div>
        </div>
    </div>`;
}

/** What a view gets of a lesson: facts to show, and what this person may do with it. */
function factsOf(lesson, owner) {
    const { proposal } = lesson;
    const { by, forWhom } = authorOf(lesson);

    return Object.freeze({
        id: lesson.id,
        text: lesson.text,
        by,
        forWhom,
        from: lesson.from ? Object.freeze({ id: lesson.from.id, title: lesson.from.title }) : null,
        when: timeAgo(lesson.updatedAt ?? lesson.createdAt),
        reach: reach(lesson),
        waiting: waits(lesson),
        proposal: proposal
            ? Object.freeze({
                  says: `${proposer(proposal)} ${proposes(proposal)}`,
                  text: proposal.text ?? null,
              })
            : null,
        canEdit: lesson.mine === true,
        canForget: lesson.mine === true,
        canWithdraw: !owner && proposal?.mine === true,
    });
}

/** The sheet's frame around what the view draws. */
const frame = (title, body, { size = "list", className } = {}) =>
    html`<${Sheet}
        title=${title}
        onClose=${closeSheet}
        wide=${true}
        size=${size}
        className=${className}
    >
        ${body}
    <//>`;

/** Forget, on a second press. */
function PlainForget({ forget }) {
    const [sure, setSure] = useState(false);

    return html`<button
        class=${`button small ghost ${sure ? "danger" : ""}`}
        onClick=${() => (sure ? forget() : setSure(true))}
        onBlur=${() => setSure(false)}
    >
        ${sure ? "Forget it" : "Forget"}
    </button>`;
}

/**
 * The sheet without the memory module's view, as in safe mode: each scope, what waits in it (`children`), and what is
 * needed to put a lesson right: forget it, and write another.
 */
function PlainLessons({ model, actions, children }) {
    const [text, setText] = useState(model.draft);
    const sent = useRef(false);

    // The words stay until they are saved: a refusal must not lose them.
    useEffect(() => {
        if (sent.current) {
            sent.current = false;
            setText("");
        }
    }, [model.saved]);
    useEffect(() => {
        if (!model.saving) {
            sent.current = false;
        }
    }, [model.saving]);

    return html`
        ${
            model.error &&
            html`<div class="error-box small memory-error" role="alert">
                <span>${model.error}</span>
                <button type="button" class="button small" onClick=${actions.retry}>Retry</button>
            </div>`
        }
        ${
            model.scopes.length > 1 &&
            html`<div class="segmented" role="radiogroup" aria-label="Lessons for">
                ${model.scopes.map(
                    ({ id, label, count, waiting }) =>
                        html`<button
                            key=${id}
                            role="radio"
                            aria-checked=${model.scope === id ? "true" : "false"}
                            class=${model.scope === id ? "on" : ""}
                            onClick=${() => actions.choose(id)}
                        >
                            ${label} ${count + waiting}
                        </button>`,
                )}
            </div>`
        }
        ${
            model.canAdd &&
            html`<form
                class="lesson-add"
                onSubmit=${(event) => {
                    event.preventDefault();
                    sent.current = true;
                    actions.add(text);
                }}
            >
                <textarea
                    rows="2"
                    aria-label="Add a lesson"
                    maxlength=${model.maxLength}
                    value=${text}
                    onInput=${(event) => setText(event.currentTarget.value)}
                ></textarea>
                <button
                    class="button primary"
                    disabled=${model.full || model.saving || text.trim() === ""}
                >
                    Remember
                </button>
            </form>`
        }
        ${children}
        ${model.lessons.map(
            (lesson) =>
                html`<div class="lesson" key=${lesson.id}>
                    <div class="lesson-text">${lesson.text}</div>
                    ${
                        lesson.proposal &&
                        html`<div class="muted small">
                            ${lesson.proposal.says} ${lesson.proposal.text}
                        </div>`
                    }
                    ${lesson.waiting && html`<div class="muted small">Waiting for owner approval.</div>`}
                    <div class="row lesson-actions">
                        ${
                            lesson.canWithdraw &&
                            html`<button
                                class="button small ghost"
                                onClick=${() => actions.withdraw(lesson.id)}
                            >
                                Withdraw
                            </button>`
                        }
                        ${
                            lesson.canForget &&
                            html`<${PlainForget} forget=${() => actions.forget(lesson.id)} />`
                        }
                    </div>
                </div>`,
        )}
        ${
            model.lessons.length + model.waiting.length === 0 &&
            html`<p class="muted small">Nothing yet.</p>`
        }
    `;
}

/** What a view gets before the first lessons are here: no fact of them, and nothing to do but ask again. */
const unloaded = (conversationId, pendingOnly, draft, error) => ({
    conversationId,
    pendingOnly,
    loaded: false,
    project: null,
    // Not null outside the queue, and no list is missing: a view from before `loaded` does not fail on this.
    scope: pendingOnly ? null : "everywhere",
    scopes: Object.freeze([]),
    waiting: Object.freeze([]),
    lessons: Object.freeze([]),
    kept: 0,
    room: null,
    full: false,
    maxLength: 0,
    canAdd: false,
    draft,
    saving: false,
    saved: 0,
    error,
});

const nothing = () => {};

const IDLE = Object.freeze(
    Object.fromEntries(
        ["choose", "add", "edit", "forget", "withdraw", "open"].map((name) => [name, nothing]),
    ),
);

/**
 * The lessons Pi keeps: what waits for approval, this project's, everywhere's, and this session's; and one added by
 * hand. A view draws it (`core:memory`), and each lesson that waits for the owner is a part that it must show.
 */
export function MemorySheet({ draft = "", conversationId, pendingOnly = false }) {
    const id = conversationId ?? store.state.conversationId;
    const { data, error, refused, reload } = useMemoryState(id, pendingOnly);
    const [scope, setScope] = useState("project");
    const [busy, setBusy] = useState(false);
    // Counts what was saved: the view clears its field, or closes an edit, when it goes up.
    const [saved, setSaved] = useState(0);
    const title = pendingOnly ? "Pending memories" : "Memory";

    if (pendingOnly && store.state.me?.role !== "owner") {
        return frame(title, html`<p class="muted">Only the owner can review pending memories.</p>`);
    }

    if (!data) {
        const plain = () =>
            error
                ? html`<div class="error-box small memory-error" role="alert">
                      <span>${error}</span>
                      <button type="button" class="button small" onClick=${reload}>Retry</button>
                  </div>`
                : html`<${Loader} label="Loading memories" />`;

        // A view asks for this state with `data: { loading: true }`. One that does not would say that there are none.
        return frame(
            title,
            !refused && viewData("core:memory")?.loading === true
                ? renderView("core:memory", plain, () => ({
                      model: unloaded(id, pendingOnly, draft, error),
                      actions: { ...IDLE, retry: reload },
                  }))
                : plain(),
        );
    }

    if (pendingOnly && data.restartRequired) {
        return frame(
            title,
            html`<p class="muted">
                Restart the server from Menu → Restart server to review pending memories across projects.
            </p>`,
        );
    }

    const scopes = pendingOnly ? [] : scopesOf(data);
    const chosen = pendingOnly
        ? null
        : scopes.some(([which]) => which === scope)
          ? scope
          : "everywhere";
    const inScope = (lesson) => chosen === null || lesson.scope === chosen;
    const decides = (lesson) => data.owner && waits(lesson);
    const here = data.lessons.filter(inScope);
    const waiting = here.filter(decides);
    // The server refuses a lesson past the limit: the view says so beside Remember instead.
    const kept = here.filter((lesson) => !lesson.pending).length;
    const room = chosen === null ? null : (data.limits[chosen] ?? null);
    const parts = Object.fromEntries(
        waiting.map((lesson) => [
            `lesson:${lesson.id}`,
            () =>
                html`<${Waiting}
                    lesson=${lesson}
                    id=${id}
                    pendingOnly=${pendingOnly}
                    maxLength=${data.limits.text}
                />`,
        ]),
    );

    /** Save something once at a time, and say so to the view when it worked. */
    const save = (work) => {
        if (busy) {
            return;
        }

        setBusy(true);
        attempt(async () => {
            await work();
            setSaved((count) => count + 1);
        }).finally(() => setBusy(false));
    };

    const lessonOf = (lessonId) => here.find((lesson) => lesson.id === lessonId);
    const actionsFor = {
        choose: (which) => scopes.some(([each]) => each === which) && setScope(which),
        retry: reload,
        add(text) {
            if (!data.canWrite || typeof text !== "string" || text.trim() === "") {
                return;
            }

            save(async () => {
                const lesson = await remember(text, chosen ?? "project", id);

                notify(
                    "info",
                    lesson.pending
                        ? "Saved. Pi uses it once the owner approves it."
                        : "Saved. Pi gets it from its next message.",
                );
            });
        },
        edit(lessonId, text) {
            if (lessonOf(lessonId)?.mine && typeof text === "string" && text.trim() !== "") {
                save(() => change(id, lessonId, "", { text }, pendingOnly));
            }
        },
        forget(lessonId) {
            if (lessonOf(lessonId)?.mine) {
                save(() => change(id, lessonId, "/remove", {}, pendingOnly));
            }
        },
        withdraw(lessonId) {
            if (!data.owner && lessonOf(lessonId)?.proposal?.mine) {
                save(() => change(id, lessonId, "/discard", {}, pendingOnly));
            }
        },
        open(lessonId) {
            const from = lessonOf(lessonId)?.from;

            if (from) {
                closeSheet();
                navigate(from.id);
            }
        },
    };
    const model = {
        conversationId: id,
        pendingOnly,
        loaded: true,
        project: data.project?.name ?? null,
        scope: chosen,
        scopes: Object.freeze(
            scopes.map(([which, label, short]) => {
                const all = data.lessons.filter((lesson) => lesson.scope === which);
                const pending = all.filter(decides).length;

                return Object.freeze({
                    id: which,
                    label,
                    short: short ?? label,
                    count: all.length - pending,
                    waiting: pending,
                });
            }),
        ),
        waiting: Object.freeze(waiting.map((lesson) => factsOf(lesson, data.owner))),
        lessons: Object.freeze(
            here.filter((lesson) => !decides(lesson)).map((lesson) => factsOf(lesson, data.owner)),
        ),
        kept,
        room,
        full: room !== null && kept >= room,
        maxLength: data.limits.text,
        canAdd: data.canWrite === true && !pendingOnly,
        draft,
        saving: busy,
        saved,
        error: error || null,
    };

    const plain = () =>
        html`<${PlainLessons} model=${model} actions=${actionsFor}>
            ${waiting.map(
                (lesson) => html`<${Waiting}
                    key=${lesson.id}
                    lesson=${lesson}
                    id=${id}
                    pendingOnly=${pendingOnly}
                    maxLength=${data.limits.text}
                />`,
            )}
        <//>`;

    return frame(
        title,
        renderView("core:memory", plain, () => ({
            model,
            actions: actionsFor,
            parts,
            required: Object.keys(parts),
        })),
        pendingOnly
            ? {
                  size: waiting.length > 0 ? "list" : "form",
                  className: `pending-memories ${waiting.length === 0 ? "none-waiting" : ""}`,
              }
            : {},
    );
}

/** Whether a lesson still waits for a decision: new, with new text, or to be forgotten. */
const waits = (lesson) => lesson?.pending === true || Boolean(lesson?.proposal);

/**
 * The lessons Pi saved, changed, or forgot in an activity group that is folded, those that still wait for a decision:
 * their cards under the group's line, or, with Appearance's Lessons in folded activity on Badge, a badge on it. They go
 * once decided, here or anywhere: they follow the lessons the server pushes, with no polling of their own.
 */
export function FoldedLessons({ lessonIds, conversationId, badge = false }) {
    const id = conversationId ?? store.state.conversationId;
    const data = useMemory(id);
    // A lesson saved, then changed, in the same group shows once.
    const waiting = [...new Set(lessonIds)].filter((lessonId) =>
        waits(data?.lessons.find((each) => each.id === lessonId)),
    );

    if (waiting.length === 0) {
        return null;
    }

    if (badge) {
        const said = `${waiting.length} ${waiting.length === 1 ? "lesson waits" : "lessons wait"}`;

        return html`<span class="activity-lessons-badge" data-part="activity-lessons-badge">
            <span class="activity-lessons-dot" aria-hidden="true"></span>${said}
        </span>`;
    }

    return html`<div class="activity-lessons" data-part="activity-lessons">
        ${waiting.map(
            (lessonId) => html`<${LessonCall}
                key=${lessonId}
                lessonId=${lessonId}
                conversationId=${id}
                folded=${true}
            />`,
        )}
    </div>`;
}

/** Under Pi's memory call: what became of the lesson it saved, changed, or forgot, once nothing of it waits. */
export function LessonState({ lessonId, conversationId }) {
    const data = useMemory(conversationId ?? store.state.conversationId);
    const lesson = data?.lessons.find((each) => each.id === lessonId);

    // One waiting for the owner is hidden from others: say nothing rather than that it is gone.
    if (!data || (lesson ? waits(lesson) : !data.owner)) {
        return null;
    }

    return html`<div class="lesson-call muted small">
        ${lesson ? "In memory." : "No longer in memory."}
    </div>`;
}

/**
 * Under Pi's memory call, while the lesson it saved, changed, or forgot waits, in conversation `conversationId` (the one
 * open when absent): the owner reads it and approves or discards it right here, without opening the sheet.
 */
export function LessonCall({ lessonId, conversationId, folded = false }) {
    const id = conversationId ?? store.state.conversationId;
    const data = useMemory(id);

    const lesson = data?.lessons.find((each) => each.id === lessonId);
    const act = (rest, body, done) =>
        attempt(async () => {
            await change(id, lessonId, rest, body);
            notify("info", done);
        });

    if (!waits(lesson)) {
        return null;
    }

    const what = lesson.pending
        ? "A new lesson"
        : lesson.proposal.forget
          ? "Forgetting this lesson"
          : "New text for this lesson";
    const text = lesson.pending || lesson.proposal.forget ? lesson.text : lesson.proposal.text;
    const replaces = !lesson.pending && !lesson.proposal.forget;

    return html`<div class="lesson-call waiting">
        <div class="grow">
            <div class="lesson-call-what">
                ${what}, for ${reach(lesson)}, waits for ${data.owner ? "you" : "the owner"}:
            </div>
            ${
                replaces
                    ? html`<dl class="lesson-change">
                          <dt>Now</dt>
                          <dd class=${`lesson-text ${folded ? "clamped" : ""}`}>${lesson.text}</dd>
                          <dt>New</dt>
                          <dd class=${`lesson-text ${folded ? "clamped" : ""}`}>${text}</dd>
                      </dl>`
                    : html`<div class=${`lesson-text ${folded ? "clamped" : ""}`}>${text}</div>`
            }
        </div>
        ${
            data.owner &&
            html`<div class="lesson-call-actions">
                <${Decide} lesson=${lesson} act=${act} />
            </div>`
        }
    </div>`;
}
