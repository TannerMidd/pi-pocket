// Peek tiles: other sessions' live work beside the open one, off until turned on (the top bar's tiles button, Alt+P,
// /peek, the launcher, or Appearance). Wide screens show a column of tiles where the People and Browser panels dock
// (when neither is open), narrower ones a strip under the top bar. Tiles are the sessions working, waiting for
// approval, with subagents at work, finished since this browser last looked, and pinned, plus the one just left. Only
// tiles on screen are live (`on-screen.js`): the rest keep the lines they last had, while their states stay current from
// the session list. This says which sessions are tiles and what each shows; a view (`peeks` in `views.js`) draws them.
// Pi Pocket's own is `pocket-peeks` in `src/server/extensions/`; without one each tile is a plain row.
import { useRef } from "preact/hooks";
import { agentFacts } from "./agent-facts.js";
import { folderColor } from "./avatar.js";
import { describeCall } from "./calls.js";
import { CallAnswer, TileCall } from "./call-parts.js";
import { extPanelShown } from "./extension-ui.js";
import { keeper } from "./facts.js";
import { actionText, keyHint } from "./keys.js";
import { messageGist } from "./message-gist.js";
import { useOnScreen } from "./on-screen.js";
import { finishedUnseen, markSeen, seenSince } from "./seen.js";
import {
    canSteer,
    closeSheet,
    navigate,
    notify,
    openId,
    peopleDocked,
    store,
    workspaceOrder,
} from "./store.js";
import { prefs, setPrefs } from "./theme.js";
import { html, Icon, railState, shortPath, usePresence } from "./ui.js";
import { renderView } from "./views.js";

/** Wide enough for the column beside the conversation: where People and the Browser panel dock too. */
export const PEEK_WIDE = matchMedia("(min-width: 1100px)");
const PEEK_TEXT = 200;

PEEK_WIDE.addEventListener("change", () => store.set({}));

store.set({ peeks: {} });

// ─── Which sessions are tiles, in a steady order ─────────────────────────────────────

/** The tiles' order: kept as sessions come and go, so a tile stays where it was until it no longer belongs. */
let slots = [];
/** The session open before this one: it stays a tile, in the place of the one that was opened. */
let lastLeft = null;
let previous = openId();

// The session left stays a tile, in the place of the one opened; one with a board opened over it (PiP's) is not left.
// `seen.js` marks both seen.
store.subscribe((state) => {
    const open = openId(state);

    if (open !== previous) {
        const left = previous;
        const at = slots.indexOf(open);

        previous = open;

        if (left !== null) {
            lastLeft = left;

            if (at >= 0) {
                slots[at] = left;
            }
        }
    }
});

/**
 * A session's subagents that work or wait: a tile shows them, and the session counts as working while one does.
 * `subagents` is the session list's count by state.
 */
const busyAgents = (session) =>
    (session.subagents?.working ?? 0) + (session.subagents?.waiting ?? 0);

const rank = (session, state, pinned) =>
    session.waiting || (session.subagents?.waiting ?? 0) > 0
        ? 0
        : session.busy || (session.subagents?.working ?? 0) > 0
          ? 1
          : finishedUnseen(session, state)
            ? 2
            : pinned.has(session.id)
              ? 3
              : 4;

/** The last choice of tiles, and what it was made from: most renders (a streaming answer's) change none of it. */
let chosen = { from: [], tiles: [] };

/** The sessions shown as tiles now, in tile order. */
export function peekTiles(state = store.state) {
    const open = openId(state);
    const from = [state.sessions, open, state.pinned, state.peekSeen, lastLeft, seenSince()];

    if (from.every((value, index) => value === chosen.from[index])) {
        return chosen.tiles;
    }

    const pinned = new Set(state.pinned);
    const shown = state.sessions.filter(
        (session) =>
            !session.archived &&
            session.id !== open &&
            (session.busy ||
                session.waiting ||
                busyAgents(session) > 0 ||
                finishedUnseen(session, state) ||
                pinned.has(session.id) ||
                session.id === lastLeft),
    );
    const ids = new Set(shown.map((session) => session.id));

    slots = slots.filter((id) => ids.has(id));
    const placed = new Set(slots);
    const fresh = shown
        .filter((session) => !placed.has(session.id))
        .sort((a, b) => rank(a, state, pinned) - rank(b, state, pinned));

    slots.push(...fresh.map((session) => session.id));
    const byId = new Map(shown.map((session) => [session.id, session]));

    chosen = { from, tiles: slots.map((id) => byId.get(id)) };

    return chosen.tiles;
}

