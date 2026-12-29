// What stands over the rows: the list's name with New, the search, and the tabs; and the head of the index.
import { familiesOf } from "./families.js";
import { moveFocus, VISIBLE_SESSION } from "./keys.js";
import { groupOfTab, needleOf, sessionsOf, tabsOf } from "./kit.js";

const APPLE = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
const LAUNCHER_ICON =
    "M5 5h.01M12 5h.01M19 5h.01M5 12h.01M12 12h.01M19 12h.01M5 19h.01M12 19h.01M19 19h.01";
const SCOPES = {
    all: "Find any session",
    work: "Pinned & working",
    attention: "Needs attention",
};

export function createParts(pocket, { app, useFacts, WorkspaceMark }) {
    const { html, Icon, Slide, useLayoutEffect, useMemo, useRef, useSlide, useState } = pocket;

    /** Say when the rows can be stale, without drawing the list again on each reconnect. */
    function Count({ count, hidden }) {
        const [connection, setConnection] = useState(() => app().connection());

        useLayoutEffect(() => app().subscribe(() => setConnection(app().connection())), []);

        if (connection !== "open") {
            return html`<span
                class="sessions-count offline"
                role="status"
                title="Showing the last known session states"
                >${connection === "closed" ? "Offline" : "Connecting…"}</span
            >`;
        }

        return hidden ? null : html`<span class="sessions-count">${count}</span>`;
    }

    /** What the list shows, and the way to another workspace. `children`: that the connection is lost. */
    function WorkspaceTitle({ workspace, children }) {
        const name = workspace?.name ?? "All sessions";

        return html`<button
            class="workspace-title"
            data-part="workspace-title"
            aria-haspopup="dialog"
            aria-label=${`${name}. Change workspace`}
            title=${`${name} · Change workspace`}
            onClick=${() => app().chooseWorkspace()}
        >
            ${workspace && html`<${WorkspaceMark} item=${workspace} />`}
            <span class="workspace-title-name">${name}</span>
            <${Icon} name="down" size=${14} />
            ${children}
        </button>`;
    }

    function Header({ model, actions }) {
        const facts = useFacts();
        const { grouped, workspace, startHint } = facts;
        const needle = needleOf(model.query);
        const sessions = sessionsOf(facts, needle);
        const count = sessions.filter(({ archived }) => !archived).length;
        // The empty list has its own New.
        const first =
            sessions.length === 0 &&
            !workspace &&
            needle === "" &&
            tabsOf(facts, model.tab).tab !== "archived" &&
            !app()
                .filters()
                .some((filter) => filter.on) &&
            Boolean(actions.newSession);

        return html`<div class="sessions-head">
            ${
                grouped
                    ? html`<${WorkspaceTitle} workspace=${workspace}>
                          <${Count} hidden=${true} />
                      <//>`
                    : html`<span class="sessions-summary">
                          <span class="sessions-name" data-part="session-list-title">Sessions</span>
                          <${Count} count=${count} hidden=${first} />
                      </span>`
            }
            ${
                actions.newSession &&
                !first &&
                html`<button
                    class="new-button"
                    aria-label="New session"
                    title=${`New session${startHint}`}
                    onClick=${() => actions.newSession()}
                >
                    <${Icon} name="plus" size=${14} />
                    <span>New</span>
                </button>`
            }
        </div>`;
    }

    function IndexHeader({ model: { scope }, actions }) {
        const { sessions } = useFacts();
        const lead = familiesOf(sessions).get(Number(scope))?.session;

        return html`<header class="family-head">
            <button
                class="button"
                aria-label="Back from session index"
                onClick=${() => actions.back()}
            >
                <${Icon} name="back" size=${16} /> Back
            </button>
            <p>${Number(scope) ? "Linked sessions" : "Session index"}</p>
            <h1 class="family-heading" tabindex="-1">
                ${SCOPES[scope] ?? lead?.title ?? "Linked sessions"}
            </h1>
        </header>`;
    }

    /** What modules add beside the search (`pocket.sessionFilter`). */
    const FilterButton = ({ filter: { key, title, badge, on, iconPath, run } }) =>
        html`<button
            key=${key}
            class=${`search-filter badge-host ${on ? "on" : ""}`}
            data-part="session-filter"
            data-state=${on ? "on" : "off"}
            title=${[title, badge].filter(Boolean).join(", ")}
            aria-label=${[title, badge, on ? "on" : ""].filter(Boolean).join(", ")}
            onClick=${(event) => {
                event.preventDefault();
                run();
            }}
        >
            <${Icon} path=${iconPath} size=${14} />
            ${badge !== "" && html`<span class="badge">${badge}</span>`}
        </button>`;

    function Search({ model: { query, scope }, actions }) {
        const facts = useFacts();
        const family = Boolean(Number(scope));
        const firstOf = (event) =>
            event.currentTarget.closest(".sessions")?.querySelector(VISIBLE_SESSION);

        const onKeyDown = (event) => {
            if (event.isComposing) {
                return;
            }

            if (event.key === "ArrowDown") {
                const first = firstOf(event);

                if (first) {
                    event.preventDefault();
                    first.focus();
                }
            } else if (event.key === "Enter") {
                event.preventDefault();

                const first = firstOf(event);

                if (scope === undefined && needleOf(query) !== "") {
                    first?.click();
                } else {
                    first?.focus();
                }
            } else if (event.key === "Escape" && query !== "") {
                // Taken: this Esc clears the search, not the selection.
                event.preventDefault();
                actions.search("");
            }
        };

        const openLauncher = (event) => {
            event.preventDefault();
            app().launcher();
        };

        return html`<label class=${`search ${query ? "filled" : ""}`} data-part="session-search">
            <${Icon} name="search" size=${14} />
            <input
                data-family-open="search"
                placeholder=${family ? "Search this family" : facts.workspace && scope === undefined ? "Search all sessions" : "Search titles or folders"}
                title="Search titles, folders, models and other session details, not messages"
                aria-label=${family ? "Search this family" : "Search sessions"}
                value=${query}
                onInput=${(event) => actions.search(event.currentTarget.value)}
                onKeyDown=${onKeyDown}
            />
            ${
                query
                    ? html`<button
                          class="search-clear"
                          aria-label="Clear"
                          onClick=${() => actions.search("")}
                      >
                          <${Icon} name="close" size=${13} />
                      </button>`
                    : html`<span
                              class="search-keys"
                              title="Launcher"
                              aria-hidden="true"
                              onClick=${openLauncher}
                          >
                              ${APPLE ? "⌘K" : "Ctrl K"}
                          </span>
                          <button
                              class="search-launcher"
                              title="Launcher"
                              aria-label="Open the launcher"
                              onClick=${openLauncher}
                          >
                              <${Icon} path=${LAUNCHER_ICON} size=${18} stroke=${3.5} />
                          </button>`
            }
            ${app()
                .filters()
                .map((filter) => html`<${FilterButton} key=${filter.key} filter=${filter} />`)}
        </label>`;
    }

    /** Which filters of modules narrow the list, and the way to each. */
    function FilterNote() {
        useFacts();

        const on = app()
            .filters()
            .filter((filter) => filter.on);

        return (
            on.length > 0 &&
            html`<div class="filter-note" data-part="session-filter-note" role="status">
                <span>Filtered by</span>
                ${on.map(
                    ({ key, title, run }) =>
                        html`<button
                            key=${key}
                            class="filter-note-item"
                            title=${`Change or clear: ${title}`}
                            aria-label=${`Filtered by ${title}. Change or clear it`}
                            onClick=${() => run()}
                        >
                            <b>${title}</b>
                            <span class="filter-note-change">Change</span>
                        </button>`,
                )}
            </div>`
        );
    }

    /**
     * The marker under the open tab, measured again when `at` changes and as the tabs resize: in a component of its own,
     * so that a sidebar's drag draws only the marker at every frame.
     */
    const TabMarker = ({ tabs, at }) =>
        html`<${Slide} box=${useSlide(tabs, "button.on", "x", at)} axis="x" />`;

    function Tab({ id, label, icon, on, needs, canSteer, onClick }) {
        const who = `${needs === 1 ? "needs" : "need"} ${canSteer ? "you" : "attention"}`;

        return html`<button
            role="tab"
            data-part="session-tab"
            data-tab=${id}
            aria-selected=${on}
            aria-label=${needs > 0 ? `${label}, ${needs} ${who}` : label}
            title=${needs > 0 ? `${label} (${needs})` : label}
            class=${on ? "on" : ""}
            onClick=${onClick}
        >
            <${Icon} name=${icon} size=${14} />
            ${id !== "archived" && html`<span class="tab-label">${label}</span>`}
            ${
                needs > 0 &&
                html`<span
                    class="tab-count"
                    data-part="session-tab-count"
                    data-short=${needs > 99 ? "99+" : undefined}
                    aria-hidden="true"
                >
                    <span>${needs}</span>
                </span>`
            }
        </button>`;
    }

    function Tabs({ model, actions }) {
        const facts = useFacts();
        const row = useRef(null);
        const { tabs, tab } = tabsOf(facts, model.tab);
        const sessions = sessionsOf(facts, needleOf(model.query));
        const needs = useMemo(
            () => sessions.filter(({ needsYou }) => needsYou !== null).length,
            [facts.sessions, sessions.length],
        );
        const byWorkspace = facts.grouped && !facts.workspace;

        const choose = (next) => {
            actions.show(next);

            if (next !== "archived") {
                app().setGroup(groupOfTab(next));
            }
        };

        return html`<div
                class="session-tabs"
                data-part="session-tabs"
                role="tablist"
                aria-label="Session views"
                onKeyDown=${moveFocus}
                ref=${row}
            >
                ${tabs.map(
                    ([id, name, icon]) =>
                        html`<${Tab}
                            key=${id}
                            id=${id}
                            label=${id === "folders" && byWorkspace ? "Workspaces" : name}
                            icon=${icon}
                            on=${tab === id}
                            needs=${id === "priority" ? needs : 0}
                            canSteer=${facts.canSteer}
                            onClick=${() => choose(id)}
                        />`,
                )}
                <${TabMarker} tabs=${row} at=${`${tab}:${needs}:${tabs.length}:${byWorkspace}`} />
            </div>
            <${FilterNote} />`;
    }

    return { Header, IndexHeader, Search, Tabs, FilterNote };
}
