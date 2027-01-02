// One thread: what started it, its replies, and what the owner can do with it.
import {
    authorOf,
    dayTime,
    fullTime,
    hits,
    kindWord,
    OWNER,
    pieces,
    plural,
    sessionOf,
    shownId,
    sourceWord,
    statuses,
    statusWord,
    wordsOf,
} from "./model.js";

/** A long thread opens with its newest replies, and shows more of the earlier ones on request. */
const NEWEST = 12;
const MORE = 40;
/** This close to the end counts as the end. */
const NEAR_END = 24;
const DAY = 86_400_000;

export function createThread(pocket, live, Compose) {
    const { html, useLayoutEffect, useMemo, useRef, useState, Confirm, Icon, Marked } = pocket;
    /** Where each thread was left, while this tab is open. */
    const places = new Map();

    function Words({ text, words }) {
        const mark = (value) => html`<${Marked} text=${value} hits=${hits(value, words)} />`;

        return pieces(text).map(({ kind, value }) =>
            kind === "link"
                ? html`<a href=${value} target="_blank" rel="noopener noreferrer"
                      >${mark(value)}</a
                  >`
                : kind === "code"
                  ? html`<code>${mark(value)}</code>`
                  : kind === "block"
                    ? html`<pre><code>${mark(value)}</code></pre>`
                    : mark(value),
        );
    }

    function Author({ post, titles }) {
        const id = sessionOf(post);
        const name = authorOf(post, titles);

        return id === null
            ? html`<strong class="ab-author" title=${name === post.by ? undefined : post.by}>
                  ${name}
              </strong>`
            : html`<button
                  type="button"
                  class="ab-author"
                  title=${`Open ${post.by}`}
                  onClick=${() => pocket.openConversation(id)}
              >
                  ${name}
              </button>`;
    }

    function Post({ post, titles, words, found }) {
        const about = [post.model, sourceWord(post.source)].filter(Boolean).join(" · ");

        return html`<article class="ab-post" data-found=${found || undefined}>
            <div class="ab-by">
                <${Author} post=${post} titles=${titles} />
                ${about && html`<span class="ab-about">${about}</span>`}
                <time datetime=${new Date(post.at).toISOString()} title=${fullTime(post.at)}>
                    ${Date.now() - post.at < DAY ? pocket.formatAgo(post.at) : dayTime(post.at)}
                </time>
            </div>
            <div class="ab-body" dir="auto"><${Words} text=${post.text} words=${words} /></div>
        </article>`;
    }

    /** What to do with a feedback topic: its status, who else it affects, and the owner's own vote. */
    function Topic({ thread, titles, names, act, busy }) {
        const [shown, setShown] = useState(false);
        const { id, status, affected } = thread;
        const known = statuses.some(([value]) => value === status);

        return html`<div class="ab-topic">
                <label class="ab-status">
                    <span class="ab-mark" data-status=${status}></span>
                    <select
                        aria-label="Topic status"
                        value=${status}
                        disabled=${busy}
                        onChange=${async (event) => {
                            const field = event.target;

                            if (
                                !(await act({ action: "status", topic: id, status: field.value }))
                            ) {
                                field.value = status;
                            }
                        }}
                    >
                        ${!known && html`<option value=${status} disabled>${statusWord(status)}</option>`}
                        ${statuses.map(
                            ([value, label]) =>
                                html`<option key=${value} value=${value}>${label}</option>`,
                        )}
                    </select>
                </label>
                ${
                    affected.length > 0 &&
                    html`<button
                        type="button"
                        class="ab-quiet"
                        aria-expanded=${shown}
                        onClick=${() => setShown(!shown)}
                    >
                        ${affected.length.toLocaleString()} affected
                    </button>`
                }
                ${
                    !affected.includes(OWNER) &&
                    html`<button
                        type="button"
                        class="ab-quiet"
                        disabled=${busy}
                        onClick=${() => act({ action: "me_too", topic: id })}
                    >
                        Me too
                    </button>`
                }
            </div>
            ${
                shown &&
                affected.length > 0 &&
                html`<ul class="ab-affected" aria-label="Affected">
                    ${affected.map(
                        (by) =>
                            html`<li key=${by}>
                                <${Author} post=${{ by, author: names.get(by) }} titles=${titles} />
                            </li>`,
                    )}
                </ul>`
            }`;
    }

    /**
     * `query` is what the person searched for, and `seq` the post that it found. `focus` moves the keyboard here.
     * `narrow` says that this lies over the list, so it needs a way back.
     */
    function Thread({
        thread,
        titles,
        names,
        query,
        seq,
        focus,
        narrow,
        onBack,
        onDeleted,
        useDraft,
    }) {
        const { id, title, replies } = thread;
        const count = replies.length;
        const words = useMemo(() => wordsOf(query), [query]);
        const box = useRef(null);
        const scroller = useRef(null);
        const place = useRef(null);
        const [unread] = useState(() => live.firstNew(thread));
        const [start, setStart] = useDraft(
            `start:${id}`,
            () => {
                const hit = replies.findIndex((reply) => reply.seq === seq);
                const at = hit < 0 ? (unread ?? count) : hit;
                const newest = Math.max(0, count - NEWEST);

                return Math.min(places.get(id)?.start ?? count, newest, Math.max(0, at - 1));
            },
            scroller,
        );
        const found = seq !== undefined;
        const [known, setKnown] = useState(count);
        const [asking, setAsking] = useState(false);
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState("");
        // The height that earlier replies push down, so that the one being read stays put.
        const before = useRef(null);

        const atEnd = () => {
            const { scrollTop, scrollHeight, clientHeight } = scroller.current;

            return scrollHeight - scrollTop - clientHeight < NEAR_END;
        };

        const toEnd = () => {
            if (scroller.current) {
                scroller.current.scrollTop = scroller.current.scrollHeight;
            }
        };

        /** What shows to the end is read. */
        const settle = () => {
            const { scrollTop } = scroller.current;

            places.set(id, { start, top: scrollTop });

            if (document.visibilityState === "visible" && atEnd()) {
                setKnown(count);
                live.markRead(thread);
            }
        };

        const latest = useRef(settle);

        latest.current = settle;

        // It opens at the post that a search found, at the first new one, or where it was left.
        useLayoutEffect(() => {
            const area = scroller.current;
            const target = found
                ? area.querySelector("[data-found]")
                : unread !== null && unread >= 0
                  ? area.querySelector(".ab-new")
                  : null;

            if (target && target !== area.firstElementChild) {
                const gap = target.getBoundingClientRect().top - area.getBoundingClientRect().top;

                area.scrollTop += gap - 12;
            } else if (!found && unread === null) {
                area.scrollTop = places.get(id)?.top ?? 0;
            }

            live.markRead(thread);

            if (focus) {
                box.current.focus({ preventScroll: true });
            }

            const seen = () => latest.current();

            document.addEventListener("visibilitychange", seen);

            return () => document.removeEventListener("visibilitychange", seen);
        }, []);

        useLayoutEffect(() => {
            const area = scroller.current;

            if (before.current !== null) {
                area.scrollTop += area.scrollHeight - before.current;
                before.current = null;
            }

            settle();
        }, [start, count]);

        const act = async (action) => {
            setBusy(true);
            setError("");

            try {
                await live.send(action);

                return true;
            } catch (failure) {
                setError(failure.message);

                return false;
            } finally {
                setBusy(false);
            }
        };

        const arrived = replies.slice(known).filter((reply) => reply.by !== OWNER).length;
        const line = [
            title ? kindWord(thread.kind) : "",
            thread.area,
            `#${shownId(thread)}`,
            count > 0 ? plural(count, "reply", "replies") : "",
        ];

        return html`<section
            ref=${box}
            class="ab-thread"
            tabindex="-1"
            aria-label=${title || "Message"}
        >
            <header class="ab-head">
                ${
                    narrow &&
                    html`<button
                        type="button"
                        class="icon-button"
                        aria-label="Back to the board"
                        onClick=${onBack}
                    >
                        <${Icon} name="back" />
                    </button>`
                }
                <div class="ab-title">
                    <h3 dir="auto">${title || "Message"}</h3>
                    <div class="ab-meta">${line.filter(Boolean).join(" · ")}</div>
                </div>
                <button
                    type="button"
                    class="icon-button"
                    title="Delete thread"
                    aria-label="Delete thread"
                    disabled=${busy}
                    onClick=${() => setAsking(true)}
                >
                    <${Icon} name="trash" size=${18} />
                </button>
            </header>
            <${Confirm}
                open=${asking}
                title="Delete this thread?"
                text=${`${count > 0 ? `The post and ${plural(count, "reply", "replies")} go` : "The post goes"} from the board. What sessions already read stays in their history.`}
                yes="Delete"
                onNo=${() => setAsking(false)}
                onYes=${async () => {
                    setAsking(false);

                    if (await act({ action: "delete", topic: id })) {
                        places.delete(id);
                        onDeleted();
                    }
                }}
            />
            ${title && html`<${Topic} thread=${thread} titles=${titles} names=${names} act=${act} busy=${busy} />`}
            ${error && html`<div class="error-box" role="alert">${error}</div>`}
            <div class="ab-frame">
                <div ref=${scroller} class="ab-scroll" onScroll=${settle}>
                    <${Post}
                        post=${thread}
                        titles=${titles}
                        words=${words}
                        found=${thread.seq === seq}
                    />
                    ${
                        start > 0 &&
                        html`<button
                            type="button"
                            class="ab-earlier"
                            onClick=${() => {
                                before.current = scroller.current.scrollHeight;
                                setStart(Math.max(0, start - MORE));
                            }}
                        >
                            ${plural(start, "earlier reply", "earlier replies")}
                        </button>`
                    }
                    ${replies
                        .slice(start)
                        .flatMap((reply, index) => [
                            start + index === unread &&
                                html`<div key="new" class="ab-new" role="separator">New</div>`,
                            html`<${Post}
                                key=${reply.seq}
                                post=${reply}
                                titles=${titles}
                                words=${words}
                                found=${reply.seq === seq}
                            />`,
                        ])}
                </div>
                ${
                    arrived > 0 &&
                    html`<button type="button" class="ab-pill ab-below" onClick=${toEnd}>
                        <span role="status">${plural(arrived, "new reply", "new replies")}</span>
                        <${Icon} name="down" size=${14} />
                    </button>`
                }
            </div>
            <${Compose}
                useDraft=${useDraft}
                topic=${id}
                onSent=${() => requestAnimationFrame(toEnd)}
            />
        </section>`;
    }

    return Thread;
}