/** Peek tiles are turned on in this browser. */
export const peeksOn = () => prefs().peeks === true;

/** Peeks show in this session: turned on, a server that sends them, and a session open. */
export function peeksWanted(state = store.state) {
    return (
        peeksOn() && state.server?.peeks === true && state.conversationId !== null && !state.missing
    );
}

/** Whether the wide peek column renders beside the conversation now (not replaced by another panel or board). */
function peekColumnShown(state = store.state) {
    const placed = Boolean(state.board) || state.page !== null || Boolean(state.family);

    return (
        !placed &&
        peeksWanted(state) &&
        PEEK_WIDE.matches &&
        !extPanelShown(state) &&
        !peopleDocked(state)
    );
}

/** Turn peek tiles on or off. Turned on where nothing would show yet, a notice says what will. */
export function togglePeeks() {
    const on = !peeksOn();

    setPrefs({ peeks: on });

    if (on && !peekColumnShown() && peekTiles().length === 0) {
        notify(
            "info",
            "Peek tiles on: sessions show here while they work, wait for you, or finish.",
        );
    }
}

/** The rail's switch, where the top bar's is out of room (a narrow pane). */
export function PeeksRailButton() {
    if (store.state.server?.peeks !== true) {
        return null;
    }

    const on = peeksOn();

    return html`<button
        class=${`list-item menu-row tool-row rail-button rail-peeks ${on ? "open" : ""}`}
        data-part="rail-button"
        data-state=${railState(on)}
        title=${`${on ? "Hide peek tiles" : "Peek at other sessions"}${keyHint("core:peeks")}`}
        aria-label="Peek tiles"
        aria-pressed=${on}
        onClick=${() => {
            closeSheet();
            togglePeeks();
        }}
    >
        <${Icon} name="tiles" size=${19} />
        <span class="tool-label">Peek tiles</span>
    </button>`;
}

/** The top bar's switch. While off, a dot says another session waits for you. */
export function PeeksButton() {
    const { server, sessions, conversationId } = store.state;

    if (server?.peeks !== true) {
        return null;
    }

    const on = peeksOn();
    const waiting =
        !on &&
        sessions.some(
            (session) => session.waiting && !session.archived && session.id !== conversationId,
        );

    return html`<button
        class=${`icon-button badge-host top-toggle ${on ? "on" : ""}`}
        aria-label="Peek tiles"
        aria-pressed=${on}
        title=${`${on ? "Hide peek tiles" : "Peek at other sessions"}${keyHint("core:peeks")}`}
        onClick=${togglePeeks}
    >
        <${Icon} name="tiles" size=${18} />
        ${waiting && html`<span class="peek-dot" aria-hidden="true"></span>`}
    </button>`;
}

// ─── What a tile shows ───────────────────────────────────────────────────────────────

const cutText = (text) => (text.length > PEEK_TEXT ? `${text.slice(0, PEEK_TEXT - 1)}…` : text);

/** A line of a tile: who or what, then its words. */
function lineFacts(line) {
    switch (line.kind) {
        case "user": {
            const { source, text } = messageGist(line.text);

            return {
                kind: "user",
                from: source ?? line.from ?? null,
                text: cutText(text.replace(/\s+/g, " ")),
            };
        }

        case "tool": {
            const call = describeCall({ name: line.name, args: line.args });

            return line.name === "ask" && !call.subject && line.status === "running"
                ? { kind: "ask", text: "Asks you a question" }
                : {
                      kind: "tool",
                      icon: call.icon ?? null,
                      iconPath: call.iconPath ?? null,
                      text: `${call.label} ${call.subject ?? ""}`.trim(),
                      status: line.status,
                  };
        }

        case "shell":
            return { kind: "shell", text: line.command, status: line.status };
        case "presented":
            // An input an extension presents: its label and summary, as the transcript's folded line.
            return { kind: "presented", from: line.label, text: line.summary ?? "" };
        case "note":
            return { kind: "note", from: line.name, text: line.text };
        case "text":
        case "error":
            return { kind: line.kind, text: line.text };
        default:
            return { kind: "other", text: line.text };
    }
}

