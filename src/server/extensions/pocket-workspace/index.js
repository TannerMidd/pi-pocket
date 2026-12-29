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

    pocket.contribute("workspace", { id: "windows", title: "Workspace", component: Workspace });
}
