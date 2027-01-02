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

        if (model.inPane) {
            return [main, panel];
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

    // A second, optional workspace. The portable preference holds only the shape. This instance
    // keeps the open tabs. A fresh device gets empty places to fill, never other sessions to mark read.
    const single = { mode: "session" };
    const divide = (axis, first = single, second = single) => ({ axis, ratio: 0.5, first, second });
    const pair = divide("row");
    const square = divide("column", pair, pair);

    function change(tree, path, replace) {
        if (!path.length) {
            return replace(tree);
        }

        const [side, ...rest] = path;
        const next = change(tree[side], rest, replace);

        return next ? { ...tree, [side]: next } : tree[side === "first" ? "second" : "first"];
    }

    // Flat, keyed siblings: splitting or resizing never moves an editor to another parent.
    function measure(tree) {
        const leaves = [];
        const edges = [];

        function walk(node, x, y, w, h, path) {
            if (node.mode) {
                leaves.push({ path, mode: node.mode, x, y, w, h });

                return;
            }

            const across = node.axis === "row";
            const width = across ? w * node.ratio : w;
            const height = across ? h : h * node.ratio;

            edges.push({ node, path, across, x, y, w, h, width, height });
            walk(node.first, x, y, width, height, [...path, "first"]);
            walk(
                node.second,
                x + (across ? width : 0),
                y + (across ? 0 : height),
                across ? w - width : w,
                across ? h : h - height,
                [...path, "second"],
            );
        }

        walk(tree, 0, 0, 100, 100, []);

        return { leaves, edges };
    }

    function Divider({ edge, resize }) {
        const { node, across, x, y, w, h, width, height } = edge;
        const drag = pocket.useRef(null);
        const update = (ratio) => resize(Math.max(0.2, Math.min(0.8, ratio)));
        const style = across
            ? { left: `${x + width}%`, top: `${y}%`, height: `${h}%` }
            : { top: `${y + height}%`, left: `${x}%`, width: `${w}%` };
        const position = (event) => (across ? event.clientX : event.clientY);

        const begin = (event) => {
            if (event.button !== 0) {
                return;
            }

            const bar = event.currentTarget;
            const grid = bar.parentElement.getBoundingClientRect();

            bar.setPointerCapture(event.pointerId);
            drag.current = {
                origin: position(event),
                size: (across ? grid.width * w : grid.height * h) / 100,
                ratio: node.ratio,
            };
        };

        const move = (event) => {
            const start = drag.current;

            if (start && event.currentTarget.hasPointerCapture(event.pointerId)) {
                update(start.ratio + (position(event) - start.origin) / start.size);
            }
        };

        const key = (event) => {
            const steps = across ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 };

            if (steps[event.key]) {
                event.preventDefault();
                update(node.ratio + steps[event.key] * 0.05);
            }
        };

        return html`<div
            class=${`workspace-divider ${across ? "across" : "down"}`}
            style=${style}
            tabindex="0"
            role="separator"
            aria-label="Resize panes"
            aria-orientation=${across ? "vertical" : "horizontal"}
            aria-valuemin="20"
            aria-valuemax="80"
            aria-valuenow=${Math.round(node.ratio * 100)}
            onPointerDown=${begin}
            onPointerMove=${move}
            onLostPointerCapture=${() => (drag.current = null)}
            onDblClick=${() => update(0.5)}
            onKeyDown=${key}
        />`;
    }

    let sequence = 0;
    const blank = () => ({ key: ++sequence, tabs: [], shown: null });

    function Split({ model, parts, actions }) {
        const [groups, setGroups] = pocket.useState([]);
        const moving = pocket.useRef(null);
        const { panes, conversationId, paneRoutes } = model;

        if (!actions.arrange || !panes?.length || model.inPane) {
            return html`<${Workspace} model=${model} parts=${parts} />`;
        }

        const column = model.peeks && model.peekWide && !model.dock && !model.people;
        const tree = model.split ?? pair;
        const { leaves, edges } = measure(tree);
        const sessions = new Map(panes.map((session) => [session.id, session]));
        // Home and unlisted routes occupy the first pane, but are not session tabs.
        const active = sessions.has(conversationId) ? conversationId : null;
        const next = leaves.map((_, index) => {
            const group = groups[index] ?? blank();
            const tabs = group.tabs.filter((id) => sessions.has(id) && (!index || id !== active));

            if (!index && active !== null && !tabs.includes(active)) {
                tabs.push(active);
            }

            const shown = !index
                ? active
                : tabs.includes(group.shown)
                  ? group.shown
                  : (tabs.at(-1) ?? null);

            return { ...group, tabs, shown };
        });

        if (
            groups.length !== next.length ||
            next.some(
                (group, index) =>
                    groups[index].shown !== group.shown ||
                    groups[index].tabs.length !== group.tabs.length,
            )
        ) {
            setGroups(next);
        }

        const present = new Set([
            ...next.flatMap((group) => group.tabs),
            ...Object.values(paneRoutes),
        ]);
        const free = panes.filter((session) => !present.has(session.id) && !session.archived);
        const full = leaves.filter((leaf) => leaf.mode === "session").length >= 4;
        const replace = (path, fn) => actions.arrange(change(tree, path, fn));

        // An editor can follow links locally. When it becomes a background tab, restore the
        // destination the person saw last rather than its initial session on the next visit.
        const keepDestination = (group) => {
            const route = paneRoutes[group.shown];

            if (
                route &&
                route !== group.shown &&
                !next.some((other) => other.tabs.includes(route))
            ) {
                group.tabs[group.tabs.indexOf(group.shown)] = route;
                group.shown = route;
            }
        };

        const choose = (group, id) => {
            if (group.shown !== id) {
                keepDestination(group);
            }

            if (!group.tabs.includes(id)) {
                group.tabs.push(id);
            }

            group.shown = id;
            setGroups(next);

            if (group === next[0]) {
                actions.open(id);
            } else {
                actions.focusPane(id);
            }
        };

        const move = (id, group, before) => {
            const from = next.find((other) => other.tabs.includes(id));

            if (!from || id === active || id === before) {
                return;
            }

            from.tabs.splice(from.tabs.indexOf(id), 1);

            if (from.shown === id) {
                from.shown = null;
            }

            if (group) {
                group.tabs.splice(before ? group.tabs.indexOf(before) : group.tabs.length, 0, id);
                choose(group, id);
            } else {
                setGroups(next);
            }
        };

        function tile({ path, mode, x, y, w, h }, index) {
            const group = next[index];
            const { tabs, shown } = group;
            const reader = mode === "reader";
            const Part = shown && parts[`${reader ? "pane" : "session"}:${shown}`];
            const style = { left: `${x}%`, top: `${y}%`, width: `${w}%`, height: `${h}%` };

            const act = (event) => {
                const value = event.currentTarget.value;

                event.currentTarget.value = "";

                if (value === "row" || value === "column") {
                    next.splice(index + 1, 0, blank());
                    setGroups(next);
                    replace(path, (node) =>
                        divide(value, node, full ? { mode: "reader" } : single),
                    );
                } else if (value === "close") {
                    next.splice(index, 1);
                    setGroups(next);
                    replace(path, () => null);
                } else if (value === "square") {
                    actions.arrange(square);
                } else if (value === "toggle") {
                    keepDestination(group);
                    setGroups(next);
                    replace(path, () => (reader ? single : { mode: "reader" }));
                } else if (value === "remove") {
                    if (shown === active) {
                        group.tabs.splice(tabs.indexOf(active), 1);
                        choose(group, tabs.at(-1));
                    } else {
                        move(shown, null);
                    }
                } else if (value.startsWith("move:")) {
                    move(shown, next[Number(value.slice(5))]);
                } else if (free.some((item) => item.id === Number(value))) {
                    choose(group, Number(value));
                }
            };

            const drop = (event, before) => {
                if (moving.current) {
                    event.preventDefault();
                    event.stopPropagation();
                    move(moving.current, group, before);
                    moving.current = null;
                }
            };

            return html`<section
                key=${group.key}
                class="workspace-group"
                style=${style}
                aria-label=${`Pane ${index + 1}`}
            >
                <div
                    class="workspace-band"
                    onDragOver=${(event) => moving.current && event.preventDefault()}
                    onDrop=${(event) => drop(event)}
                >
                    <div class="workspace-tabs">
                        ${tabs.map((id) => {
                            const route = paneRoutes[id];
                            const session = sessions.get(route ?? id);
                            const label = route === null ? "Sessions" : session.title;

                            return html`<button
                                key=${id}
                                title=${label}
                                aria-pressed=${shown === id}
                                draggable=${id !== active}
                                onDragStart=${() => (moving.current = id)}
                                onDragEnd=${() => (moving.current = null)}
                                onDrop=${(event) => drop(event, id)}
                                onClick=${() => choose(group, id)}
                            >
                                ${label}
                            </button>`;
                        })}
                    </div>
                    <label class="workspace-options">
                        ${shown ? "+" : "Choose session"}
                        <select aria-label=${`Pane ${index + 1} options`} onChange=${act}>
                            <option value="" disabled selected>Pane ${index + 1}</option>
                            <optgroup label="Layout">
                                ${
                                    leaves.length < 8 &&
                                    html`
                                        <option value="row">Split right</option>
                                        <option value="column">Split below</option>
                                    `
                                }
                                ${!index && html`<option value="square">Four sessions</option>`}
                                ${
                                    index > 0 &&
                                    html`
                                        <option value="toggle" disabled=${reader && full}>
                                            ${reader ? "Make interactive" : "Read only"}
                                        </option>
                                        <option value="close">Close pane</option>
                                    `
                                }
                                ${
                                    shown &&
                                    (index || tabs.length > 1) &&
                                    html` <option value="remove">Close tab</option> `
                                }
                                ${
                                    index > 0 &&
                                    shown &&
                                    next.map(
                                        (item, i) =>
                                            item !== group &&
                                            html`
                                                <option value=${`move:${i}`}>
                                                    Move tab to pane ${i + 1}
                                                </option>
                                            `,
                                    )
                                }
                            </optgroup>
                            <optgroup label="Open tab">
                                ${free.map((item) => html`<option value=${item.id}>${item.title}</option>`)}
                            </optgroup>
                        </select>
                    </label>
                </div>
                <div class="workspace-content">
                    ${
                        index === 0
                            ? html`<${Main}
                                  model=${{ ...model, tabs: false }}
                                  parts=${parts}
                                  column=${column}
                              />`
                            : Part && html`<${Part} key=${shown} />`
                    }
                    ${
                        reader &&
                        shown &&
                        !Part &&
                        html`<p class="plain" role="status">
                            Open a listed session in pane 1 to resume this reader.
                        </p>`
                    }
                </div>
            </section>`;
        }

        return html`
            <${parts.Navigation} />
            <div class="workspace-grid">
                ${leaves.map(tile)}
                ${edges.map(
                    (edge) =>
                        html`<${Divider}
                            key=${edge.path.join(".")}
                            edge=${edge}
                            resize=${(ratio) => replace(edge.path, (node) => ({ ...node, ratio }))}
                        />`,
                )}
            </div>
            <${Panel} model=${model} parts=${parts} column=${column} />
        `;
    }

    pocket.style("pane.css");
    pocket.contribute("workspace", { id: "windows", title: "Workspace", component: Workspace });
    pocket.contribute("workspace", {
        id: "split",
        title: "Split sessions",
        data: { panes: "interactive" },
        component: Split,
    });
    pocket.definePoint("pane", { mode: "slot", title: "Workspace session pane", default: Pane });
}
