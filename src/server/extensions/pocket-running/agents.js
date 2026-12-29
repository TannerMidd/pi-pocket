// The subagents board: one square per subagent and one row per session, the sessions that need you first, and under a
// row a sub-tile for each subagent at work there, saying what it does now; a bar that says how many are in each state
// and filters by it; what needs you in a queue; and the one selected, with Open, Stop, and Dismiss. The arrows move
// between squares and Enter opens one. Phones get one column and a bar at the bottom for the one selected. The app has
// the facts and does what an action names. An element with `data-peek` keeps that subagent's words live.
import { createAgentTile, doingNow, isLive, LABELS, STATES } from "./agent.js";
import { ago } from "./words.js";

/** By state; in each, what waits or works by when it was asked, the rest by when it answered: the newest first. */
const rank = (agent) => STATES.indexOf(agent.state);
const newest = (agent) => (isLive(agent) ? agent.askedAt : agent.answeredAt) ?? 0;
const ordered = (agents) => [...agents].sort((a, b) => rank(a) - rank(b) || newest(b) - newest(a));

/** A subagent's state in words: "Failed · dismissed" for a failure someone dealt with. */
const labelOf = (agent) =>
    `${LABELS[agent.state]}${agent.state === "failed" && agent.dealt ? " · dismissed" : ""}`;

/** A session's sub-tiles on the board before "Show N more": two rows on a wide screen, three in a phone's column. */
const BOARD_TILES = 6;
const BOARD_TILES_PHONE = 3;

/** "2 waiting · 4 working · 2 done": a session's subagents by state, most urgent first. */
function summaryOf(counts) {
    return STATES.filter((state) => counts[state] > 0)
        .map((state) => `${counts[state]} ${state}`)
        .join(" · ");
}

const totalOf = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

/** What a working subagent does now, for the search: only what is known, not a guess. */
const knownNow = (agent) => (isLive(agent) ? (agent.call ?? agent.now ?? "") : "");

/** The line about a subagent: what it does now while it works, else why it failed, else what it was asked. */
function lineOf(agent) {
    if (isLive(agent)) {
        return doingNow(agent);
    }

    return (agent.state === "failed" && agent.error) || agent.asked || "";
}

