// The subagents board: every subagent in every session, in the conversation's place while it is open. One square per
// subagent and one row per session, the sessions that need you first, and under a row a sub-tile for each subagent at
// work there, saying what it does now; a bar that says how many are in each state and filters by it; what needs you
// (approvals, and failures nobody has dealt with) in a queue; and the one selected, with Open, Stop, and Dismiss. The
// arrows move between squares and Enter opens one. Phones get one column and a bar at the bottom for the one selected.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { nowDoing } from "./agent-now.js";
import { AgentTile } from "./agent-tile.js";
import { folderColor } from "./avatar.js";
import { useBack } from "./back.js";
import { useOnScreen } from "./peeks.js";
import { useBoardFocus } from "./running-board.js";
import { fromServer } from "./seen.js";
import { api, attempt, canSteer, navigate, notify, store } from "./store.js";
import {
    dismiss,
    elapsed,
    modelText,
    ordered,
    seeFailure,
    showHidden,
    stateOf,
    unresolved,
} from "./subagents.js";
import { html, Icon, timeAgo, usePresence } from "./ui.js";

/** The states, most urgent first: the order of the bar, the legend, the squares, and the sessions' summaries. */
const STATES = ["waiting", "failed", "working", "stopped", "done"];

const LABELS = {
    waiting: "Approval",
    failed: "Failed",
    working: "Working",
    stopped: "Stopped",
    done: "Done",
};

/** Where a subagent is on the board: waiting for an approval comes first, as it is working but held up. */
const boardState = (agent) => (agent.waiting ? "waiting" : stateOf(agent));

const live = (state) => state === "working" || state === "waiting";

/** What needs you: an approval it waits for, or a failure nobody has dealt with (seen or dismissed). */
const needsYou = (agent) => boardState(agent) === "waiting" || unresolved(agent);

/** A subagent's state in words: "Failed · dismissed" for a failure someone dealt with. */
const labelOf = (agent) =>
    `${LABELS[boardState(agent)]}${boardState(agent) === "failed" && agent.dealt ? " · dismissed" : ""}`;

/** The board goes to one column below this width, as sheets come up from the bottom. */
const PHONE = matchMedia("(max-width: 699px)");

// While the board shows, this tab gets every subagent with each session list: the server is told which connection
// wants them, again on each new one (a reconnect or a restart; a session switch keeps the connection), and when the
// board closes.
let told = null;
/** Numbers each request, so the server drops one that arrives after a newer one. */
let seq = 0;

/** Tell the server whether this tab's connection wants every subagent, when that changed. */
function sync(state) {
    const wanted = state.board === "subagents" && state.streamId ? state.streamId : null;

    if (wanted === told) {
        return;
    }

    if (told !== null) {
        api("subagents", { connection: told, on: false, seq: ++seq }).catch(() => {});
    }

    told = wanted;

    // A request lost with the network is asked again on the connection that follows; one that failed while the
    // connection stayed, again in a moment.
    if (wanted !== null) {
        api("subagents", { connection: wanted, on: true, seq: ++seq }).catch(() => {
            if (told === wanted) {
                told = null;
                setTimeout(() => sync(store.state), 2000);
            }
        });
    }
}

store.subscribe(sync);

/** A session's sub-tiles on the board before "Show N more": two rows on a wide screen, three in a phone's column. */
const BOARD_TILES = 6;
const BOARD_TILES_PHONE = 3;

/** Close the board: back to the conversation, or the home screen, it took the place of. */
export const closeBoard = () => store.set({ board: false, boardAgents: null });

/** "2 waiting · 4 working · 2 done": a session's subagents by state, most urgent first. */
function summaryOf(counts) {
    return STATES.filter((state) => counts[state] > 0)
        .map((state) => `${counts[state]} ${state}`)
        .join(" · ");
}

const totalOf = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

/**
 * A session's subagents by state. The board leaves out a session's oldest finished ones (the server's
 * `BOARD_FINISHED`), which the session list still counts (`known`): never fewer than the squares, as the two lists
 * can arrive a moment apart.
 */
function countOf(list, known) {
    const counts = Object.fromEntries(STATES.map((state) => [state, 0]));

    for (const agent of list) {
        counts[boardState(agent)]++;
    }

    for (const state of STATES) {
        counts[state] = Math.max(counts[state], known?.[state] ?? 0);
    }

    return counts;
}