/** A peek's lines, made once for each peek: a module can change how its calls read. */
const linesRead = new WeakMap();

function linesOf(peek) {
    if (!peek?.lines) {
        return null;
    }

    const { extensionsRev } = store.state;
    const read = linesRead.get(peek);

    if (read?.extensionsRev === extensionsRev) {
        return read.lines;
    }

    const lines = Object.freeze(peek.lines.map((line) => Object.freeze(lineFacts(line))));

    linesRead.set(peek, { extensionsRev, lines });

    return lines;
}

const keptAgents = keeper();
const keptTiles = keeper();
const keptLists = keeper();

/** The subagents at work in a session: those whose calls wait first, in that order, the rest as the server lists them. */
function agentsOf(session, peek, peeks) {
    const asks = (agent) => {
        const at =
            peek.approvals?.findIndex(
                (request) => request.conversationId === agent.conversationId,
            ) ?? -1;

        return at === -1 ? Number.MAX_SAFE_INTEGER : at;
    };

    const next = [...(peek?.agents ?? [])]
        .sort((a, b) => asks(a) - asks(b))
        .map((agent) => {
            // The session's peek carries its subagents' waiting calls too: those say so at once.
            const approval = peek.approvals?.[asks(agent)];
            const said = approval ? { ...agent, waiting: true, approval } : agent;

            return keptAgents.keep(
                agent.conversationId,
                agentFacts({ busy: true, ...said }, peeks?.[agent.conversationId]),
            );
        });

    return keptLists.keep(session.id, next);
}

/** The call a session waits on. One answered elsewhere can stay in a peek: the session list says whether one waits. */
const approvalOf = (session, peek) => (session.waiting ? peek?.approvals?.[0] : undefined);

/** What each tile shows, from the state: records that keep their identity until they change. */
function readTiles(tiles) {
    const state = store.state;
    const order = new Map(workspaceOrder().map((session, index) => [session.id, index]));

    const facts = tiles.map((session) => {
        const peek = state.peeks?.[session.id];
        const agentsWaiting = session.subagents?.waiting ?? 0;
        const agentsWorking = session.subagents?.working ?? 0;
        const unseen = finishedUnseen(session, state);
        const place = order.get(session.id);

        return keptTiles.keep(session.id, {
            id: session.id,
            title: session.title ?? "New session",
            folder: shortPath(session.cwd, state.server?.home),
            color: folderColor(session.cwd),
            status:
                session.waiting || agentsWaiting > 0
                    ? "waiting"
                    : session.limited !== undefined
                      ? "limited"
                      : session.busy || agentsWorking > 0
                        ? "working"
                        : session.failed
                          ? "failed"
                          : unseen
                            ? "done"
                            : "idle",
            // It ended, and this browser has not looked since.
            unseen,
            busy: Boolean(session.busy),
            // Where only its subagents keep a session waiting: its peek says whose calls wait.
            waitsItself:
                agentsWaiting === 0 ||
                peek === undefined ||
                peek.approvals.some((request) => request.conversationId === session.id),
            agentsWaiting,
            agentsWorking,
            justLeft: session.id === lastLeft,
            // Its key, from 1 to 9.
            number: place !== undefined && place < 9 ? place + 1 : null,
            lines: linesOf(peek),
            agents: agentsOf(session, peek, state.peeks),
            call: approvalOf(session, peek) !== undefined,
        });
    });

    keptAgents.done();
    keptLists.done();
    keptTiles.done();

    return Object.freeze(facts);
}