export function createSubagents(pocket) {
    const { html, Icon, useEffect, useLayoutEffect, usePresence, useRef, useState } = pocket;
    const AgentTile = createAgentTile(pocket);

    /** How long it has worked, or since it ended. */
    function whenOf(agent) {
        if (isLive(agent)) {
            return agent.askedAt === null ? "" : pocket.formatDuration(Date.now() - agent.askedAt);
        }

        return agent.answeredAt === null ? "" : ago(agent.answeredAt);
    }

    const GLYPHS = { waiting: "?", failed: "!", done: "✓", stopped: "–" };

    /** Filtered results name matches, including finished agents that have no live tile. */
    function Cell({ agent, state, dim, named, selected, onPick, onHover }) {
        const label = `${agent.name}, ${labelOf(agent)}`;

        return html`<button
            class=${`board-cell ${state} ${dim ? "dim" : ""} ${selected ? "on" : ""}`}
            data-agent=${agent.id}
            aria-label=${label}
            aria-pressed=${selected}
            title=${label}
            onClick=${() => onPick(agent.id)}
            onMouseEnter=${() => onHover(agent.id)}
            onMouseLeave=${() => onHover(null)}
        >
            <span class="board-cell-core" aria-hidden="true">
                ${state === "failed" && agent.dealt ? "×" : GLYPHS[state]}
            </span>
            ${named && !dim && !isLive(agent) && html`<span class="board-cell-name">${agent.name}</span>`}
        </button>`;
    }

    /** A state's mark: a small square in its color, with "!" when it needs you. */
    function Mark({ state, glyph = true }) {
        return html`<span class=${`board-mark ${state}`} aria-hidden="true">
            ${glyph && (state === "waiting" || state === "failed") && "!"}
        </span>`;
    }

    /** The subagents that need you: waiting for an approval first, then failed with nobody dealing with it yet. */
    function NeedsYou({ needs, titles, selected, onPick }) {
        return html`<div class="board-needs">
            <div class="label">
                Needs attention <span class="board-needs-count">${needs.length}</span>
            </div>
            ${needs.map((agent) => {
                const state = agent.state;

                return html`<button
                    key=${agent.id}
                    class=${`board-need ${state} ${agent.id === selected ? "on" : ""}`}
                    onClick=${() => onPick(agent.id)}
                >
                    <${Mark} state=${state} />
                    <span class="board-need-main">
                        <span class="board-need-head">
                            <b>${agent.name}</b>
                            <span class="board-need-what">
                                ${state === "waiting" ? "Approval" : "Failed"}
                            </span>
                        </span>
                        <span class="board-need-session">${titles.get(agent.session)}</span>
                    </span>
                </button>`;
            })}
        </div>`;
    }

    /** Dismiss a failure: it stays here as failed, and needs nobody. Off while it is asked. */
    function Dismiss({ agent, steer, actions }) {
        return (
            steer &&
            agent.state === "failed" &&
            agent.needsYou &&
            html`<button
                class="button board-dismiss"
                title="It stays here as failed, and no longer needs you"
                disabled=${agent.dismissing}
                onClick=${() => actions.dismiss(agent.id)}
            >
                Dismiss
            </button>`
        );
    }

    /** The selected subagent, in the side panel: where it works, for how long, what it was asked and does now. */
    function Detail({ agent, title, steer, actions }) {
        const state = agent.state;
        const now = isLive(agent);

        return html`<div class="board-detail" data-peek=${agent.id}>
            <div class="board-detail-swap" key=${agent.id}>
                <div class="board-detail-head">
                    <${Mark} state=${state} glyph=${agent.needsYou} />
                    <span class="board-detail-name">${agent.name}</span>
                    <span class=${`board-detail-state ${state}`}>${labelOf(agent)}</span>
                </div>
                <div class="board-facts">
                    <span>Session</span>
                    <button class="board-link" onClick=${() => actions.openSession(agent.session)}>
                        ${title}
                    </button>
                    ${
                        agent.model &&
                        html`<span>Model</span> <span class="board-model">${agent.model}</span>`
                    }
                    <span>${now ? "Running" : "Ended"}</span>
                    <span class="board-when">${whenOf(agent) || "—"}</span>
                    ${
                        agent.asked &&
                        html`<span>Asked</span> <span class="board-asked">${agent.asked}</span>`
                    }
                    ${
                        now &&
                        html`<span>Now</span>
                            <span class=${`board-now ${state}`}>${doingNow(agent)}</span>`
                    }
                    ${
                        state === "failed" &&
                        agent.error &&
                        html`<span>Error</span><span class="board-error">${agent.error}</span>`
                    }
                </div>
                ${agent.reporting && html`<span class="agent-chip">report on its way to Pi</span>`}
                <div class="board-actions">
                    <button class="button primary" onClick=${() => actions.open(agent.id)}>
                        ${state === "waiting" && steer ? "Review approval" : "Open"}
                    </button>
                    ${
                        now &&
                        steer &&
                        html`<button
                            class="button board-stop"
                            onClick=${() => actions.stop(agent.id)}
                        >
                            Stop
                        </button>`
                    }
                    <${Dismiss} key=${agent.id} agent=${agent} steer=${steer} actions=${actions} />
                </div>
            </div>
        </div>`;
    }

    /** Under the squares: what the one under the mouse does, or the selected one when none is. */
    function StatusLine({ agent }) {
        const state = agent && agent.state;

        return html`<div class="board-status">
            ${
                agent
                    ? html`<${Mark} state=${state} glyph=${false} />
                          <span class="board-status-name">${agent.name}</span>
                          <span class="board-status-when">
                              ${isLive(agent) ? whenOf(agent) : `${state} ${whenOf(agent)}`}
                          </span>
                          <span
                              class=${`board-status-line ${state}`}
                              data-peek=${agent.id}
                              key=${agent.id}
                          >
                              ${lineOf(agent)}
                          </span>`
                    : html`<span class="board-status-line"></span>`
            }
            <span class="board-keys">←→↑↓ move · Enter opens</span>
        </div>`;
    }

    /** The selected subagent on a phone: a bar at the bottom, over the list. */
    function DetailBar({ agent, title, steer, actions, leaving = false, onClose }) {
        const state = agent.state;

        return html`<div
            class=${`board-bar ${leaving ? "leaving" : ""}`}
            data-state=${leaving ? "closing" : "open"}
            inert=${leaving || undefined}
            aria-hidden=${leaving ? "true" : undefined}
        >
            <div class="board-bar-swap" data-peek=${agent.id} key=${agent.id}>
                <div class="board-bar-head">
                    <${Mark} state=${state} glyph=${agent.needsYou} />
                    <span class="board-detail-name">${agent.name}</span>
                    <span class=${`board-detail-state ${state}`}>${labelOf(agent)}</span>
                    <span class="board-bar-when">${whenOf(agent)}</span>
                    <button class="board-bar-close" aria-label="Close" onClick=${onClose}>
                        <${Icon} name="close" size=${16} />
                    </button>
                </div>
                <div class="board-bar-session">
                    ${title}${agent.model && html`<span class="board-model"> · ${agent.model}</span>`}
                </div>
                <div class=${`board-bar-line ${state}`}>${lineOf(agent)}</div>
                <div class="board-bar-actions">
                    <button class="button primary" onClick=${() => actions.open(agent.id)}>
                        ${state === "waiting" && steer ? "Review approval" : "Open"}
                    </button>
                    ${
                        isLive(agent) &&
                        steer &&
                        html`<button class="button" onClick=${() => actions.stop(agent.id)}>
                            Stop
                        </button>`
                    }
                    <${Dismiss} key=${agent.id} agent=${agent} steer=${steer} actions=${actions} />
                </div>
            </div>
        </div>`;
    }

    /** The search field: finds subagents by name, what they were asked, what they do now, and why they failed. */
    function Search({ query, setQuery }) {
        return html`<label class=${`board-search ${query ? "filled" : ""}`}>
            <${Icon} name="search" size=${14} />
            <input
                placeholder="Find a subagent or task"
                aria-label="Find a subagent, session or task"
                value=${query}
                onInput=${(event) => setQuery(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.key === "Escape" && query !== "") {
                        // Taken: this Esc clears the search, not the board.
                        event.preventDefault();
                        setQuery("");
                    }
                }}
            />
        </label>`;
    }

    function SubagentsBoard({ model, actions }) {
        const { phone, steer, focus } = model;
        const [filter, setFilter] = useState("all");
        const [query, setQuery] = useState("");
        const [selected, setSelected] = useState(null);
        const [hovered, setHovered] = useState(null);
        // The sessions whose every sub-tile shows, past the first few.
        const [unfolded, setUnfolded] = useState(() => new Set());
        const [, tick] = useState(0);
        const top = useRef(null);
        // What it draws, all of it in the app's frame.
        const box = () => top.current?.parentElement;
        // A subagent to bring into view once its square is drawn: one that the board was opened at.
        const reveal = useRef(null);
        const agents = model.sessions.flatMap((session) => session.agents);
        const titles = new Map(model.sessions.map(({ id, title }) => [id, title]));
        const needle = query.trim().toLowerCase();
        const matches = (agent) =>
            (filter === "all" || agent.state === filter) &&
            (needle === "" ||
                `${titles.get(agent.session) ?? ""} ${agent.name} ${agent.asked ?? ""} ${knownNow(agent)} ${agent.error ?? ""}`
                    .toLowerCase()
                    .includes(needle));

        const filtering = filter !== "all" || needle !== "";

        // One row per session: those with a subagent that needs you first, then the most at work; in each, the squares by
        // state, most urgent first, and the newest first within a state.
        const rows = model.sessions
            .map(({ id, title, color, agents: own, counts }) => ({
                id,
                title,
                color,
                list: ordered(own),
                counts,
                // Failures nobody dealt with always show, so the squares say whether one needs you.
                needs: own.some((agent) => agent.needsYou),
            }))
            .sort(
                (a, b) =>
                    Number(b.needs) - Number(a.needs) ||
                    b.counts.working - a.counts.working ||
                    a.id - b.id,
            );
        const grid = rows.map((row) => row.list.map((agent) => agent.id));
        const byId = new Map(agents.map((agent) => [agent.id, agent]));
        // Every state's count, older finished subagents left off the board included.
        const counts = Object.fromEntries(
            STATES.map((state) => [state, rows.reduce((sum, row) => sum + row.counts[state], 0)]),
        );
        const total = totalOf(counts);
        // What needs you, in the squares' order: waiting for an approval first, then failed with nobody dealing with it.
        const needs = rows
            .flatMap((row) => row.list)
            .filter((agent) => agent.needsYou && matches(agent))
            .sort((a, b) => rank(a) - rank(b));
        const chosen = byId.get(selected) ?? null;
        const [barChosen, barLeaving] = usePresence(phone ? chosen : null, 180);
        const shown = byId.get(hovered) ?? chosen;
        const working = agents.some(isLive);

        // On short phones the detail bar would cover the list, so wait for a tap.
        useLayoutEffect(() => {
            if (phone && matchMedia("(max-height: 600px)").matches) {
                return;
            }

            if (selected === null && grid.length > 0) {
                setSelected(
                    rows.flatMap((row) => row.list).find((agent) => agent.state === "waiting")
                        ?.id ?? grid[0][0],
                );
            }
        }, [grid.length > 0]);

        // Do not leave Stop or Dismiss for an unrelated agent over the new results.
        useLayoutEffect(() => {
            if (chosen && !matches(chosen)) {
                setSelected(null);
            }
        }, [filter, needle]);

        // Opened at one of them: selected, and in view once the board has it.
        useEffect(() => {
            if (focus !== null) {
                setSelected(focus);
                reveal.current = focus;
            }
        }, [focus]);

        useEffect(() => {
            const cell =
                reveal.current === null
                    ? null
                    : box()?.querySelector(`.board-cell[data-agent="${reveal.current}"]`);

            if (cell) {
                reveal.current = null;
                cell.scrollIntoView({ block: "center" });
            }
        });

        // Elapsed times tick while one works.
        useEffect(() => {
            if (!working) {
                return;
            }

            const timer = setInterval(() => tick((count) => count + 1), 1000);

            return () => clearInterval(timer);
        }, [working]);

        // The arrows move between squares, wrapping from row to row; Enter opens the one selected.
        const keys = useRef(null);

        keys.current = (event) => {
            if (event.defaultPrevented || !model.active) {
                return;
            }

            const target = event.target;
            const typing =
                target instanceof HTMLElement &&
                (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

            // Keys in the sidebar are the sidebar's, but for the rail's button that opened the board.
            const aside =
                target instanceof Element &&
                target.closest(".sidebar, .drawer") !== null &&
                !target.classList.contains("rail-agents");

            if (typing || aside || event.altKey || event.ctrlKey || event.metaKey) {
                return;
            }

            if (event.key === "Enter") {
                // On a square, the square: the one that has the focus, whichever is selected. Any other button takes its
                // own Enter (the rail's, which opened the board, closes it); elsewhere, the one selected opens.
                const cell = target instanceof Element ? target.closest(".board-cell") : null;

                if (cell !== null) {
                    const agent = byId.get(Number(cell.getAttribute("data-agent")));

                    if (agent) {
                        event.preventDefault();
                        actions.open(agent.id);
                    }

                    return;
                }

                if (chosen && !(target instanceof HTMLButtonElement)) {
                    event.preventDefault();
                    actions.open(chosen.id);
                }

                return;
            }

            if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
                return;
            }

            event.preventDefault();

            if (grid.length === 0) {
                return;
            }

            const focused = target instanceof Element ? target.closest(".board-cell") : null;
            const current = focused ? Number(focused.dataset.agent) : selected;
            let row = grid.findIndex((ids) => ids.includes(current));
            let column = row === -1 ? 0 : grid[row].indexOf(current);

            if (row === -1) {
                row = 0;
            } else if (event.key === "ArrowRight") {
                if (column < grid[row].length - 1) {
                    column++;
                } else if (row < grid.length - 1) {
                    row++;
                    column = 0;
                }
            } else if (event.key === "ArrowLeft") {
                if (column > 0) {
                    column--;
                } else if (row > 0) {
                    row--;
                    column = grid[row].length - 1;
                }
            } else if (event.key === "ArrowDown" && row < grid.length - 1) {
                row++;
                column = Math.min(column, grid[row].length - 1);
            } else if (event.key === "ArrowUp" && row > 0) {
                row--;
                column = Math.min(column, grid[row].length - 1);
            }

            pick(grid[row][column]);
            // The focus goes with the selection, so what a screen reader says and what Enter opens are the square shown.
            const cell = box()?.querySelector(`.board-cell[data-agent="${grid[row][column]}"]`);

            cell?.focus({ preventScroll: true });
            cell?.scrollIntoView({ block: "nearest" });
        };

        useEffect(() => {
            const onKey = (event) => keys.current(event);

            addEventListener("keydown", onKey);

            return () => removeEventListener("keydown", onKey);
        }, []);

        const pick = (id) => {
            setSelected(id);

            if (!phone) {
                // A long attention queue can put the selected agent's actions below the fold.
                requestAnimationFrame(() =>
                    box()?.querySelector(".board-actions")?.scrollIntoView({ block: "nearest" }),
                );
            }
        };

        const sessionCount = rows.length;
        const legend = [
            { key: "all", label: "All", count: total },
            ...STATES.filter((state) => counts[state] > 0 || state === filter).map((state) => ({
                key: state,
                label: LABELS[state],
                count: counts[state],
            })),
        ];

        const sessionRows = rows.map(({ id, title, color, list, counts: own }) => {
            // Finished long ago and left off the board: counted, not drawn.
            const older = totalOf(own) - list.length;
            // The ones at work now, as sub-tiles: what each does, without opening any of them. The filter and search apply.
            const active = list.filter((agent) => isLive(agent) && matches(agent));
            // The first few, and the selected one wherever it is; the rest a click away.
            const cap = phone ? BOARD_TILES_PHONE : BOARD_TILES;
            const all = unfolded.has(id) || active.length <= cap + 1;
            const tiles = all
                ? active
                : active.filter((agent, index) => index < cap || agent.id === selected);
            const toggle = () =>
                setUnfolded((was) => {
                    const next = new Set(was);

                    if (!next.delete(id)) {
                        next.add(id);
                    }

                    return next;
                });

            return html`<div key=${id} class="board-row">
                <div class="board-row-head">
                    <button
                        class="board-session"
                        title=${`Open ${title}`}
                        onClick=${() => actions.openSession(id)}
                    >
                        <span class="board-session-title">
                            <span class="folder-mark" style=${`--folder:${color}`}></span>
                            <span class="board-session-name">${title}</span>
                        </span>
                        <span class="board-summary">${summaryOf(own)}</span>
                    </button>
                    <div class="board-cells">
                        ${list.map(
                            (agent) =>
                                html`<${Cell}
                                    key=${agent.id}
                                    agent=${agent}
                                    state=${agent.state}
                                    dim=${!matches(agent)}
                                    named=${filtering}
                                    selected=${agent.id === selected}
                                    onPick=${pick}
                                    onHover=${phone ? () => {} : setHovered}
                                />`,
                        )}
                        ${
                            older > 0 &&
                            html`<span
                                class="board-older"
                                title=${`${older} more, finished earlier: open the session to see them`}
                            >
                                +${older}
                            </span>`
                        }
                    </div>
                </div>
                ${
                    active.length > 0 &&
                    html`<div class="board-live" role="group" aria-label="Subagents at work">
                        ${tiles.map(
                            (agent) =>
                                html`<${AgentTile}
                                    key=${agent.id}
                                    agent=${agent}
                                    color=${color}
                                    selected=${agent.id === selected}
                                    onPick=${() => pick(agent.id)}
                                    onOpen=${() => actions.open(agent.id)}
                                />`,
                        )}
                        ${
                            active.length > cap + 1 &&
                            html`<button class="board-live-more" onClick=${toggle}>
                                ${all ? "Show fewer" : `Show ${active.length - tiles.length} more`}
                            </button>`
                        }
                    </div>`
                }
            </div>`;
        });

        const empty = !model.loaded
            ? html`<div class="board-empty">Loading subagents…</div>`
            : agents.length === 0
              ? html`<div class="board-empty board-empty-hero">
                    <span class="board-empty-mark" aria-hidden="true">
                        <${Icon} name="fork" size=${20} />
                    </span>
                    <strong>No subagents yet</strong>
                    <span>
                        Subagents that Pi starts in any session show here, while they work and
                        after.
                    </span>
                </div>`
              : filtering && !agents.some(matches)
                ? html`<div class="board-empty">No matching subagents on this board.</div>`
                : null;

        const about = { steer, actions };

        return html`
            <header class="board-head" ref=${top}>
                <div class="board-title">
                    <h2>Subagents</h2>
                    <div class="board-sub">
                        ${
                            total > 0
                                ? `${total} in ${sessionCount} session${sessionCount === 1 ? "" : "s"}`
                                : "None yet"
                        }
                    </div>
                </div>
                ${!phone && html`<${Search} query=${query} setQuery=${setQuery} />`}
                <button
                    class="icon-button"
                    title="Back to the conversation (Esc)"
                    aria-label="Close"
                    onClick=${actions.close}
                >
                    <${Icon} name="close" />
                </button>
            </header>
            ${
                phone &&
                html`<div class="board-search-row">
                    <${Search} query=${query} setQuery=${setQuery} />
                </div>`
            }
            ${
                agents.length > 0 &&
                html`<div class="board-summary-bar">
                    <div class="board-states" aria-hidden="true">
                        ${STATES.filter((state) => counts[state] > 0).map(
                            (state) =>
                                html`<span
                                    class=${`board-state ${state} ${filter === "all" || filter === state ? "" : "dim"}`}
                                    style=${`flex-grow:${counts[state]}`}
                                    title=${`${counts[state]} ${LABELS[state].toLowerCase()}`}
                                ></span>`,
                        )}
                    </div>
                    <div class="board-legend" role="group" aria-label="Show only">
                        ${legend.map(
                            (item) =>
                                html`<button
                                    key=${item.key}
                                    class=${`board-filter ${item.key} ${filter === item.key ? "on" : ""}`}
                                    aria-pressed=${filter === item.key}
                                    onClick=${() => setFilter(filter === item.key ? "all" : item.key)}
                                >
                                    ${item.label}
                                    <span class="board-filter-count">
                                        ${
                                            item.key !== "all" &&
                                            html`<${Mark} state=${item.key} glyph=${false} />`
                                        }
                                        ${item.count}
                                    </span>
                                </button>`,
                        )}
                    </div>
                </div>`
            }
            ${
                phone
                    ? html`<div class=${`board-list ${barChosen ? "with-bar" : ""}`}>
                              ${empty}
                              ${
                                  needs.length > 0 &&
                                  html`<${NeedsYou}
                                      needs=${needs}
                                      titles=${titles}
                                      selected=${selected}
                                      onPick=${pick}
                                  />`
                              }
                              ${sessionRows}
                          </div>
                          ${
                              barChosen &&
                              html`<${DetailBar}
                                  agent=${barChosen}
                                  ...${about}
                                  title=${titles.get(barChosen.session) ?? ""}
                                  leaving=${barLeaving}
                                  onClose=${() => setSelected(null)}
                              />`
                          }`
                    : html`<div class="board-body">
                          <div class="board-main">
                              <div class="board-map">${empty}${sessionRows}</div>
                              ${agents.length > 0 && html`<${StatusLine} agent=${shown} />`}
                          </div>
                          ${
                              (needs.length > 0 || chosen) &&
                              html`<aside class="board-side">
                                  ${
                                      needs.length > 0 &&
                                      html`<${NeedsYou}
                                          needs=${needs}
                                          titles=${titles}
                                          selected=${selected}
                                          onPick=${pick}
                                      />`
                                  }
                                  ${
                                      chosen &&
                                      html`<${Detail}
                                          agent=${chosen}
                                          ...${about}
                                          title=${titles.get(chosen.session) ?? ""}
                                      />`
                                  }
                              </aside>`
                          }
                      </div>`
            }
        `;
    }

    return SubagentsBoard;
}