/** How long ago something ended, as the board says it: "14m ago", "just now", or the day, a month on. */
function ago(server) {
    // The server's clock, on this device's.
    const ms = fromServer(server);

    if (Date.now() - ms >= 30 * 86_400_000) {
        return `on ${new Date(ms).toLocaleDateString()}`;
    }

    const when = timeAgo(ms);

    return when === "now" ? "just now" : `${when} ago`;
}

/** What a subagent does now: the call waiting for an approval, or what its peek shows. */
function nowOf(agent) {
    if (agent.waiting && agent.approval) {
        return `Waiting for approval: ${agent.approval.tool} ${agent.approval.subject}`.trim();
    }

    return nowDoing(agent);
}

/** What a working subagent does now, for the search: only what is known (an approval, or its peek), not a guess. */
function knownNow(agent) {
    const state = boardState(agent);

    if (!live(state) || (!agent.waiting && !store.state.peeks?.[agent.conversationId])) {
        return "";
    }

    return nowOf(agent);
}

/** The line about a subagent: what it does now while it works, else why it failed, else what it was asked. */
function lineOf(agent) {
    const state = boardState(agent);

    if (live(state)) {
        return nowOf(agent);
    }

    return (state === "failed" && agent.error) || agent.asked || "";
}

/** How long it has worked, or since it ended. */
function whenOf(agent) {
    if (live(boardState(agent))) {
        return agent.askedAt ? elapsed(agent.askedAt) : "";
    }

    return agent.answeredAt ? ago(agent.answeredAt) : "";
}

const GLYPHS = { waiting: "?", failed: "!", done: "✓", stopped: "–" };

/** Filtered results name matches, including finished agents that have no live tile. */
function Cell({ agent, state, dim, named, selected, onPick, onHover }) {
    const label = `${agent.name}, ${labelOf(agent)}`;

    return html`<button
        class=${`board-cell ${state} ${dim ? "dim" : ""} ${selected ? "on" : ""}`}
        data-agent=${agent.conversationId}
        aria-label=${label}
        aria-pressed=${selected}
        title=${label}
        onClick=${() => onPick(agent.conversationId)}
        onMouseEnter=${() => onHover(agent.conversationId)}
        onMouseLeave=${() => onHover(null)}
    >
        <span class="board-cell-core" aria-hidden="true">
            ${state === "failed" && agent.dealt ? "×" : GLYPHS[state]}
        </span>
        ${named && !dim && !live(state) && html`<span class="board-cell-name">${agent.name}</span>`}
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
            const state = boardState(agent);

            return html`<button
                key=${agent.conversationId}
                class=${`board-need ${state} ${agent.conversationId === selected ? "on" : ""}`}
                onClick=${() => onPick(agent.conversationId)}
            >
                <${Mark} state=${state} />
                <span class="board-need-main">
                    <span class="board-need-head">
                        <b>${agent.name}</b>
                        <span class="board-need-what">
                            ${state === "waiting" ? "Approval" : "Failed"}
                        </span>
                    </span>
                    <span class="board-need-session">${titles.get(agent.id)}</span>
                </span>
            </button>`;
        })}
    </div>`;
}

/** Stop a subagent that works or waits. */
const stop = (agent) => attempt(() => api(`c/${agent.conversationId}/abort`, {}));

/**
 * Open a subagent's conversation, where an approval it waits for can be answered; a failure it shows is seen there,
 * and one hidden from its session's bar shows there again. Before the board closes, while its subagents are known.
 */
function open(agent) {
    seeFailure(agent);
    showHidden(agent);
    closeBoard();
    navigate(agent.conversationId);
}

/**
 * Dismiss a failure: dealt with, it no longer needs anyone, here and in the session list. Off while it is asked, and
 * once dismissed until the board shows it; refused because it failed again since, it says so.
 */
function Dismiss({ agent }) {
    // The failure (by its time) it asked to dismiss: a newer one turns it back on.
    const [asked, setAsked] = useState(null);

    if (!unresolved(agent) || !canSteer()) {
        return null;
    }

    const failure = agent.answeredAt ?? 0;

    const run = async () => {
        setAsked(failure);
        const answer = await attempt(() => dismiss(agent));

        if (answer?.dismissed !== true) {
            setAsked(null);
        }

        if (answer?.newer === true) {
            notify("info", `Not dismissed: ${agent.name} failed again since.`);
        }
    };

    return html`<button
        class="button board-dismiss"
        title="It stays here as failed, and no longer needs you"
        disabled=${asked === failure}
        onClick=${run}
    >
        Dismiss
    </button>`;
}