/**
 * What shows without a view: each tile as a row that opens it, with the call it waits on. It calls the
 * parts, which are new functions at each draw: as components they would mount again each time.
 */
function PlainPeeks({ model, actions, parts }) {
    return html`<div class=${model.form === "strip" ? "peek-strip-list" : "peeks-list"}>
        ${model.tiles.map(
            ({ id, title, status, call }) => html`<div key=${id} class="plain-row" data-peek=${id}>
                <button class="plain-open" onClick=${() => actions.open(id)}>
                    <span>${title}</span>
                    <span class="muted small">${status}</span>
                </button>
                ${call && parts[`call:${id}`]()}
                ${call && model.steer && parts[`answer:${id}`]()}
            </div>`,
        )}
    </div>`;
}

/** The view of the tiles, in a frame of the app's: a column, or a strip. */
function peeksView(form, tiles) {
    const byId = new Map(tiles.map((session) => [session.id, session]));
    const compact = form === "strip";
    const parts = {};

    for (const session of tiles) {
        const peek = store.state.peeks?.[session.id];
        const approval = approvalOf(session, peek);

        if (approval) {
            // A subagent's call names the subagent that asks.
            const who = peek.agents?.find(
                (agent) => agent.conversationId === approval.conversationId,
            )?.name;

            parts[`call:${session.id}`] = () =>
                html`<${TileCall}
                    key=${approval.id}
                    approval=${approval}
                    compact=${compact}
                    who=${who}
                />`;
            parts[`answer:${session.id}`] = () =>
                canSteer() &&
                html`<${CallAnswer}
                    key=${approval.id}
                    approval=${approval}
                    name="peek-actions"
                />`;
        }
    }

    const isAgent = (id) =>
        tiles.some((session) =>
            store.state.peeks?.[session.id]?.agents?.some((agent) => agent.conversationId === id),
        );

    const model = {
        form,
        steer: canSteer(),
        hideKey: actionText("core:peeks") || null,
        tiles: readTiles(tiles),
    };

    const actions = {
        /** Open one of the sessions, or a subagent at work in one. */
        open: (id) => (byId.has(id) || isAgent(id)) && navigate(id),
        seen: (id) => byId.has(id) && markSeen(id),
        /** The subagents board, at this one. */
        board: (id) =>
            isAgent(id) &&
            store.set({ board: "subagents", drawer: false, page: null, boardFocus: id }),
        hide: togglePeeks,
    };

    return renderView(
        "peeks",
        () => html`<${PlainPeeks} model=${model} actions=${actions} parts=${parts} />`,
        () => ({ model, actions, parts }),
    );
}

/**
 * The column while it shows, and a moment after, so it can slide out. Not when People or the Browser panel takes its
 * place: that one slides in instead. While it leaves it keeps the tiles it had.
 */
export function PeekHost({ shown, tiles, replaced }) {
    const [kept, leaving] = usePresence(shown ? tiles : null, 180);

    if (shown) {
        return html`<${PeekColumn} tiles=${tiles} />`;
    }

    return kept === null || !leaving || replaced
        ? null
        : html`<${PeekColumn} tiles=${kept} leaving=${true} />`;
}

/** Wide screens: the tiles as a column beside the conversation. */
function PeekColumn({ tiles, leaving = false }) {
    const box = useRef(null);

    useOnScreen(box);

    return html`<aside
        class=${`peeks window ${leaving ? "leaving" : ""}`}
        data-part="peeks"
        data-state=${leaving ? "closing" : undefined}
        aria-label="Peeks"
        inert=${leaving}
        ref=${box}
    >
        ${peeksView("column", tiles)}
    </aside>`;
}

/** Narrow screens, or with a panel beside the conversation: the tiles as a strip under the top bar, swiped sideways. */
export function PeekStrip({ tiles }) {
    const box = useRef(null);

    useOnScreen(box);

    return html`<div class="peek-strip" role="region" aria-label="Peeks" ref=${box}>
        ${peeksView("strip", tiles)}
    </div>`;
}
