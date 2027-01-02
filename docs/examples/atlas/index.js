// Atlas's browser module: 3 views (the workspace, the session list, home) that share one idea and one person's choices,
// and the workspace adds a button for one of them. Each view is chosen by itself in Appearance → Layout. A view draws
// what Atlas is about, and gives the rest back to the app (`parts`, `BuiltIn`), so search, the row menu, and approvals
// work as before.
import { nowOf, projectsOf, rank, shortAgo, WORDS } from "./projects.js";

export const pocketApi = 2;

const DEFAULTS = { side: "left", focus: false, quiet: 14 };
/** How many sessions of a project the board shows before "more". */
const FEW = 5;
/** A window with its middle marked: only the conversation. */
const FOCUS = "M4 5h16v14H4zM9 9h6v6H9z";

export default function setup(pocket) {
    // An app from before views and personal preferences: nothing to add, and nothing to break.
    if (typeof pocket.contribute !== "function" || typeof pocket.preferences !== "function") {
        return;
    }

    const { html, useLayoutEffect, useState } = pocket;

    pocket.style("atlas.css");

    // ─── A person's choices, read once for all 3 views ───────────────────────

    // `board`: Atlas's home shows now. It has every session, so Atlas's workspace leaves out the list beside it.
    let choices = { ...DEFAULTS, board: false };
    const listeners = new Set();

    const change = (some) => {
        choices = { ...choices, ...some };

        for (const listener of listeners) {
            listener(choices);
        }
    };

    const take = ({ values }) => change({ ...DEFAULTS, ...values });

    const read = () =>
        pocket.preferences().then(take, () => {
            // Offline, or signed out: the defaults stay.
        });

    function useChoices() {
        const [current, setCurrent] = useState(choices);

        useLayoutEffect(() => {
            setCurrent(choices);
            listeners.add(setCurrent);

            return () => listeners.delete(setCurrent);
        }, []);

        return current;
    }

    // ─── Pieces ──────────────────────────────────────────────────────────────

    /** A session's state as a shape and a color; a quiet session keeps the room, so titles line up. */
    const Mark = ({ session }) =>
        html`<span
            class="atlas-mark"
            data-state=${session.needsYou === "ask" ? "waiting" : session.state}
        />`;

    const words = (session) => (session.needsYou === "ask" ? WORDS.waiting : WORDS[session.state]);

    function Row({ session, active, actions }) {
        const said = words(session);

        return html`<button
            type="button"
            class="atlas-row"
            aria-current=${active ? "page" : undefined}
            title=${said ? `${session.title} ${said}` : session.title}
            onClick=${() => actions.open(session.id)}
            onContextMenu=${(event) => {
                event.preventDefault();
                actions.openMenu(session.id);
            }}
        >
            <${Mark} session=${session} />
            <span class="atlas-title">${session.title}</span>
            ${said && html`<span class="atlas-sr">${said}</span>`}
            <time>${shortAgo(session.updatedAt)}</time>
        </button>`;
    }

    // ─── The session list: one group for each project ────────────────────────

    function Project({ project, activeId, actions }) {
        const holds = project.sessions.some((session) => session.id === activeId);
        // Null until the person folds or opens it here: then quiet projects are folded.
        const [chosen, setChosen] = useState(null);
        const open = chosen ?? (holds || !project.quiet);

        return html`<section class="atlas-project">
            <button
                type="button"
                class="atlas-head"
                aria-expanded=${open}
                title=${project.folder}
                onClick=${() => setChosen(!open)}
            >
                <span class="atlas-title">${project.name}</span>
                ${!open && html`<span class="atlas-count">${project.sessions.length}</span>`}
            </button>
            ${
                open &&
                project.sessions.map(
                    (session) =>
                        html`<${Row}
                            key=${session.id}
                            session=${session}
                            active=${session.id === activeId}
                            actions=${actions}
                        />`,
                )
            }
        </section>`;
    }

    function Sessions({ model, actions, parts }) {
        const { quiet } = useChoices();
        // The app's own list finds more than titles, and has its loading and empty states.
        const own = model.query !== "" || !model.loaded || model.sessions.length === 0;

        return html`<div class="atlas-list">
            <${parts.Header} />
            <${parts.Search} />
            ${
                own
                    ? html`<${parts.List} />`
                    : html`<div class="atlas-scroll">
                          ${projectsOf(model.sessions, { quietDays: quiet }).map(
                              (project) =>
                                  html`<${Project}
                                      key=${project.folder}
                                      project=${project}
                                      activeId=${model.activeId}
                                      actions=${actions}
                                  />`,
                          )}
                      </div>`
            }
        </div>`;
    }

    // ─── Home: what needs you, then every project ────────────────────────────

    function BoardProject({ project, actions }) {
        const [all, setAll] = useState(false);
        const rows = all ? project.sessions : project.sessions.slice(0, FEW);
        const rest = project.sessions.length - rows.length;

        return html`<section class="atlas-card">
            <h2 title=${project.folder}>${project.name}</h2>
            ${rows.map(
                (session) =>
                    html`<${Row} key=${session.id} session=${session} actions=${actions} />`,
            )}
            ${
                rest > 0 &&
                html`<button type="button" class="atlas-more" onClick=${() => setAll(true)}>
                    ${rest} more
                </button>`
            }
        </section>`;
    }

    function Home({ model, actions, BuiltIn }) {
        const { quiet } = useChoices();
        const [showQuiet, setShowQuiet] = useState(false);
        const empty = !model.loaded || !model.sessions.some((session) => !session.archived);

        useLayoutEffect(() => {
            change({ board: !empty });

            return () => change({ board: false });
        }, [empty]);

        // Nothing yet, or still loading: the app's own welcome says it best.
        if (empty) {
            return html`<${BuiltIn} />`;
        }

        const now = nowOf(model.sessions);
        const projects = projectsOf(model.sessions, { quietDays: quiet });
        const folded = projects.filter((project) => project.quiet);
        const shown = showQuiet ? projects : projects.filter((project) => !project.quiet);

        return html`<div class="atlas-home">
            <header class="atlas-now">
                <h1 class="atlas-sr">Home</h1>
                ${
                    now.length === 0
                        ? html`<p>All quiet.</p>`
                        : now.map(
                              (session) =>
                                  html`<button
                                      type="button"
                                      class="atlas-live"
                                      key=${session.id}
                                      data-rank=${rank(session)}
                                      onClick=${() => actions.open(session.id)}
                                  >
                                      <strong>${session.title}</strong> ${words(session)}
                                  </button>`,
                          )
                }
            </header>
            <div class="atlas-actions">
                ${
                    actions.newSession &&
                    html`<button class="button primary" onClick=${actions.newSession}>
                        New session
                    </button>`
                }
                <button class="button" onClick=${actions.launcher}>Find</button>
            </div>
            <div class="atlas-board">
                ${shown.map(
                    (project) =>
                        html`<${BoardProject}
                            key=${project.folder}
                            project=${project}
                            actions=${actions}
                        />`,
                )}
            </div>
            ${
                folded.length > 0 &&
                !showQuiet &&
                html`<button type="button" class="atlas-more" onClick=${() => setShowQuiet(true)}>
                    ${folded.length} quiet ${folded.length === 1 ? "project" : "projects"}
                </button>`
            }
        </div>`;
    }

    // ─── The workspace: the list on either side, or away ────────

    function Workspace({ model, parts, BuiltIn }) {
        const { side, focus: away, board } = useChoices();
        const focusable = model.wide && model.route === "session";

        // The top bar (or its menu) has the button only while it does something: beside a session, in a wide window.
        // It goes with this view, a narrower window, or home. The person's preferences keep the choice.
        useLayoutEffect(() => {
            if (!focusable) {
                return undefined;
            }

            const button = pocket.topbar({
                id: "focus",
                title: away ? "Show the session list" : "Hide the session list",
                iconPath: FOCUS,
                run: async () => take(await pocket.preferences({ focus: !away })),
            });

            return () => button.remove();
        }, [focusable, away]);

        // A phone shows one thing at a time already.
        if (!model.wide) {
            return html`<${BuiltIn} />`;
        }

        // Without the list, Sessions in the rail (and Ctrl/⌘+B) opens it over the window: the app sees to that.
        const hidden = model.route === "session" ? away : model.route === "home" && board;
        const list = !hidden && html`<${parts.Sessions} key="list" />`;

        // Keys keep the conversation itself in place, with its scroll and its draft, while the rest moves around it.
        return [
            html`<${parts.Navigation} key="navigation" />`,
            side === "left" && list,
            html`<${parts.Main} key="main" />`,
            html`<${parts.Panel} key="panel" />`,
            side === "right" && list,
        ];
    }

    pocket.contribute("workspace", { id: "workspace", title: "Atlas", component: Workspace });
    pocket.contribute("sessions", { id: "sessions", title: "Atlas projects", component: Sessions });
    pocket.contribute("home", { id: "home", title: "Atlas board", component: Home });

    void read();
    pocket.onPreferences(read);
}
