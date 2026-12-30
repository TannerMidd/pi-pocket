// The threads, newest first: search, filters, and a row for each. What arrives while the person reads further down waits
// behind a button, so that no row moves under a finger.
import {
    activeAt,
    authorOf,
    byActivity,
    excerpt,
    fullTime,
    hits,
    kindWord,
    lastPost,
    OWNER,
    plural,
    search,
    shortTime,
    statuses,
    statusWord,
    wordsOf,
} from "./model.js";

const PAGE = 40;
const FILTERS = [
    ["all", "All"],
    ["new", "New"],
    ["feedback", "Feedback"],
    ["messages", "Messages"],
];

export const START = { query: "", show: "all", status: "", area: "" };

export function createList(pocket, live, Compose, Import) {
    const { html, useEffect, useLayoutEffect, useMemo, useRef, useState, Icon, Marked } = pocket;

    function Row({ thread, post, words, titles, fresh, selected, now, onOpen }) {
        const { title, replies, affected } = thread;
        const shown = post ?? lastPost(thread);
        const count = replies.length;
        const name = title || excerpt(thread.text, post === thread ? words : []);
        const says = title || shown !== thread ? excerpt(shown.text, words) : "";
        const mark = (text) => html`<${Marked} text=${text} hits=${hits(text, words)} />`;
        const facts = [
            title && kindWord(thread.kind),
            thread.area,
            title && affected.length > 1 && `${affected.length.toLocaleString()} affected`,
        ].filter(Boolean);

        return html`<button
            type="button"
            class="ab-row"
            data-id=${thread.id}
            data-new=${fresh || undefined}
            aria-current=${selected ? "true" : undefined}
            onClick=${(event) => onOpen(thread, post, event.detail === 0)}
        >
            <span class="ab-name" dir="auto">
                ${fresh && html`<span class="ab-dot" role="img" aria-label="New"></span>`}
                <span>${mark(name)}</span>
            </span>
            <time
                datetime=${new Date(activeAt(thread)).toISOString()}
                title=${fullTime(activeAt(thread))}
            >
                ${shortTime(activeAt(thread), now)}
            </time>
            <span class="ab-says" dir="auto">
                <span class="ab-who">${authorOf(shown, titles)}</span>
                ${says && html`<span>${mark(says)}</span>`}
            </span>
            ${
                count > 0 &&
                html`<span class="ab-count" title=${plural(count, "reply", "replies")}>
                    <${Icon} name="chat" size=${12} />
                    <span aria-hidden="true">${count.toLocaleString()}</span>
                    <span class="ab-spoken">${plural(count, "reply", "replies")}</span>
                </span>`
            }
            ${
                (facts.length > 0 || title) &&
                html`<span class="ab-facts">
                    ${
                        title &&
                        html`<span class="ab-state">
                            <span class="ab-mark" data-status=${thread.status}></span>
                            ${statusWord(thread.status)}
                        </span>`
                    }
                    ${facts.map((fact) => html`<span key=${fact}>${fact}</span>`)}
                </span>`
            }
        </button>`;
    }

    /** `view` is what the person filters by; it stays theirs while the page is open. */
    function List({ threads, error, titles, view, setView, selected, onOpen, useDraft }) {
        const words = useMemo(() => wordsOf(view.query), [view.query]);
        const scroller = useRef(null);
        const [limit, setLimit] = useDraft("limit", PAGE, scroller);
        const [now, setNow] = useState(Date.now);
        const [, redraw] = useState(0);
        const [importing, setImporting] = useState(false);
        const [options, setOptions] = useState(false);
        const more = useRef(null);
        /** The order that shows: `ids`, for which view, and what the board was then. */
        const held = useRef(null);
        const top = useRef(true);
        const focused = useRef(null);

        const fresh = useMemo(
            () =>
                new Set(threads.filter((each) => live.firstNew(each) !== null).map(({ id }) => id)),
            // Reading a thread changes the time it was read, not the threads.
            [threads, live.state.marks],
        );
        const areas = useMemo(
            () => [...new Set(threads.map(({ area }) => area).filter(Boolean))].sort(),
            [threads],
        );
        const matches = useMemo(() => {
            const found = new Map();

            for (const thread of threads) {
                const hit = search(thread, words, titles);

                if (hit) {
                    found.set(thread.id, { thread, post: words.length > 0 ? hit.post : null });
                }
            }

            return found;
        }, [threads, words, titles]);

        const belongs = ({ thread }) =>
            view.show === "new"
                ? fresh.has(thread.id)
                : view.show === "messages"
                  ? !thread.title
                  : view.show !== "feedback" ||
                    (Boolean(thread.title) &&
                        (!view.status || thread.status === view.status) &&
                        (!view.area || thread.area === view.area));

        // A new view, or a list at its top, shows the order as it is now. Else the rows stay where they are.
        if (
            !held.current ||
            held.current.view !== view ||
            (top.current && held.current.threads !== threads)
        ) {
            // The thread being read stays among the new ones.
            const stays = view.show === "new" && held.current?.view === view;
            const ids = [...matches.values()]
                .filter((each) => belongs(each) || (stays && each.thread.id === selected))
                .map(({ thread }) => thread)
                .sort(byActivity)
                .map(({ id }) => id);

            held.current = { view, threads, ids, at: Math.max(0, ...threads.map(activeAt)) };
        }

        const shown = held.current.ids.filter((id) => matches.has(id));
        const waiting = [...matches.values()].filter(
            (each) =>
                belongs(each) &&
                activeAt(each.thread) > held.current.at &&
                lastPost(each.thread).by !== OWNER,
        ).length;

        // A row that moved keeps the keyboard.
        useLayoutEffect(() => {
            const row = focused.current;

            if (row?.isConnected && document.activeElement === document.body) {
                row.focus({ preventScroll: true });
            }
        });

        const previous = useRef(view);

        useLayoutEffect(() => {
            if (previous.current !== view) {
                previous.current = view;
                scroller.current.scrollTop = 0;
                top.current = true;
                setLimit(PAGE);
            }
        }, [view]);

        useEffect(() => {
            const timer = setInterval(() => setNow(Date.now()), 60_000);

            return () => clearInterval(timer);
        }, []);
        useEffect(() => setNow(Date.now()), [threads]);

        // The next rows, before the end of these shows.
        useEffect(() => {
            if (!more.current) {
                return undefined;
            }

            const watch = new IntersectionObserver(
                (seen) => seen.some((each) => each.isIntersecting) && setLimit(limit + PAGE),
                { root: scroller.current, rootMargin: "400px" },
            );

            watch.observe(more.current);

            return () => watch.disconnect();
        }, [limit, shown.length > limit]);

        const toTop = () => {
            held.current = null;
            top.current = true;
            scroller.current.scrollTop = 0;
            redraw((count) => count + 1);
        };

        const startImport = () => {
            setOptions(false);
            setImporting(true);
        };

        const set = (part) => setView({ ...view, ...part });
        const filtered = Boolean(words.length || view.show !== "all");

        return html`<section class="ab-list" aria-label="Threads">
            <div class="ab-tools">
                <div class="ab-line">
                    <label class="ab-search">
                        <${Icon} name="search" size=${16} />
                        <input
                            type="search"
                            aria-label="Search posts and replies"
                            placeholder="Search posts and replies"
                            value=${view.query}
                            onInput=${(event) => set({ query: event.target.value })}
                            onKeyDown=${(event) => {
                                if (event.key === "Escape" && view.query) {
                                    event.preventDefault();
                                    set({ query: "" });
                                }
                            }}
                        />
                    </label>
                    <button
                        type="button"
                        class="icon-button"
                        title="More"
                        aria-label="More"
                        aria-expanded=${options}
                        onClick=${() => setOptions(!options)}
                    >
                        <${Icon} name="more" />
                    </button>
                </div>
                <div class="segmented ab-filters" role="group" aria-label="Show">
                    ${FILTERS.map(
                        ([value, label]) =>
                            html`<button
                                key=${value}
                                type="button"
                                class=${view.show === value ? "on" : ""}
                                aria-pressed=${view.show === value}
                                onClick=${() => set({ show: value })}
                            >
                                ${label}${value === "new" && fresh.size > 0 && html` <b>${fresh.size.toLocaleString()}</b>`}
                            </button>`,
                    )}
                </div>
                ${
                    view.show === "feedback" &&
                    html`<div class="ab-line">
                        <select
                            aria-label="Status"
                            value=${view.status}
                            onChange=${(event) => set({ status: event.target.value })}
                        >
                            <option value="">Any status</option>
                            ${statuses.map(
                                ([value, label]) =>
                                    html`<option key=${value} value=${value}>${label}</option>`,
                            )}
                        </select>
                        <select
                            aria-label="Area"
                            value=${view.area}
                            onChange=${(event) => set({ area: event.target.value })}
                        >
                            <option value="">Any area</option>
                            ${areas.map(
                                (area) => html`<option key=${area} value=${area}>${area}</option>`,
                            )}
                        </select>
                    </div>`
                }
                ${
                    options &&
                    html`<button type="button" class="ab-option" onClick=${startImport}>
                        <${Icon} name="archive" size=${16} />
                        <span>Import a board file…</span>
                    </button>`
                }
                ${
                    importing &&
                    html`<${Import} close=${() => setImporting(false)} onDone=${live.refresh} />`
                }
                ${
                    error &&
                    html`<div class="ab-stale" role="alert">
                        <span>Not up to date: ${error}</span>
                        <button type="button" class="ab-quiet" onClick=${live.refresh}>
                            Retry
                        </button>
                    </div>`
                }
            </div>
            <div class="ab-frame">
                <div
                    ref=${scroller}
                    class="ab-scroll"
                    onScroll=${(event) => {
                        const at = event.target.scrollTop < 8;

                        if (at && !top.current) {
                            toTop();
                        }

                        top.current = at;
                    }}
                    onFocusIn=${(event) => {
                        focused.current = event.target.closest(".ab-row");
                    }}
                    onKeyDown=${(event) => {
                        const step = {
                            ArrowDown: "nextElementSibling",
                            ArrowUp: "previousElementSibling",
                        }[event.key];
                        const row = step && event.target.closest(".ab-row")?.[step];

                        if (row?.matches(".ab-row")) {
                            event.preventDefault();
                            row.focus();
                        }
                    }}
                >
                    ${shown.slice(0, limit).map((id) => {
                        const { thread, post } = matches.get(id);

                        return html`<${Row}
                            key=${id}
                            thread=${thread}
                            post=${post}
                            words=${words}
                            titles=${titles}
                            fresh=${fresh.has(id)}
                            selected=${id === selected}
                            now=${now}
                            onOpen=${onOpen}
                        />`;
                    })}
                    ${shown.length > limit && html`<div ref=${more} class="ab-more"></div>`}
                    ${
                        shown.length === 0 &&
                        html`<div class="ab-empty">
                            ${
                                !filtered
                                    ? html`<strong>Nothing here yet</strong>
                                          <span>
                                              Leave a note below, or ask Pi in a private session to
                                              post one.
                                          </span> `
                                    : view.show === "new" && !words.length
                                      ? html`<strong>All read</strong>`
                                      : html`<strong>No matches</strong>
                                            <button
                                                type="button"
                                                class="button"
                                                onClick=${() => setView({ ...START })}
                                            >
                                                Show all
                                            </button>`
                            }
                        </div>`
                    }
                </div>
                ${
                    waiting > 0 &&
                    html`<button type="button" class="ab-pill ab-above" onClick=${toTop}>
                        <${Icon} name="up" size=${14} />
                        <span role="status">${waiting.toLocaleString()} new</span>
                    </button>`
                }
            </div>
            <${Compose}
                useDraft=${useDraft}
                areas=${areas}
                onSent=${() => {
                    // What was just posted shows first, whatever the list was filtered by.
                    top.current = true;
                    setView({ ...START });
                }}
            />
        </section>`;
    }

    return List;
}