function openSession(id) {
    closeBoard();
    navigate(id);
}

/** The selected subagent, in the side panel: where it works, for how long, what it was asked and does now. */
function Detail({ agent, title }) {
    const state = boardState(agent);
    const now = live(state);

    return html`<div class="board-detail" data-peek=${agent.conversationId}>
        <div class="board-detail-swap" key=${agent.conversationId}>
            <div class="board-detail-head">
                <${Mark} state=${state} glyph=${needsYou(agent)} />
                <span class="board-detail-name">${agent.name}</span>
                <span class=${`board-detail-state ${state}`}>${labelOf(agent)}</span>
            </div>
            <div class="board-facts">
                <span>Session</span>
                <button class="board-link" onClick=${() => openSession(agent.id)}>${title}</button>
                ${
                    agent.runsOn &&
                    html`<span>Model</span>
                        <span class="board-model">${modelText(agent)}</span>`
                }
                <span>${now ? "Running" : "Ended"}</span>
                <span class="board-when">${whenOf(agent) || "—"}</span>
                ${
                    agent.asked &&
                    html`<span>Asked</span>
                        <span class="board-asked">${agent.asked}</span>`
                }
                ${
                    now &&
                    html`<span>Now</span>
                        <span class=${`board-now ${state}`}>${nowOf(agent)}</span>`
                }
                ${
                    state === "failed" &&
                    agent.error &&
                    html`<span>Error</span><span class="board-error">${agent.error}</span>`
                }
            </div>
            ${agent.reporting && html`<span class="agent-chip">report on its way to Pi</span>`}
            <div class="board-actions">
                <button class="button primary" onClick=${() => open(agent)}>
                    ${state === "waiting" && canSteer() ? "Review approval" : "Open"}
                </button>
                ${
                    now &&
                    canSteer() &&
                    html`<button class="button board-stop" onClick=${() => stop(agent)}>Stop</button>`
                }
                <${Dismiss} key=${agent.conversationId} agent=${agent} />
            </div>
        </div>
    </div>`;
}

/** Under the squares: what the one under the mouse does, or the selected one when none is. */
function StatusLine({ agent }) {
    const state = agent && boardState(agent);

    return html`<div class="board-status">
        ${
            agent
                ? html`<${Mark} state=${state} glyph=${false} />
                      <span class="board-status-name">${agent.name}</span>
                      <span class="board-status-when">
                          ${live(state) ? whenOf(agent) : `${state} ${whenOf(agent)}`}
                      </span>
                      <span
                          class=${`board-status-line ${state}`}
                          data-peek=${agent.conversationId}
                          key=${agent.conversationId}
                      >
                          ${lineOf(agent)}
                      </span>`
                : html`<span class="board-status-line"></span>`
        }
        <span class="board-keys">←→↑↓ move · Enter opens</span>
    </div>`;
}

