// The windows inside the app. Each part mounts its own current target; a page does not get the session behind it,
// and moving the message box gives this module neither the draft nor a way to send it.
export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;

    function Sidebar({ model, parts, listOnly }) {
        return html`<aside
            class=${listOnly ? "sidebar window list-only" : "sidebar window"}
            data-part="sidebar"
        >
            ${
                model.wide &&
                html`
                    <div class="sidebar-clip">
                        ${!listOnly && html`<${parts.Navigation} />`}
                        ${
                            model.sidebar === "open" && model.menu
                                ? html`<${parts.Menu} />`
                                : html`<${parts.List} />`
                        }
                    </div>
                    ${model.sidebar === "open" && html`<${parts.Resize} />`}
                `
            }
        </aside>`;
    }

    function Session({ model, parts, column }) {
        return html`
            ${model.tabs && html`<${parts.Tabs} />`}
            <${parts.Topbar} />
            <${parts.Notices} />
            <${parts.Worktrees} />
            ${!model.touch && html`<${parts.Links} />`}
            ${!column && model.tiles && html`<${parts.PeekStrip} />`}
            <${parts.Transcript} />
            ${model.ready && html`<${parts.Composer} />`}
        `;
    }

    // A board covers even a page of another module. An index can have a session under it, just as a page can.
    function Main({ model, parts, column }) {
        const page =
            model.board === "running"
                ? parts.Running
                : model.board
                  ? parts.Subagents
                  : model.page
                    ? parts.Page
                    : model.index
                      ? parts.Index
                      : null;
        const other =
            page ??
            (model.conversationId !== null ? null : model.stray ? parts.NotFound : parts.Home);

        return html`
            <${parts.LeftWidgets} />
            <div class=${`pane window ${page ? "boarded" : ""}`} data-part="pane">
                ${
                    other
                        ? html`
                              <${parts.Worktrees} />
                              <${other} />
                              <${parts.Notices} />
                          `
                        : html`<${Session} model=${model} parts=${parts} column=${column} />`
                }
            </div>
        `;
    }

    // One place beside the conversation. While it is empty keep the hosts of closing panels so they can slide away.
    // A replacement, including a full page, takes the place at once. The widgets have a place of their own.
    function Panel({ model, parts, column }) {
        const beside = model.conversationId !== null && !model.board && !model.page && !model.index;
        const dock = beside && model.dock;
        const people = beside && !dock && model.people;

        return html`
            ${beside && !dock && !people && model.peekWide && html`<${parts.PeekColumn} />`}
            ${beside && !people && !column && html`<${parts.Dock} />`}
            ${beside && !dock && !column && model.panelsBeside && html`<${parts.People} />`}
            <${parts.RightWidgets} />
        `;
    }

    function Workspace({ model, parts }) {
        // Where a dock or People needs the space, the peek tiles go above the transcript instead.
        const column = model.peeks && model.peekWide && !model.dock && !model.people;
        const main = html`<${Main} model=${model} parts=${parts} column=${column} />`;
        const panel = html`<${Panel} model=${model} parts=${parts} column=${column} />`;

        // Another workspace can ask for just one of the windows, e.g. Main with its own sidebar on the right.
        switch (model.part) {
            case "Main":
                return main;
            case "Panel":
                return panel;
            case "Sessions":
            case "Sidebar":
                return (
                    model.wide &&
                    html`<${Sidebar}
                        model=${model}
                        parts=${parts}
                        listOnly=${model.part === "Sessions"}
                    />`
                );
        }

        return html`
            <${Sidebar} model=${model} parts=${parts} />
            ${main} ${panel} ${!model.wide && html`<${parts.Navigation} />`}
        `;
    }

    // Only a layout that mounts another session shows this point. Keep each reader's place, not its words.
    const places = new Map();

    function Pane({ model, actions }) {
        const { session, status, rows, busy, hasEarlier } = model;
        const scroller = pocket.useRef(null);
        const prepend = pocket.useRef(null);
        const loading = status === "loading";
        const missing = status === "missing";
        const first = rows[0]?.key;

        const follow = () => {
            const node = scroller.current;

            if (node && !places.has(session.id)) {
                node.scrollTop = node.scrollHeight;
            }
        };

        pocket.useLayoutEffect(() => {
            if (loading || missing) {
                return;
            }

            const node = scroller.current;
            const resize = new ResizeObserver(follow);

            resize.observe(node);
            resize.observe(node.firstElementChild);
            node.scrollTop = places.get(session.id) ?? node.scrollHeight;

            return () => resize.disconnect();
        }, [session.id, loading, missing]);
        pocket.useLayoutEffect(() => {
            const node = scroller.current;
            const saved = prepend.current;

            if (saved && (saved.key !== first || status === "retry")) {
                node.scrollTop = node.scrollHeight - saved.distance;
                prepend.current = null;
            } else {
                follow();
            }
        }, [rows, status]);

        function remember() {
            const node = scroller.current;

            if (node.scrollHeight - node.scrollTop - node.clientHeight < 2) {
                places.delete(session.id);
            } else {
                places.set(session.id, node.scrollTop);
            }
        }

        function earlier() {
            const node = scroller.current;

            prepend.current = { key: first, distance: node.scrollHeight - node.scrollTop };
            actions.earlier();
        }

        return html`<section class="workspace-reader" aria-label=${session.title}>
            <header>
                <strong title=${session.title}>${session.title}</strong>
                ${busy && html`<span>Working</span>`}
                <button class="link" disabled=${missing} onClick=${actions.open}>Open</button>
            </header>
            <div class="workspace-reader-scroll" ref=${scroller} tabindex="0" onScroll=${remember}>
                <div>
                    ${
                        hasEarlier &&
                        html`<button
                            class="link"
                            disabled=${status === "earlier"}
                            onClick=${earlier}
                        >
                            ${status === "retry" ? "Retry earlier messages" : "Show earlier messages"}
                        </button>`
                    }
                    ${rows.map((row) => html`<p key=${row.key} class=${row.role}>${row.text}</p>`)}
                    ${
                        !rows.length &&
                        html`<span class="muted"
                            >${
                                loading
                                    ? "Loading…"
                                    : missing
                                      ? "Session unavailable"
                                      : busy
                                        ? "Working…"
                                        : "No messages yet."
                            }</span
                        >`
                    }
                </div>
            </div>
        </section>`;
    }

    pocket.style("pane.css");
    pocket.definePoint("pane", { mode: "slot", title: "Workspace session pane", default: Pane });
    pocket.contribute("workspace", { id: "windows", title: "Workspace", component: Workspace });
}
