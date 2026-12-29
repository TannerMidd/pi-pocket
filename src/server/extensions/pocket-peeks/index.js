// Peek tiles: other sessions' live work beside the open one, as a column or a strip. A tile lists the first few subagents
// at work in its session, a row each with what it does this moment, and counts the rest. The app says which sessions are
// tiles and draws a call that waits with its answer; an element with `data-peek` keeps that session's words live.
import { createAgentTile } from "./agent.js";
import { addButtons } from "./buttons.js";

export const pocketApi = 2;

/** The subagent rows a tile shows, the rest counted under them: a tile stays a glance, however many work. */
const AGENT_ROWS = 3;
/** In the strip, which a phone shares with the conversation: one row and the count. */
const AGENT_ROWS_COMPACT = 1;

export default function setup(pocket) {
    addButtons(pocket);

    const { html, Icon, useEffect, useMemo, useRef, useState } = pocket;
    const AgentTile = createAgentTile(pocket);

    /** The tiles that wait for a person out of view, before and after what shows. */
    function useAwayWaiting(list, key, across) {
        const [away, setAway] = useState({ up: [], down: [] });

        const measure = () => {
            const box = list.current;

            if (!box) {
                return;
            }

            const up = [];
            const down = [];

            const [start, size, scrolled, seen] = across
                ? ["offsetLeft", "offsetWidth", "scrollLeft", "clientWidth"]
                : ["offsetTop", "offsetHeight", "scrollTop", "clientHeight"];

            for (const tile of box.querySelectorAll(".peek.waiting")) {
                const id = Number(tile.dataset.peek);

                if (tile[start] + tile[size] <= box[scrolled] + 4) {
                    up.push(id);
                } else if (tile[start] >= box[scrolled] + box[seen] - 4) {
                    down.push(id);
                }
            }

            setAway((before) =>
                before.up.join() === up.join() && before.down.join() === down.join()
                    ? before
                    : { up, down },
            );
        };

        // Only when the tiles or their states change, or the column scrolls or resizes: not on every update.
        useEffect(measure, [key]);
        useEffect(() => {
            const box = list.current;
            let frame = 0;

            const later = () => {
                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(measure);
            };

            const resized = new ResizeObserver(later);

            box.addEventListener("scroll", later, { passive: true });
            resized.observe(box);

            return () => {
                cancelAnimationFrame(frame);
                box.removeEventListener("scroll", later);
                resized.disconnect();
            };
        }, []);

        return away;
    }

    // ─── Tiles ──────────────────────────────────────────────────────────────────────────

    function Status({ status }) {
        if (status === "running") {
            return html`<span class="peek-run" title="Running">…</span>`;
        }

        return status === "error" ? html`<span class="err" title="Failed">✕</span>` : null;
    }

    /** A line of a tile: a mark column (who or what), then the words, two lines at most. */
    function PeekLine({ line }) {
        const text = (words) => html`<span class="peek-text">${words}</span>`;
        const mark = (sign, look = "") => html`<span class=${`peek-mark ${look}`}>${sign}</span>`;

        switch (line.kind) {
            case "user":
                return html`<div class="peek-line user">
                    ${mark("›")}
                    ${text(html`${line.from && html`<b>${line.from}</b> `}${line.text}`)}
                </div>`;
            case "text":
                return html`<div class="peek-line text">${mark("π", "pi")}${text(line.text)}</div>`;
            case "ask":
                return html`<div class="peek-line cmd">${mark("?")}${text(line.text)}</div>`;
            case "tool":
                return html`<div class="peek-line cmd">
                    ${mark(line.iconPath ? html`<${Icon} path=${line.iconPath} size=${12} />` : line.icon)}
                    ${text(html`${line.text}${" "}<${Status} status=${line.status} />`)}
                </div>`;
            case "shell":
                return html`<div class="peek-line cmd">
                    ${mark(">_")}
                    ${text(html`${line.text}${" "}<${Status} status=${line.status} />`)}
                </div>`;
            case "presented":
                return html`<div class="peek-line presented">
                    ${mark("›")}
                    ${text(html`<b>${line.from}</b>${line.text && html` · ${line.text}`}`)}
                </div>`;
            case "note":
                return html`<div class="peek-line faint">
                    ${mark("⑂")}${text(`${line.from}: ${line.text}`)}
                </div>`;
            case "error":
                return html`<div class="peek-line err">${mark("×")}${text(line.text)}</div>`;
            default:
                return html`<div class="peek-line faint">${mark("")}${text(line.text)}</div>`;
        }
    }

    /**
     * A tile's subagents at work: the first few as rows (those waiting for an approval first), each opening its subagent,
     * and how many more, which opens the board at the first of them.
     */
    function AgentRows({ agents, color, compact, actions }) {
        const shown = agents.slice(0, compact ? AGENT_ROWS_COMPACT : AGENT_ROWS);
        const more = agents.slice(shown.length);
        const waitingMore = more.filter((agent) => agent.state === "waiting").length;
        const waitWords = `${waitingMore} ${waitingMore === 1 ? "needs" : "need"} approval`;

        return html`<div class="agent-tiles" role="group" aria-label="Subagents at work">
            ${shown.map(
                (agent) =>
                    html`<${AgentTile}
                        key=${agent.id}
                        agent=${agent}
                        color=${color}
                        onOpen=${() => actions.open(agent.id)}
                    />`,
            )}
            ${
                more.length > 0 &&
                html`<button
                    class=${`agent-more ${waitingMore > 0 ? "waiting" : ""}`}
                    title="See them all on the subagents board"
                    onClick=${() => actions.board(more[0].id)}
                >
                    <${Icon} name="fork" size=${13} />
                    <span class="agent-more-count">${more.length} more</span>
                    ${waitingMore > 0 && html`<span class="agent-more-wait">${waitWords}</span>`}
                    <${Icon} name="chevron" size=${14} />
                </button>`
            }
        </div>`;
    }

    /** A tile's square, in the shape the session list gives the same state: its folder's color. */
    const SHAPES = {
        waiting: "waiting",
        limited: "limited",
        working: "working",
        failed: "failed",
        "failed-seen": "failed seen",
        done: "fresh",
        idle: "seen",
    };

    /** "a subagent", or how many. */
    const someAgents = (count) => (count === 1 ? "a subagent" : `${count} subagents`);

    /** A tile's state in words. The strip's tiles are too narrow for more than a word or two beside Deny and Allow. */
    function labelOf(tile, look, { steer, compact }) {
        const { agentsWaiting, agentsWorking } = tile;

        switch (look) {
            case "waiting":
                if (compact || tile.waitsItself) {
                    return steer ? "needs you" : "waiting";
                }

                return steer
                    ? `${someAgents(agentsWaiting)} ${agentsWaiting === 1 ? "needs" : "need"} you`
                    : `${someAgents(agentsWaiting)} waiting`;
            case "limited":
                return "waiting to retry";
            case "working":
                return tile.busy || compact ? "working" : `${someAgents(agentsWorking)} working`;
            case "done":
                return "done · new";
            case "failed":
                return "failed · new";
            case "failed-seen":
                return "failed";
            default:
                return tile.justLeft ? "just left" : "pinned";
        }
    }

    /** One tile: a session's name, its last lines, its subagents at work, and the call it waits on with its answer. */
    function Tile({ tile, compact, steer, actions, parts }) {
        const { id, title, color, number, lines, agents } = tile;
        const status = tile.status === "failed" && !tile.unseen ? "failed-seen" : tile.status;
        const label = labelOf(tile, status, { steer, compact });
        const open = () => actions.open(id);
        // The last few lines, which the tile gives two lines of text each.
        const shown = (lines ?? []).slice(compact ? -1 : -3);

        return html`<div
            class=${`peek ${status}`}
            data-part="peek-tile"
            data-state=${tile.status}
            data-peek=${id}
        >
            <button class="peek-head" title=${`Open ${title}`} onClick=${open}>
                <span class="peek-name">
                    <span
                        class=${`state-mark ${SHAPES[status]}`}
                        style=${`--folder:${color}`}
                        aria-hidden="true"
                    ></span>
                    <span class="peek-title">${title}</span>
                    ${number !== null && html`<kbd class="session-num">${number}</kbd>`}
                </span>
                <span class="peek-cwd mono">${tile.folder}</span>
            </button>
            <div class="peek-lines" onClick=${open}>
                ${
                    lines === null && !compact
                        ? html`<span class="peek-skeleton"><i></i><i></i><i></i></span>`
                        : shown.map(
                              (line, index) => html`<${PeekLine} key=${index} line=${line} />`,
                          )
                }
            </div>
            ${
                agents.length > 0 &&
                html`<${AgentRows}
                    agents=${agents}
                    color=${color}
                    compact=${compact}
                    actions=${actions}
                />`
            }
            ${tile.call && html`<div class="peek-ask-host" onClick=${open}><${parts.Call} /></div>`}
            <div class="peek-foot">
                <span class="peek-status">${label}</span>
                ${tile.call && steer && html`<${parts.Answer} />`}
                ${
                    (status === "done" || status === "failed") &&
                    html`<button
                        class="icon-button peek-seen"
                        title="Mark as seen"
                        aria-label="Mark as seen"
                        onClick=${() => actions.seen(id)}
                    >
                        <${Icon} name="check" size=${16} />
                    </button>`
                }
            </div>
        </div>`;
    }

    /**
     * The app draws again at every update while a session streams; a tile draws again only when what it shows changed: its
     * facts stay the same object until then.
     */
    function Place({ tile, compact, steer, actions, parts }) {
        const PeekTile = pocket.usePoint(point);
        const [Call, Answer] = [parts[`call:${tile.id}`], parts[`answer:${tile.id}`]];

        return useMemo(
            () =>
                html`<${PeekTile}
                    tile=${tile}
                    compact=${compact}
                    steer=${steer}
                    actions=${actions}
                    parts=${Object.freeze({ Call, Answer })}
                />`,
            [PeekTile, tile, compact, steer, Call, Answer],
        );
    }

    /** The ways to the calls that wait out of view. */
    function awayJumps(list, away, across, steer) {
        const reveal = (id) =>
            list.current?.querySelector(`[data-peek="${id}"]`)?.scrollIntoView({
                block: "nearest",
                inline: "nearest",
                behavior:
                    document.documentElement.dataset.motion === "reduced" ? "instant" : "smooth",
            });
        const verb = steer ? ["needs you", "need you"] : ["waiting", "waiting"];

        const jump = (ids, side, pick) => {
            if (ids.length === 0) {
                return null;
            }

            const words = `${ids.length} ${verb[ids.length === 1 ? 0 : 1]}`;
            const arrow = { up: "▲", down: "▼", start: "◀", end: "▶" }[side];

            return across
                ? html`<button
                      class=${`peeks-jump ${side}`}
                      title=${words}
                      aria-label=${words}
                      onClick=${() => reveal(pick(ids))}
                  >
                      <span aria-hidden="true">${arrow}</span>
                      <span aria-hidden="true">${ids.length}</span>
                  </button>`
                : html`<button class=${`peeks-jump ${side}`} onClick=${() => reveal(pick(ids))}>
                      ${arrow} ${words}
                  </button>`;
        };

        return html`${jump(away.up, across ? "start" : "up", (ids) => ids.at(-1))}
        ${jump(away.down, across ? "end" : "down", (ids) => ids[0])}`;
    }

    /** The tiles in the app's frame: a column that scrolls, or a strip that is swiped sideways. */
    function Tiles({ model, actions, parts }) {
        const { form, tiles, steer, hideKey } = model;
        const list = useRef(null);
        const across = form === "strip";
        const away = useAwayWaiting(
            list,
            tiles.map((tile) => `${tile.id}:${tile.status}`).join(),
            across,
        );

        return html`
            <div class=${across ? "peek-strip-list" : "peeks-list"} ref=${list}>
                ${tiles.map(
                    (tile) =>
                        html`<${Place}
                            key=${tile.id}
                            tile=${tile}
                            compact=${across}
                            steer=${steer}
                            actions=${actions}
                            parts=${parts}
                        />`,
                )}
                ${
                    !across &&
                    tiles.length === 0 &&
                    html`<div class="peeks-empty">
                        <${Icon} name="tiles" size=${28} />
                        <p>Active, waiting, or pinned sessions appear here.</p>
                        ${hideKey && html`<p class="muted small">${hideKey} to hide</p>`}
                    </div>`
                }
            </div>
            ${awayJumps(list, away, across, steer)}
        `;
    }

    // Another module can draw 1 tile in its own way: it gets the `tile`, and the call it waits on as `parts`.
    const point = pocket.definePoint("tile", {
        mode: "slot",
        title: "Peek tile",
        default: Tile,
    }).id;

    pocket.contribute("peeks", { id: "tiles", title: "Peek tiles", component: Tiles });
}