/** The selected subagent on a phone: a bar at the bottom, over the list. */
function DetailBar({ agent, title, leaving = false, onClose }) {
    const state = boardState(agent);

    return html`<div
        class=${`board-bar ${leaving ? "leaving" : ""}`}
        data-peek=${agent.conversationId}
        data-state=${leaving ? "closing" : "open"}
        inert=${leaving || undefined}
        aria-hidden=${leaving ? "true" : undefined}
    >
        <div class="board-bar-swap" key=${agent.conversationId}>
            <div class="board-bar-head">
                <${Mark} state=${state} glyph=${needsYou(agent)} />
                <span class="board-detail-name">${agent.name}</span>
                <span class=${`board-detail-state ${state}`}>${labelOf(agent)}</span>
                <span class="board-bar-when">${whenOf(agent)}</span>
                <button class="board-bar-close" aria-label="Close" onClick=${onClose}>
                    <${Icon} name="close" size=${16} />
                </button>
            </div>
            <div class="board-bar-session">
                ${title}${agent.runsOn && html`<span class="board-model"> · ${modelText(agent)}</span>`}
            </div>
            <div class=${`board-bar-line ${state}`}>${lineOf(agent)}</div>
            <div class="board-bar-actions">
                <button class="button primary" onClick=${() => open(agent)}>
                    ${state === "waiting" && canSteer() ? "Review approval" : "Open"}
                </button>
                ${
                    live(state) &&
                    canSteer() &&
                    html`<button class="button" onClick=${() => stop(agent)}>Stop</button>`
                }
                <${Dismiss} key=${agent.conversationId} agent=${agent} />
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

/** Re-render when a media query starts or stops matching. */
function useMatches(query) {
    const [matches, setMatches] = useState(query.matches);

    useEffect(() => {
        const change = () => setMatches(query.matches);

        query.addEventListener("change", change);

        return () => query.removeEventListener("change", change);
    }, []);

    return matches;
}

export function SubagentsBoard() {
    const { boardAgents, sessions } = store.state;
    const phone = useMatches(PHONE);
    const [filter, setFilter] = useState("all");
    const [query, setQuery] = useState("");
    const [selected, setSelected] = useState(null);
    const [hovered, setHovered] = useState(null);
    // The sessions whose every sub-tile shows, past the first few.
    const [unfolded, setUnfolded] = useState(() => new Set());
    const [, tick] = useState(0);
    const box = useRef(null);
    // A subagent to bring into view once its square is drawn: one a peek tile's "N more" asked for.
    const reveal = useRef(null);
    const { boardFocus } = store.state;
    const agents = boardAgents ?? [];
    const titles = new Map(sessions.map((session) => [session.id, session.title ?? "New session"]));
    const cwds = new Map(sessions.map((session) => [session.id, session.cwd]));
    const known = new Map(sessions.map((session) => [session.id, session.subagents]));
    const needle = query.trim().toLowerCase();
    const matches = (agent) =>
        (filter === "all" || boardState(agent) === filter) &&
        (needle === "" ||
            `${titles.get(agent.id) ?? ""} ${agent.name} ${agent.asked ?? ""} ${knownNow(agent)} ${agent.error ?? ""}`
                .toLowerCase()
                .includes(needle));

    const filtering = filter !== "all" || needle !== "";

    // One row per session: those with a subagent that needs you first, then the most at work; in each, the squares by
    // state, most urgent first, and the newest first within a state.
    const bySession = new Map();

    for (const agent of agents) {
        bySession.set(agent.id, [...(bySession.get(agent.id) ?? []), agent]);
    }

    const rows = [...bySession.entries()]
        .map(([id, list]) => ({
            id,
            list: ordered(list).sort(
                (a, b) => STATES.indexOf(boardState(a)) - STATES.indexOf(boardState(b)),
            ),
            counts: countOf(list, known.get(id)),
            // Failures nobody dealt with always show, so the squares say whether one needs you.
            needs: list.some(needsYou),
        }))
        .sort(
            (a, b) =>
                Number(b.needs) - Number(a.needs) ||
                b.counts.working - a.counts.working ||
                a.id - b.id,
        );
    const grid = rows.map((row) => row.list.map((agent) => agent.conversationId));
    const byId = new Map(agents.map((agent) => [agent.conversationId, agent]));
    // Every state's count, older finished subagents left off the board included.
    const counts = Object.fromEntries(
        STATES.map((state) => [state, rows.reduce((sum, row) => sum + row.counts[state], 0)]),
    );
    const total = totalOf(counts);
    // What needs you, in the squares' order: waiting for an approval first, then failed with nobody dealing with it.
    const needs = rows
        .flatMap((row) => row.list)
        .filter((agent) => needsYou(agent) && matches(agent))
        .sort((a, b) => STATES.indexOf(boardState(a)) - STATES.indexOf(boardState(b)));
    const chosen = byId.get(selected) ?? null;
    const [barChosen, barLeaving] = usePresence(phone ? chosen : null, 180);
    const shown = byId.get(hovered) ?? chosen;
    const working = agents.some((agent) => live(boardState(agent)));

    useBack(true, closeBoard);
    useBoardFocus(box);
    // What the subagents at work do now, each sub-tile's own peek, and the selected and hovered ones': their peeks,
    // while they show.
    useOnScreen(box);

    // On short phones the detail bar would cover the list, so wait for a tap.
    useLayoutEffect(() => {
        if (phone && matchMedia("(max-height: 600px)").matches) {
            return;
        }

        if (selected === null && grid.length > 0) {
            setSelected(
                rows.flatMap((row) => row.list).find((agent) => agent.waiting)?.conversationId ??
                    grid[0][0],
            );
        }
    }, [grid.length > 0]);

    // Do not leave Stop or Dismiss for an unrelated agent over the new results.
    useLayoutEffect(() => {
        if (chosen && !matches(chosen)) {
            setSelected(null);
        }
    }, [filter, needle]);

    // A peek tile's "N more" opens the board at the first it left out: selected, and in view once the board has it.
    useEffect(() => {
        if (boardFocus === undefined || boardFocus === null) {
            return;
        }

        setSelected(boardFocus);
        reveal.current = boardFocus;
        store.set({ boardFocus: null });
    }, [boardFocus]);

    useEffect(() => {
        const cell =
            reveal.current === null
                ? null
                : box.current?.querySelector(`.board-cell[data-agent="${reveal.current}"]`);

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

    // The arrows move between squares, wrapping from row to row; Enter opens the one selected; Esc closes the board.
    const keys = useRef(null);

    keys.current = (event) => {
        if (event.defaultPrevented || store.state.sheet || store.state.launcher) {
            return;
        }

        const target = event.target;
        const typing =
            target instanceof HTMLElement &&
            (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

        if (event.key === "Escape") {
            event.preventDefault();
            closeBoard();

            return;
        }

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
                    open(agent);
                }

                return;
            }

            if (chosen && !(target instanceof HTMLButtonElement)) {
                event.preventDefault();
                open(chosen);
            }

            return;
        }

        // Alt with an arrow stays the app's: Alt+↑/↓ switches sessions.
        if (
            event.altKey ||
            !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
        ) {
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
        const cell = box.current?.querySelector(`.board-cell[data-agent="${grid[row][column]}"]`);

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
                box.current?.querySelector(".board-actions")?.scrollIntoView({ block: "nearest" }),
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

    const sessionRows = rows.map(({ id, list, counts: own }) => {
        // Finished long ago and left off the board: counted, not drawn.
        const older = totalOf(own) - list.length;
        const title = titles.get(id) ?? `Session ${id}`;
        const folder = folderColor(cwds.get(id));
        // The ones at work now, as sub-tiles: what each does, without opening any of them. The filter and search apply.
        const active = list.filter((agent) => live(boardState(agent)) && matches(agent));
        // The first few, and the selected one wherever it is; the rest a click away.
        const cap = phone ? BOARD_TILES_PHONE : BOARD_TILES;
        const all = unfolded.has(id) || active.length <= cap + 1;
        const tiles = all
            ? active
            : active.filter((agent, index) => index < cap || agent.conversationId === selected);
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
                    onClick=${() => openSession(id)}
                >
                    <span class="board-session-title">
                        <span class="folder-mark" style=${`--folder:${folder}`}></span>
                        <span class="board-session-name">${title}</span>
                    </span>
                    <span class="board-summary">${summaryOf(own)}</span>
                </button>
                <div class="board-cells">
                    ${list.map(
                        (agent) => html`<${Cell}
                            key=${agent.conversationId}
                            agent=${agent}
                            state=${boardState(agent)}
                            dim=${!matches(agent)}
                            named=${filtering}
                            selected=${agent.conversationId === selected}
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
                        (agent) => html`<${AgentTile}
                            key=${agent.conversationId}
                            agent=${agent}
                            folder=${folder}
                            selected=${agent.conversationId === selected}
                            onActivate=${() => pick(agent.conversationId)}
                            onOpen=${() => open(agent)}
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

    const empty =
        boardAgents === null
            ? html`<div class="board-empty">Loading subagents…</div>`
            : agents.length === 0
              ? html`<div class="board-empty board-empty-hero">
                    <span class="board-empty-mark" aria-hidden="true">
                        <${Icon} name="fork" size=${20} />
                    </span>
                    <strong>No subagents yet</strong>
                    <span>
                        Subagents that Pi starts in any session show here, while they work and after.
                    </span>
                </div>`
              : filtering && !agents.some(matches)
                ? html`<div class="board-empty">No matching subagents on this board.</div>`
                : null;

    return html`<section
        class=${`board ${phone ? "phone" : ""}`}
        data-part="subagents-board"
        ref=${box}
        tabindex="-1"
        aria-label="Subagents in every session"
    >
        <header class="board-head">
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
                onClick=${closeBoard}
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
                        (state) => html`<span
                            class=${`board-state ${state} ${filter === "all" || filter === state ? "" : "dim"}`}
                            style=${`flex-grow:${counts[state]}`}
                            title=${`${counts[state]} ${LABELS[state].toLowerCase()}`}
                        ></span>`,
                    )}
                </div>
                <div class="board-legend" role="group" aria-label="Show only">
                    ${legend.map(
                        (item) => html`<button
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
                          title=${titles.get(barChosen.id) ?? ""}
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
                                      title=${titles.get(chosen.id) ?? ""}
                                  />`
                              }
                          </aside>`
                      }
                  </div>`
        }
    </section>`;
}
