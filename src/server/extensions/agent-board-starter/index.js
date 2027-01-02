// The owner's board, in the place of the conversation. No board data loads until it opens.
import { createCompose } from "./compose.js";
import { createImport } from "./import-file.js";
import { createList, START } from "./list.js";
import { createLive } from "./live.js";
import { activeAt, byActivity, excerpt, namesIn } from "./model.js";
import { createThread } from "./thread.js";
import { createContext } from "preact";
import { useContext } from "preact/hooks";

export const pocketApi = 2;

/** From this width, a thread stands beside the list: an open foldable, a tablet, a desktop. */
const BESIDE = 640;

export default async function setup(pocket) {
    const { html, useEffect, useLayoutEffect, useMemo, useRef, useState, Icon, Loader } = pocket;
    const title = "Agent Board";
    const live = createLive(pocket);
    const Compose = createCompose(pocket, live);
    const Thread = createThread(pocket, live, Compose);
    const List = createList(pocket, live, Compose, createImport(pocket));

    // Only the board provides these mounts. A part kept outside the page draws nothing.
    const Panes = createContext(null);
    const parts = Object.freeze({
        List: () => useContext(Panes)?.list ?? null,
        Detail: () => useContext(Panes)?.detail ?? null,
    });
    const layout = pocket.definePoint("layout", {
        mode: "slot",
        title: "Agent Board layout",
        default: () => html`<${parts.List} /><${parts.Detail} />`,
    });

    /** Draws again when the board, or what is read, changes. */
    function useLive() {
        const [, redraw] = useState(0);

        useLayoutEffect(() => live.subscribe(() => redraw((count) => count + 1)), []);
        useEffect(() => live.watch(), []);

        return live.state;
    }

    /** The titles of the sessions that this person can see, by id: authors read better as names. */
    function useTitles() {
        const sessions = pocket.use?.("core:session-list")?.get().sessions;

        return useMemo(
            () =>
                new Map(
                    sessions?.filter((each) => !each.untitled).map((each) => [each.id, each.title]),
                ),
            [sessions],
        );
    }

    function Board({ useDraft = (_, initial) => useState(initial) }) {
        const Layout = pocket.usePoint(layout.id);
        const { threads, error, marks } = useLive();
        const titles = useTitles();
        const names = useMemo(() => namesIn(threads ?? []), [threads]);
        const [view, setView] = useDraft("view", START);
        const [picked, setPicked, resumed] = useDraft("picked", null);
        const [returning] = useState(() => (resumed ? picked : null));
        const [wide, setWide] = useState(true);
        const root = useRef(null);
        const thread = threads?.find((each) => each.id === picked?.id);
        const gone = Boolean(threads && picked && !thread);

        const back = () => {
            setPicked(null);
            requestAnimationFrame(() =>
                root.current
                    ?.querySelector(`.ab-row[data-id="${CSS.escape(picked.id)}"]`)
                    ?.focus({ preventScroll: true }),
            );
        };

        useLayoutEffect(() => {
            const measure = () => setWide(root.current.clientWidth >= BESIDE);
            const watch = new ResizeObserver(measure);

            measure();
            watch.observe(root.current);

            if (!resumed && document.activeElement === document.body) {
                root.current.focus({ preventScroll: true });
            }

            return () => watch.disconnect();
        }, []);

        pocket.useBack(!wide && picked !== null, back);

        // The page keeps Esc: it goes back one step at a time, and never past a question or a sheet.
        const escape = useRef(null);

        escape.current = !wide && picked ? back : pocket.closePage;
        useEffect(() => {
            const onKey = (event) => {
                const free = pocket.use?.("core:session-list")?.keysFree() ?? true;
                const here = event.target === document.body || root.current?.contains(event.target);

                if (
                    event.key === "Escape" &&
                    !event.defaultPrevented &&
                    !event.isComposing &&
                    here &&
                    free
                ) {
                    event.preventDefault();
                    escape.current();
                }
            };

            addEventListener("keydown", onKey);

            return () => removeEventListener("keydown", onKey);
        }, []);

        const under = !wide && picked !== null;
        const items = useMemo(
            () =>
                Object.freeze(
                    [...(threads ?? [])].sort(byActivity).map((item) =>
                        Object.freeze({
                            id: item.id,
                            label: item.title || excerpt(item.text),
                            kind: item.kind,
                            area: item.area,
                            status: item.status,
                            at: activeAt(item),
                            replies: item.replies.length,
                            unread: live.firstNew(item) !== null,
                        }),
                    ),
                ),
            [threads, marks],
        );
        const model = Object.freeze({ wide, selected: picked?.id ?? null, ...view, items });
        const selectThread = (each, post, keyboard) =>
            setPicked({
                id: each.id,
                seq: post?.seq,
                query: view.query,
                focus: keyboard,
                visit: (picked?.visit ?? 0) + 1,
            });
        // Navigation only. Writes, confirmations and the import file stay inside the board's own controls.
        const actions = Object.freeze({
            open(id) {
                const item = threads?.find((each) => each.id === id);

                if (item) {
                    selectThread(item, null, true);
                }
            },
            back: () => picked && back(),
            search(query) {
                if (typeof query === "string") {
                    setView({ ...START, query });
                    setPicked(null);
                }
            },
        });

        const list =
            threads &&
            html`<div class="ab-pane" inert=${under || undefined}>
                <${List}
                    useDraft=${useDraft}
                    threads=${threads}
                    error=${error}
                    titles=${titles}
                    view=${view}
                    setView=${setView}
                    selected=${picked?.id}
                    onOpen=${selectThread}
                />
            </div>`;
        const detail =
            (wide || picked) &&
            html`<div class="ab-pane ab-detail">
                ${
                    thread
                        ? html`<${Thread}
                              key=${picked.visit}
                              useDraft=${useDraft}
                              thread=${thread}
                              titles=${titles}
                              names=${names}
                              query=${picked.query}
                              seq=${picked.seq}
                              focus=${returning !== picked && (picked.focus || !wide)}
                              narrow=${!wide}
                              onBack=${back}
                              onDeleted=${back}
                          />`
                        : html`<div class="ab-empty">
                              ${
                                  gone
                                      ? html`<strong>This thread was deleted</strong>
                                            <button type="button" class="button" onClick=${back}>
                                                Back to the board
                                            </button>`
                                      : html`<${Icon} name="chat" size=${28} stroke=${1.5} />
                                            <span>Choose a thread to read it here.</span>`
                              }
                          </div>`
                }
            </div>`;

        return html`<div
            ref=${root}
            class="agent-board"
            data-wide=${wide || undefined}
            tabindex="-1"
        >
            ${
                threads
                    ? html`<${Panes.Provider} value=${{ list, detail }}>
                          <${Layout} model=${model} actions=${actions} parts=${parts} />
                      <//>`
                    : error
                      ? html`<div class="ab-empty">
                            <strong>The board did not load</strong>
                            <span>${error}</span>
                            <button type="button" class="button" onClick=${live.refresh}>
                                Try again
                            </button>
                        </div>`
                      : html`<${Loader} label="Loading the board" />`
            }
        </div>`;
    }

    // The scrolling regions need their heights before a reading position can be restored.
    await pocket.style("style.css");
    pocket.page({ id: "board", title, component: Board, escape: false, draftVersion: "1" });

    const rail = pocket.rail({ id: "board", title, icon: "chat", page: "board" });

    // A post that came while the page was closed is a dot, not a reading of the board.
    let news = false;

    pocket.onDispose(
        live.subscribe(() => {
            if (live.state.news !== news) {
                news = live.state.news;
                rail.update({ news: news ? () => true : undefined });
            }
        }),
    );
    pocket.launcher({ id: "board", label: title, icon: "chat", page: "board" });
}
