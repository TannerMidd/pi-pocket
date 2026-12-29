// The conversation, as a column of turns: a person's message, then what Pi did (its thinking and tool calls folded
// into one line that opens into a timeline), then Pi's reply, any approval, and the live line while Pi works.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { agyViewer } from "./agy-links.js";
import { isAssistantOpen } from "./assistant-state.js";
import { routeSliding } from "./back.js";
import { markdownRevision } from "./markdown-ext.js";
import { nameOf } from "./sheets/paths.js";
import { slotKey } from "./slots.js";
import { cardWaiting } from "./surfaces-model.js";
import {
    actions,
    attempt,
    canSteer,
    collab,
    isRow,
    loadEarlier,
    loadedFrom,
    navigate,
    store,
    TRANSCRIPT_ROWS,
    viewSynced,
} from "./store.js";
import { motionLevel, prefs } from "./theme.js";
import { itemsOf, loadedSkills, rowsBefore, says, STOPPED } from "./turns.js";
import { Boot, html, Icon, shortPath, Spinner, usePresence, writtenText } from "./ui.js";
import { agentsKey, COARSE, Memo, openTranscriptEntry, settle } from "./transcript-shared.js";
import { viewRows } from "./transcript-views.js";
import { hasView, renderView, viewKey } from "./views.js";
import { ApprovalCard, pendingLabel } from "./transcript-approvals.js";
import {
    ActivityGroup,
    activityShift,
    callDeps,
    InlineRow,
    setNewestLessonCall,
    stepLive,
} from "./transcript-activity.js";
import { EntryView, PENDING_MS, PendingShells, Reply, TurnRecovery } from "./transcript-entries.js";
import { LiveLine, runStart } from "./transcript-live.js";
import { workspaceOf, workspacesOn } from "./workspaces.js";
export { LESSON_CARDS } from "./transcript-activity.js";

function EmptyHint({ view }) {
    const { conversation, agent } = view;
    const session = store.state.sessions.find((each) => each.id === conversation.id);
    const workspace = workspacesOn() && session ? workspaceOf(session) : undefined;
    const path = shortPath(agent?.cwd ?? conversation.cwd, store.state.server?.home);

    return html`<div class="empty hint">
        <div class="pi" aria-hidden="true">π</div>
        ${
            conversation.kind !== "session" || !path
                ? html`<p>No messages yet.</p>`
                : html`<h2>
                        Session in${" "}
                        <bdi>${workspace?.name ?? nameOf(path)}</bdi>
                    </h2>
                    ${workspace && html`<p class="workspace-where"><bdi>${path}</bdi></p>`}
                    ${
                        store.state.me &&
                        canSteer() &&
                        html`<p class="file-hint">Type <strong>@</strong> to mention a file or folder.</p>`
                    }`
        }
    </div>`;
}

const HISTORY_PAGE = 400;

function History({ firstId, results, keepPlace, conversationId }) {
    const history = store.state.history;
    const historyMeta = store.state.historyMeta;
    const { entries } = store.state.view;
    const talk = collab();
    const [loadingMore, setLoadingMore] = useState(false);
    // Built again only when the history or the entries change, not on each draw of the transcript.
    const items = useMemo(
        () =>
            history === null
                ? []
                : itemsOf(
                      history.filter((entry) => isRow(entry) && !entries.has(entry.id)),
                      null,
                      { prefix: "h", talk },
                  ),
        [history, entries, talk],
    );

    if (history === null) {
        return html`<div class="divider">
            <button
                class="link"
                disabled=${loadingMore}
                onClick=${() =>
                    attempt(async () => {
                        setLoadingMore(true);

                        try {
                            const earlier = await actions.history(firstId);
                            const current = store.state;

                            // A response belongs to the conversation and context that asked for it, not the one now open.
                            if (
                                current.conversationId !== conversationId ||
                                current.view.order[0] !== firstId
                            ) {
                                return;
                            }

                            keepPlace();
                            store.set({
                                history: earlier,
                                historyMeta: {
                                    detached: false,
                                    hasOlder: earlier.length >= HISTORY_PAGE,
                                },
                            });
                        } finally {
                            setLoadingMore(false);
                        }
                    })}
            >
                ${loadingMore ? "Loading earlier messages…" : "Show earlier messages"}
            </button>
        </div>`;
    }

    const oldestId = history.length > 0 ? history[0].id : null;
    const showLoadEarlier = oldestId !== null && historyMeta?.hasOlder !== false;

    const loadOlderPage = () =>
        attempt(async () => {
            if (loadingMore || oldestId === null) {
                return;
            }

            setLoadingMore(true);

            try {
                const batch = await actions.history(oldestId);
                const current = store.state;

                if (
                    current.conversationId !== conversationId ||
                    current.history === null ||
                    current.history[0]?.id !== oldestId
                ) {
                    return;
                }

                if (!Array.isArray(batch) || batch.length === 0) {
                    store.set({
                        historyMeta: { ...(current.historyMeta ?? {}), hasOlder: false },
                    });

                    return;
                }

                keepPlace();
                store.set({
                    history: [...batch, ...current.history],
                    historyMeta: {
                        ...(current.historyMeta ?? {}),
                        hasOlder: batch.length >= HISTORY_PAGE && batch[0].id < oldestId,
                    },
                });
            } finally {
                setLoadingMore(false);
            }
        });

    const backToCurrent = () => {
        store.set({ history: null, historyMeta: null, transcriptFrom: null });
    };

    return html`<div class="history">
        ${
            showLoadEarlier &&
            html`<div class="divider history-controls">
            <button class="link" disabled=${loadingMore} onClick=${loadOlderPage}>
                ${loadingMore ? "Loading earlier messages…" : "Load earlier messages"}
            </button>
        </div>`
        }
        <${Items}
            items=${items}
            results=${results}
            slots=${NO_SLOTS}
            approvals=${NO_APPROVALS}
            busy=${false}
            past=${true}
            conversationId=${conversationId}
        />
        ${
            historyMeta?.detached === true &&
            html`<div class="divider history-gap">
            <span class="history-gap-label">
                ${
                    historyMeta.aroundEntryId
                        ? `Archived context around e#${historyMeta.aroundEntryId} — later archived turns omitted`
                        : "Archived context — later archived turns omitted"
                }
            </span>
            <button class="link" onClick=${backToCurrent}>Back to current context</button>
        </div>`
        }
    </div>`;
}

/** How long a scroller may glide on after a finger lets go of it, at most. */
const GLIDE_MS = 3000;

/** How long after a tap or a key in the conversation what grows there is what the reader opened, not new rows. */
const OPENED_MS = 1000;

/**
 * Straight to the bottom of `element`. On an iPhone a scroller can still be gliding from a flick when the way to the
 * bottom is tapped, and WebKit keeps the glide's place over one set from script: the screen goes blank, and the next
 * touch carries on from where it was. Not scrolling for two frames ends the glide, so the jump holds. (Elsewhere a
 * scroll bar that went for a moment would shift the page.)
 */
function toBottom(element) {
    element.scrollTop = element.scrollHeight;

    if (!COARSE.matches) {
        return;
    }

    element.style.overflowY = "hidden";
    requestAnimationFrame(() =>
        requestAnimationFrame(() => {
            element.style.overflowY = "";
            element.scrollTop = element.scrollHeight;
        }),
    );
}

// A row of its own: floating, the approval shortcut would cover a field, Allow or Send.
function ApprovalJump({ scroller, column, touching, onJump, label }) {
    const ref = useRef(null);

    useLayoutEffect(() => {
        const row = ref.current;
        const button = row.firstElementChild;
        const element = scroller.current;
        const transcript = column.current;
        let frame;

        const position = () => {
            // Another approval can arrive during a press. Do not replace a response under
            // the finger with the shortcut before that press finishes.
            if (
                row.dataset.place === "reached" &&
                (touching.current || transcript.matches(":active"))
            ) {
                return;
            }

            const last = [...transcript.querySelectorAll(":scope > .approval")].at(-1);

            if (!last || !element.clientHeight) {
                return;
            }

            // The row ends at the same edge with or without the button's height. Its resize
            // must not reverse the decision that made it resize.
            const edge = row.getBoundingClientRect().bottom;
            const end = last.querySelector(".approval-actions") ?? last;
            // On a short screen, the row would take the room the question needs.
            const shown =
                end.getBoundingClientRect().bottom <= edge ||
                last.getBoundingClientRect().top <= edge - 88;
            const place = shown && document.activeElement !== button ? "reached" : "below";

            if (row.dataset.place !== place) {
                row.dataset.place = place;
            }
        };

        const released = () => {
            if (row.dataset.place === "reached") {
                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(position);
            }
        };

        const observer = new ResizeObserver(position);

        position();
        observer.observe(element);
        observer.observe(transcript);
        element.addEventListener("scroll", position, { passive: true });
        element.addEventListener("touchend", released, { passive: true });
        element.addEventListener("touchcancel", released, { passive: true });
        element.addEventListener("mouseup", released);
        button.addEventListener("blur", position);

        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
            element.removeEventListener("touchend", released);
            element.removeEventListener("touchcancel", released);
            element.removeEventListener("mouseup", released);
            element.removeEventListener("scroll", position);
            button.removeEventListener("blur", position);
        };
    }, []);

    return html`<div ref=${ref} class="jump-row">
        <button
            class="jump jump-pill jump-approval"
            aria-label=${`${label}, jump to bottom`}
            onClick=${onJump}
        >
            <span>${label} ↓</span>
        </button>
    </div>`;
}

const NO_SLOTS = new Map();

const NO_APPROVALS = [];

/**
 * Everything a row shows besides its entry, as values that compare with Object.is. Each update from the server builds
 * new objects for the whole view, so this picks out the parts one row uses: a row whose parts did not change skips
 * rendering, and a long thread stays cheap while Pi streams into its newest message.
 */
function rowDeps(entry, messageView) {
    const { view, users, me, server } = store.state;
    const deps = [
        entry,
        users,
        me,
        server,
        view.conversation?.id,
        view.conversation?.kind,
        markdownRevision(),
    ];

    if (entry.kind === "user") {
        deps.push(view.authors?.[entry.id], messageView);

        if (entry.text.startsWith("[subagent ")) {
            deps.push(agentsKey(view));
        }

        // An Antigravity run's end message opens its report once the antigravity module has loaded (`agy-links.js`).
        if (entry.text.includes("[background] Task ")) {
            deps.push(agyViewer());
        }

        // A linked session's message names its session: it shows again when the session's name or access changes.
        const address = /^\[via linked session (\S+)\] /.exec(entry.text)?.[1];

        if (address !== undefined) {
            const id = view.linkedPeers?.[address];
            const session = store.state.sessions.find((each) => each.id === id);

            deps.push(id, session === undefined ? undefined : (session.title ?? ""));
        }
    }

    return deps;
}

/**
 * What a run of Pi's words shows besides its text: the answer's reactions and pin, who is looking, and the actions under
 * it (`actions`, the reply slot's `slotKey`, the same for every answer of a draw).
 */
function replyDeps(item, actions, latest, busy, turnView) {
    const { view, users, me, server } = store.state;
    const { entry } = item;
    const reactions = view.reactions?.[entry.id];

    return [
        entry,
        item.blocks.length,
        item.end,
        item.anchor,
        latest,
        busy,
        view.turns?.on,
        view.turns?.driver,
        users,
        me,
        server,
        view.conversation?.id,
        reactions === undefined ? "" : JSON.stringify(reactions),
        (view.pins ?? []).some((pin) => pin.entryId === entry.id),
        markdownRevision(),
        // The actions under it: the app's and extensions', as arranged (`slots.js`).
        actions,
        turnView,
    ];
}

/** The answer being written, as an entry: the same object for as long as its blocks stay the same. */
const partials = new WeakMap();

function partialEntry(blocks) {
    if (blocks.length === 0) {
        return null;
    }

    if (!partials.has(blocks)) {
        partials.set(blocks, { kind: "assistant", blocks });
    }

    return partials.get(blocks);
}

function stoppedInCall(item, results) {
    const last = item.steps.findLast((step) => step.block.type === "toolCall");

    return STOPPED.test(results.get(last?.block.id)?.text ?? "");
}

/**
 * The transcript's items, each rendered again only when what it shows changed. A group is live while one of its calls
 * works or waits, or while it is the last thing in a run; groups after the last person's message are the newest turn.
 */
function Items({ items, results, slots, approvals, busy, past = false, conversationId }) {
    let lastMessage = -1;
    const actions = slotKey("reply");
    const messageView = viewKey("message");
    const turnView = viewKey("turn");
    const activityView = viewKey("activity");

    items.forEach((item, index) => {
        if (item.type === "row" && item.entry.kind === "user") {
            lastMessage = index;
        }
    });

    const seenSkills = new Set();

    return items.flatMap((item, index) => {
        if (item.type === "row") {
            if (item.entry.kind === "user") {
                seenSkills.clear();
            }

            return html`<${Memo} key=${item.key} deps=${rowDeps(item.entry, messageView)}>
                <${EntryView} entry=${item.entry} />
            <//>`;
        }

        if (item.type === "inline") {
            const { block, entry, streaming, canRun } = item.step;

            return html`<${Memo}
                key=${item.key}
                deps=${[
                    block,
                    entry,
                    streaming,
                    canRun,
                    busy,
                    conversationId,
                    item.anchors.join(),
                    ...callDeps(block, results, slots, approvals),
                ]}
            >
                <${InlineRow}
                    item=${item}
                    results=${results}
                    slots=${slots}
                    approvals=${approvals}
                    busy=${busy}
                    conversationId=${conversationId}
                />
            <//>`;
        }

        // An answer with nothing to show (blank words): only where a jump to it lands.
        if (item.type === "mark") {
            return html`<span
                key=${item.key}
                class="entry-anchor entry-mark"
                id=${`entry-${item.entry.id}`}
            ></span>`;
        }

        if (item.type === "reply") {
            const latest = !past && index === items.length - 1;

            return html`<${Memo}
                key=${item.key}
                deps=${replyDeps(item, actions, latest, busy, turnView)}
            >
                <${Reply} item=${item} conversationId=${conversationId} latest=${latest} busy=${busy} />
            <//>`;
        }

        const live =
            !past &&
            (item.steps.some((step) => stepLive(step, results, slots, approvals, busy)) ||
                (busy && index === items.length - 1));
        const newest = !past && index > lastMessage;
        // When what came before it was stored: a group still streaming began about then, also before a reload.
        const before = items[index - 1];
        const after = before?.entry?.at ?? before?.step?.entry?.at;
        const skills = [];

        for (const name of loadedSkills([...item.before, ...item.steps], results, slots)) {
            if (!seenSkills.has(name)) {
                seenSkills.add(name);
                skills.push(name);
            }
        }

        const deps = [
            skills.join(),
            activityView,
            Boolean(activityView && newest && approvals.length),
            item.steps.length,
            item.before.length,
            item.before[0]?.block,
            item.before.at(-1)?.block,
            item.anchors.join(),
            live,
            newest,
            busy,
            conversationId,
            after,
            prefs().showThinking,
            // Keep activity folded: a group drawn before the switch moved opens or folds with it.
            prefs().foldActivity === true,
            // Lessons in folded activity: cards under the line, or a badge on it.
            prefs().foldedLessons === "badge",
        ];

        // The calls before the rows shown count in the group's line: their results, for its time.
        for (const step of item.before) {
            if (step.block.type === "toolCall") {
                if (activityView) {
                    deps.push(...callDeps(step.block, results, slots, approvals));
                } else {
                    deps.push(results.get(step.block.id));
                }
            }
        }

        for (const step of item.steps) {
            deps.push(step.block, step.entry, step.streaming, step.canRun);

            if (step.block.type === "toolCall") {
                deps.push(...callDeps(step.block, results, slots, approvals));
            }
        }

        const group = html`<${Memo} key=${item.key} deps=${deps}>
            <${ActivityGroup}
                item=${item}
                skills=${skills}
                live=${live}
                newest=${newest}
                after=${after}
                busy=${busy}
                results=${results}
                slots=${slots}
                approvals=${approvals}
                conversationId=${conversationId}
            />
        <//>`;

        // Stopped in a call, no answer follows to say so: the run ends here, as a stopped answer does.
        if (past || busy || index !== items.length - 1 || !stoppedInCall(item, results)) {
            return group;
        }

        return [
            group,
            html`<div key=${`${item.key}:stopped`} class="reply" data-part="reply">
                <div class="stopped-end">
                    <span class="muted small">Stopped.</span>
                    <${TurnRecovery} kind="stopped" />
                </div>
            </div>`,
        ];
    });
}

/**
 * Which rows to render: from the row `store.state.transcriptFrom` names down. Older rows wait behind "Show earlier
 * messages", so opening a long session and streaming into it stay fast on a phone. Without that row (none chosen yet,
 * or gone after a compaction), the newest `TRANSCRIPT_ROWS`.
 */
function windowStart(rows, from) {
    const index = from === null ? -1 : rows.findIndex((row) => row.id === from);

    return index === -1 ? Math.max(0, rows.length - TRANSCRIPT_ROWS) : index;
}

/**
 * How long what comes for a session is its catch-up, from the server's first view after the session showed from what
 * the tab or the device kept, or after a reconnect (`due`): it glides in at the bottom, or arrives below the reader
 * without moving what they read.
 */
const CATCH_UP_MS = 3000;
/** How long a session held for its changes (Appearance's Wait for updates) waits for them before it shows anyway. */
const HOLD_MS = 2500;
/**
 * The catch-up's glide, by how far it goes: a line or two `GLIDE_IN_MS`, a screen or more `GLIDE_LONG_MS`, and from no
 * further than 2 screens down. Long enough to follow by eye: a quicker one reads as a jump.
 */
const GLIDE_IN_MS = 700;
const GLIDE_LONG_MS = 1000;
/**
 * The glide's curve: it sets off gently and settles slowly, so the eye follows it the whole way. The theme's `--ease-out`
 * (easeOutQuint) does most of its distance in the first tenth: at this length, a jump and then a crawl.
 */
const GLIDE_EASING = "cubic-bezier(0.45, 0, 0.15, 1)";

/** How far a catch-up's glide has still to go: the column's offset down, which the scroller counts in its height. */
function glideLeft(glide, column) {
    return glide?.playState === "running" && column
        ? new DOMMatrixReadOnly(getComputedStyle(column).transform).m42
        : 0;
}

/**
 * The scroll position at the bottom. With a catch-up's glide running, the bottom the column has without its offset: from
 * where the glide started (`base`), with what the column grew and the scroller shrank since. The scroller's height
 * counts the offset, so its end is that much further down.
 */
function endOf(element, column, glide, base) {
    if (glide?.playState !== "running" || base === null || column === null) {
        // The entrance adds 8px to scrollHeight, then removes it. Following that temporary
        // bottom would cancel the rise and can leave a false jump cue when motion changes.
        const height = column?.matches(".rising:not([data-arrived])")
            ? column.offsetHeight
            : element.scrollHeight;

        return height - element.clientHeight;
    }

    return base.top + (column.offsetHeight - base.height) - (element.clientHeight - base.client);
}

/** What the column holds that is not a row of the session: it comes and goes, so nothing is measured by it. */
const passing = (element) =>
    element.matches(
        ".live-line, .live-thought, .turn-exit, .approval, .shell-row.pending, .divider",
    );

/**
 * Where the row the reader looks at is, before a draw changes the rows: at the bottom, the last row's lower edge; else
 * the first row in view, its top. In the scroller's layout, not as a glide moves it: by the column's own place.
 */
function anchorOf(scroller, column, bottom) {
    if (!scroller || !column) {
        return null;
    }

    const rows = column.children;
    const top = scroller.scrollTop;

    if (bottom) {
        const row = [...rows].findLast((each) => !passing(each) && each.offsetHeight);

        // If the draw replaces the last row, measure what was not there before.
        return row
            ? {
                  row,
                  bottom,
                  at: layoutTop(row, scroller) + row.offsetHeight - top,
                  had: new Set(rows),
              }
            : null;
    }

    // Search layout edges, not painted ones: an opening step can overlap the next reply.
    // A zero-height marker has a position, but a row hidden with display:none does not.
    let low = 0;
    let high = rows.length;

    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        let i = mid;

        while (i < high && !rows[i].offsetParent) {
            i++;
        }

        if (i === high || layoutTop(rows[i], scroller) + rows[i].offsetHeight > top + 1) {
            high = mid;
        } else {
            low = i + 1;
        }
    }

    for (let i = low; i < rows.length; i++) {
        const row = rows[i];

        if (row.offsetHeight && !passing(row)) {
            return { row, bottom, at: layoutTop(row, scroller) - top };
        }
    }

    return null;
}

/**
 * How tall the rows at the end of the column are that were not there when `anchorOf` measured (`had`): what the draw
 * added below, when the row measured from is gone (a group drawn again, the rows above folded).
 */
function addedBelow(column, anchor) {
    let height = 0;

    for (const row of [...column.children].reverse()) {
        if (anchor.had.has(row)) {
            break;
        }

        if (!passing(row)) {
            height += row.getBoundingClientRect().height;
        }
    }

    return height;
}

// A bar opening above the draft shortens the scroller by exactly the space it takes.
// Do not chase the caret, the keyboard, a filtering list or a new pane size.
function composerMovement(element) {
    let last;

    return (column) => {
        const old = last;
        const pane = element.parentElement;
        const footer = pane.querySelector(":scope > .composer-wrap");
        const box = footer?.querySelector(".composer textarea");

        last = box &&
            !footer.querySelector(".commands") &&
            !pane.hasAttribute("data-short-dock") && {
                width: element.clientWidth,
                height: element.clientHeight,
                bars: footer.offsetHeight - box.offsetHeight,
            };

        if (!old?.height || !last?.height || old.width !== last.width) {
            return 0;
        }

        const change = old.height - last.height;

        if (
            !change ||
            Math.abs(change) > Math.min(160, last.height / 2) ||
            Math.abs(last.bars - old.bars - change) > 1
        ) {
            return 0;
        }

        const height = column.offsetHeight;

        return Math.max(0, height - last.height) - Math.max(0, height - old.height);
    };
}

// A row (even a single paragraph) can span several screens. Keep the same words in view
// when a dock changes the line breaks, without changing the selection or the saved session.
function readingLine(element, column) {
    const box = column.getBoundingClientRect();
    const x = box.left + box.width / 3;
    const y = element.getBoundingClientRect().top + 12;
    const caret = document.caretPositionFromPoint?.(x, y);
    const range = caret ? null : document.caretRangeFromPoint?.(x, y);
    const node = caret?.offsetNode ?? range?.startContainer;

    if (node?.nodeType !== Node.TEXT_NODE || !column.contains(node)) {
        return null;
    }

    const top = () => {
        const rect = caret ? caret.getClientRect() : range.getBoundingClientRect();

        return rect?.height ? rect.top - element.getBoundingClientRect().top : null;
    };

    const at = top();

    return at === null ? null : () => (node.isConnected ? (top() ?? at) - at : 0);
}

const FOLLOW_DISTANCE = 60;
const DESKTOP = matchMedia("(min-width: 960px) and (pointer: fine) and (hover: hover)");
const STEP_ROOM = 144;

function layoutTop(target, element) {
    let top = 0;

    for (let node = target; node && node !== element; node = node.offsetParent) {
        top += node.offsetTop;
    }

    return top;
}

// The question can start above the viewport even when both answers fit. Measure its
// layout position, not the transform of a card that is still appearing.
function openingQuestion(element, column) {
    const question = column?.querySelector(":scope > .ask .ask-question");
    const target = question ?? column?.querySelector(":scope > .approval:not(.ask)");

    if (!target || element.contains(document.activeElement)) {
        return false;
    }

    const top = layoutTop(target, element);
    const end = column.offsetHeight - element.clientHeight;

    if (top >= end) {
        return false;
    }

    // Leave room above the prompt for its heading. In a short pane, the docked
    // shortcut can also move the top of the transcript above the window.
    element.scrollTop = question ? Math.min(top - 44, end - FOLLOW_DISTANCE) : top - 8;

    return true;
}

// A panel can hide and then show the same DOM. CSS would play every past entrance again.
function landed({ target, animationName }) {
    if (animationName === "reply-arrive") {
        target.removeAttribute("data-reply-arrive");
    } else if (
        animationName === "sent" ||
        animationName === "arrive" ||
        animationName === "mark-in" ||
        animationName === "work-rise" ||
        animationName === "work-in" ||
        target.matches(".transcript.rising")
    ) {
        target.dataset.arrived = "";
    }
}

export function Transcript({ jumpSlot }) {
    const { view, missing, history, transcriptFrom, holding } = store.state;
    const me = store.state.me?.id;
    // A kept session that changed while the tab was away, behind the loading screen until its changes come.
    const held = holding !== null && holding === store.state.conversationId;
    const scroller = useRef(null);
    const hiddenPane = useRef(false);
    /** The column of rows in the scroller, whose growth keeps it at the bottom (below). */
    const column = useRef(null);
    // A kept session opens where the reader was in it (`transcriptPlace`), or at the bottom.
    const stick = useRef(store.state.transcriptPlace === null);
    const opening = useRef(true);
    const touching = useRef(false);
    const pendingFollow = useRef(false);
    /** A jump to a message is under way: the reader has not scrolled or tapped since. */
    const jumping = useRef(false);
    /** Distance from the bottom to restore after rows are added above, so the reader stays in place. */
    const keep = useRef(store.state.transcriptPlace?.keep ?? null);
    // The row at the top of the view, and its place: what draws late below it moves it nowhere.
    const keepRow = useRef(store.state.transcriptPlace?.row ?? null);
    const previewTop = useRef(null);
    const lastTop = useRef(0);
    const counted = useRef(0);
    // The last synced row and connection, updated after positioning (see replyStatus).
    const observed = useRef(null);
    const shifting = useRef(null);
    const recovering = useRef(null);
    const stopShift = () => shifting.current?.cancel();
    const [showJump, setShowJump] = useState(() => store.state.transcriptPlace !== null);
    const [newWhileAway, setNewWhileAway] = useState(false);
    // A session read from the device after the loading screen drew: where the reader was comes with its first view.
    const placed = useRef(view.conversation != null);

    if (!placed.current && view.conversation != null) {
        placed.current = true;
        stick.current = store.state.transcriptPlace === null;
        keep.current = store.state.transcriptPlace?.keep ?? null;
        keepRow.current = store.state.transcriptPlace?.row ?? null;
    }

    // Opened by a route on a phone, the scroller slides in with it: the column does not rise in as well, unless it comes
    // after the slide (a slow connection). Chosen as the column first draws, so a draw after does not start it.
    const entrance = useRef(null);

    if (entrance.current === null && view.conversation && !missing && !held) {
        // Returning to a saved row: it should already be where the reader left it.
        entrance.current = routeSliding() || keep.current !== null ? "" : "rising";
    }

    // When the catch-up began, or 0. It begins with the first view after `due`, however late that view comes.
    const keptAt = useRef(0);
    // The view on screen as a catch-up became due (rows from what was kept, or a reconnect), until the next view comes.
    const due = useRef(null);
    const open = store.state.connection === "open";
    const wasOpen = useRef(open);
    const catching = () => keptAt.current > 0 && performance.now() - keptAt.current < CATCH_UP_MS;
    /** The row the reader looks at, as this draw began, while the session catches up (`anchorOf`). */
    const anchor = useRef(null);
    /** The catch-up's glide that runs, if one does, and where the scroller and the column were as it started. */
    const glide = useRef(null);
    const glideBase = useRef(null);

    // When the reader takes over, convert the remaining translation to a real scroll position.
    // Just cancelling would move the line under the finger by as much as two screens.
    function interruptGlide(element) {
        if (!glide.current || !column.current) {
            return;
        }

        const top = element.scrollTop - glideLeft(glide.current, column.current);

        // Do not reveal an unfinished desktop entrance under the cancelled glide.
        column.current.dataset.arrived = "";
        glide.current.cancel();
        glide.current = null;
        glideBase.current = null;
        element.scrollTop = top;
    }

    // On open or resize, leave room below for a step. Use it up before moving words, and never
    // move them back down as a draft shrinks or a tool folds. Padding counts in the saved position.
    const desk = useRef(null);

    function fitExchange(element) {
        const content = column.current;
        const last = desk.current;

        if (!content || !DESKTOP.matches || document.documentElement.dataset.theme !== "pocket") {
            if (last && content) {
                content.style.removeProperty("--exchange-inset");
                desk.current = null;
            }

            return;
        }

        const width = element.clientWidth;
        const height = innerHeight;
        const resized = !last || last.width !== width || last.height !== height;

        if (!element.clientHeight || (!resized && !last.inset)) {
            return;
        }

        const used = content.offsetHeight - (last?.inset ?? 0);
        const room = element.clientHeight - used;
        // Anchor to the window, not to the rows: a cached view can open before its reply actions.
        const start = resized
            ? Math.min(Math.round(height / 4), room - STEP_ROOM)
            : Math.min(last.inset, room);
        const inset = Math.max(0, start);

        if (inset !== (last?.inset ?? 0)) {
            content.style.setProperty("--exchange-inset", inset ? `${inset}px` : "");
        }

        desk.current = { width, height, inset };
    }

    /** Down to the bottom, the one without a glide's offset (`endOf`). */
    const toEnd = (element) => {
        if (touching.current) {
            pendingFollow.current = true;

            return;
        }

        const selection = getSelection();
        const active = document.activeElement;

        // A new reply must not scroll an answer being typed or an open preview out of reach.
        if (
            (selection && !selection.isCollapsed && element.contains(selection.anchorNode)) ||
            (element.contains(active) &&
                active.closest(".surf-field, .surf-confirm, .inline-artifact"))
        ) {
            readPosition(element);

            return;
        }

        fitExchange(element);

        if (opening.current && element.clientHeight && store.state.me) {
            opening.current = false;

            if (view.approvals?.length === 1 && openingQuestion(element, column.current)) {
                readPosition(element);

                return;
            }
        }

        element.scrollTop = endOf(element, column.current, glide.current, glideBase.current);
        // A wheel up before this scroll's event comes is measured from here (`readPosition`).
        lastTop.current = element.scrollTop;
    };

    // Save and restore against the rows alone. The scroller's height includes the temporary
    // translation of a session rising or catching up while the reader scrolls.
    const rowsHeight = (element) => column.current?.offsetHeight ?? element.scrollHeight;

    /**
     * Note where the reader is, for the tab to open this session there again (`transcriptPlace`, kept with its view):
     * null at the bottom. Without a draw, and only while this session is the one shown, not as the tab leaves it.
     */
    function place(element) {
        if (
            keep.current !== null ||
            store.state.conversationId !== view.conversation?.id ||
            !element.clientHeight
        ) {
            return;
        }

        const keepNow = stick.current ? null : rowsHeight(element) - element.scrollTop;

        if ((store.state.transcriptPlace?.keep ?? null) !== keepNow) {
            const top = keepNow === null ? null : anchorOf(element, column.current, false);
            const row = top?.row.id ? { id: top.row.id, at: top.at } : null;

            store.note({ transcriptPlace: keepNow === null ? null : { keep: keepNow, row } });
        }
    }

    // Opening a step can leave the bottom without a scroll event. Treat that the same as scrolling up.
    function readPosition(element, scrolled = false) {
        if (!element.clientHeight) {
            return;
        }

        // Ignore the cached preview's own scroll. A reader who moved it has chosen a new place.
        if (keep.current !== null && element.scrollTop === previewTop.current) {
            return;
        }

        keep.current = null;
        previewTop.current = null;
        element.style.removeProperty("overflow-anchor");

        // The scroll from toEnd can arrive after a row or bar grew but before ResizeObserver
        // caught up. A larger gap alone is not a reader scrolling back.
        const following = scrolled && stick.current && element.scrollTop >= lastTop.current;
        // A scroll up ends the follow, also a small one near the end; not the end that came down to a taller view.
        const up =
            element.scrollTop < lastTop.current - 0.5 &&
            element.scrollHeight - element.clientHeight - element.scrollTop > 1;

        // Only scrolling toward the end gets the near-bottom tolerance. Opening a
        // live step can add less than one line of controls before the diff arrives.
        const distance = scrolled && element.scrollTop > lastTop.current ? FOLLOW_DISTANCE : 1;

        lastTop.current = element.scrollTop;
        // Not what a catch-up's glide has still to go: the reader is at the bottom it glides to.
        const atBottom =
            following ||
            (!up &&
                endOf(element, column.current, glide.current, glideBase.current) -
                    element.scrollTop <
                    distance);

        stick.current = atBottom && !jumping.current;

        if (!stick.current) {
            interruptGlide(element);
            stopShift();
        }

        place(element);

        if (atBottom) {
            setNewWhileAway(false);
        }

        setShowJump(!atBottom);
    }

    // A picture in view, or in the row the place is kept by, that has still to load: it would move the place.
    function drawing(element, row) {
        const view = element.getBoundingClientRect();

        return [...(column.current?.querySelectorAll("img") ?? [])].some((image) => {
            if (image.complete) {
                return false;
            }

            const { top, bottom } = image.getBoundingClientRect();

            return row?.contains(image) || (bottom >= view.top && top < view.bottom);
        });
    }

    // A session from the device can draw while #app is hidden. Leave its position for the
    // ResizeObserver until the scroller has a height, including when a pane stays hidden.
    function restore(element) {
        opening.current = false;

        if (!element.clientHeight) {
            return;
        }

        // The browser's own anchoring would move the place too, and its scroll would read as the reader's.
        element.style.overflowAnchor = "none";
        const row = keepRow.current && document.getElementById(keepRow.current.id);
        const top =
            row && column.current?.contains(row)
                ? layoutTop(row, element) - keepRow.current.at
                : rowsHeight(element) - keep.current;

        element.scrollTop = top;

        // Show the cached rows even offline. Identity adds reply actions and Ask fields.
        // A draft can then shrink the scroller: do not turn a clamped preview into follow
        // while the cached view is still opening. Nor while what is below the row, or a picture in view, still draws.
        if (
            !store.state.me ||
            Math.abs(element.scrollTop - top) >= 1 ||
            drawing(element, row) ||
            (keep.current < element.clientHeight + FOLLOW_DISTANCE &&
                !viewSynced(view.conversation?.id))
        ) {
            previewTop.current = element.scrollTop;

            return;
        }

        keep.current = null;
        // Restoring to the very top fires no scroll event to show the way back down.
        readPosition(element);
    }

    // Keep the snapshot's rows stable across unrelated UI updates, including scrolling the thought reading area. Only
    // the entries this tab has, which are the newest: earlier ones load as "Show earlier messages" shows them.
    const unloaded = useMemo(() => loadedFrom(view), [view.order, view.entries]);
    const entries = useMemo(
        () => view.order.slice(unloaded).map((id) => view.entries.get(id)),
        [view.order, view.entries, unloaded],
    );
    // Built again only when the entries change: the app draws for every change to the store, and a streamed answer's
    // updates bring no new entries (`mergeView`).
    const rows = useMemo(() => entries.filter(isRow), [entries]);
    const start = useMemo(() => windowStart(rows, transcriptFrom), [rows, transcriptFrom]);
    const talk = collab();
    const from = useMemo(() => rowsBefore(rows, start, talk), [rows, start, talk]);
    const partial = partialEntry(view.live.generation?.message?.blocks ?? []);
    const items = useMemo(
        () => itemsOf(rows.slice(start), partial, { from, talk }),
        [rows, start, partial, from, talk],
    );
    const custom = hasView("conversation");
    const visible = useMemo(
        () => (custom ? viewRows(items, view.authors, writtenText) : null),
        [custom, items, view.authors],
    );
    const [revealing, setRevealing] = useState(null);
    const results = useMemo(() => {
        const map = new Map();

        for (const entry of [...(history ?? []), ...entries]) {
            if (entry.kind === "toolResult") {
                map.set(entry.callId, entry);
            }
        }

        return map;
    }, [history, entries]);
    const slots = useMemo(
        () => new Map((view.live.tools ?? []).map((slot) => [slot.callId, slot])),
        [view.live.tools],
    );

    // Each lesson's newest call, oldest results first: the steps read it as they draw (`lessonCardAt`).
    setNewestLessonCall(
        useMemo(() => {
            const map = new Map();

            for (const [callId, entry] of results) {
                if (entry.name === "memory" && typeof entry.details?.lesson === "string") {
                    map.set(entry.details.lesson, callId);
                }
            }

            return map;
        }, [results]),
    );
    const [fetching, setFetching] = useState(false);
    // Rows of the catch-up about to be drawn: where the reader looks, before Preact changes the page (it does after this
    // function returns), to keep it there after.
    const drawnRows = useRef(rows);
    // A draw has put rows on screen.
    const shown = useRef(false);

    // Back from a reconnect, with rows on screen: what the server sends now is a catch-up.
    if (open && !wasOpen.current && shown.current) {
        due.current = view;
    }

    wasOpen.current = open;

    // The first view after one that was due is the catch-up: with new rows, they glide, however late they come.
    if (due.current !== null && view !== due.current) {
        due.current = null;

        if (rows !== drawnRows.current && shown.current && view.conversation && !held) {
            keptAt.current = performance.now();
        }
    }

    if (rows !== drawnRows.current) {
        drawnRows.current = rows;
        anchor.current = catching()
            ? anchorOf(scroller.current, column.current, stick.current)
            : null;
    }

    // After a draw that can change the rows, not after every change to the store (each draws the app): to the bottom, or
    // back to where the reader was, before the draw shows. What grows between such draws is the ResizeObserver's below.
    useLayoutEffect(() => {
        const element = scroller.current;

        if (!element) {
            return;
        }

        const grew = rows.length > counted.current;
        const last = observed.current;

        // A short answer can come in the same update as our message. Check the appended rows,
        // never earlier history, a cached session catching up or a reconnect.
        if (
            grew &&
            !stick.current &&
            me &&
            last &&
            last.stream === store.state.streamId &&
            rows[counted.current - 1]?.id === last.id &&
            rows
                .slice(counted.current)
                .some((row) => row.kind === "user" && view.authors?.[row.id] === me)
        ) {
            stick.current = true;
            keep.current = null;
            setShowJump(false);
        }

        if (keep.current !== null) {
            restore(element);
        } else if (stick.current) {
            toEnd(element);
        }

        catchUp(element);
        place(element);
        counted.current = rows.length;

        // The first rows on screen are what the tab or the device kept: the server's view of them is still to come.
        if (!shown.current && rows.length > 0 && !viewSynced(view.conversation?.id)) {
            due.current = view;
        }

        shown.current = rows.length > 0;

        if (rows.length === 0) {
            return;
        }

        // Fix the first row shown, so rows arriving below never push the ones being read off the top: noted without a
        // draw, as this draw began there already (`revealEntry` and "Show earlier messages" read it). While the reader
        // follows along at the bottom, drop the oldest once there are twice as many as a fresh open shows.
        if (rows[start].id !== transcriptFrom) {
            store.note({ transcriptFrom: rows[start].id });
        } else if (grew && stick.current && rows.length - start > 2 * TRANSCRIPT_ROWS) {
            store.set({ transcriptFrom: rows[rows.length - TRANSCRIPT_ROWS].id });
        }
    }, [view, history, start, me]);

    /**
     * The catch-up's rows are drawn and the scroller is where it goes (above): what the reader looked at moves no more
     * than it has to. At the bottom, the new rows glide up into view from where the last one was; scrolled up, the row
     * in view stays where it was, and what came arrives below.
     */
    function catchUp(element) {
        const before = anchor.current;

        anchor.current = null;

        if (before === null || column.current === null) {
            return;
        }

        const { row } = before;

        if (!before.bottom) {
            if (!stick.current && row.isConnected) {
                const top = layoutTop(row, element) - before.at;

                if (Math.abs(top - element.scrollTop) >= 1) {
                    element.scrollTop = top;
                }
            }

            return;
        }

        // If the old row folded away or new rows followed it, glide by what was added below.
        const added = addedBelow(column.current, before);
        const now =
            added || !row.isConnected
                ? before.at - added
                : layoutTop(row, element) + row.offsetHeight - element.scrollTop;

        // Up from where it was, by what came below it: the column starts that far down, and glides up into place. What
        // a glide still running had left to go goes on with this one.
        // A draw that moved nothing (the whole entries for the light ones the session showed with): the glide goes on.
        if (before.at - now < 1 && glide.current?.playState === "running") {
            return;
        }

        const from = before.at - now + glideLeft(glide.current, column.current);

        glide.current?.cancel();
        glide.current = null;
        glideBase.current = null;

        if (!stick.current || from < 1 || motionLevel() === "reduced") {
            return;
        }

        // Longer for more: from a line or two to a screen, then as long as it gets.
        const screens = Math.min(1, from / Math.max(1, element.clientHeight));
        const running = column.current.animate(
            [
                { transform: `translateY(${Math.min(from, 2 * element.clientHeight)}px)` },
                { transform: "none" },
            ],
            {
                duration: Math.round(GLIDE_IN_MS + (GLIDE_LONG_MS - GLIDE_IN_MS) * screens),
                easing: GLIDE_EASING,
            },
        );

        glide.current = running;
        glideBase.current = {
            top: element.scrollTop,
            height: column.current.offsetHeight,
            client: element.clientHeight,
        };
        // Landed: at the bottom, with what grew while it glided.
        running.finished.then(
            () => {
                if (glide.current === running) {
                    glide.current = null;
                    glideBase.current = null;

                    if (stick.current) {
                        toEnd(element);
                    }
                }
            },
            () => {},
        );
    }

    // Held for its changes, a session shows anyway if they do not come soon: the tab's copy, as without the setting.
    useEffect(() => {
        if (!held) {
            return;
        }

        const timer = setTimeout(() => {
            if (store.state.holding === holding) {
                // Its changes still to come are its catch-up, as for a session that was not held.
                keptAt.current = performance.now();
                store.set({ holding: null });
            }
        }, HOLD_MS);

        return () => clearTimeout(timer);
    }, [held, holding]);

    // The conversation gets shorter or taller as what is above the message box changes (the queue, the subagents' list,
    // a message box that grows), and its rows grow between draws (a card that draws late, a font that loads, a line
    // under a reply): stay at the bottom if we were there, before the change shows.
    useEffect(() => {
        const element = scroller.current;

        if (!element) {
            return;
        }

        // Not while a finger moves it, or it glides after one: where it goes is the person's, and on an iPhone a scroll
        // set from script mid-glide does not hold (see `toBottom`).
        let frame;
        // Never yet: the page's clock starts at 0 when it loads, so 0 would read as a finger let go just now.
        let released = -Infinity;
        let moved = -Infinity;

        const down = () => {
            if (!touching.current) {
                touching.current = true;
                pendingFollow.current = false;
                moved = -Infinity;
            }
        };

        const up = (event) => {
            // A finger on another row still holds the transcript. One on the composer does not:
            // its release never reaches this scroller.
            if (Array.from(event.touches).some((touch) => element.contains(touch.target))) {
                return;
            }

            touching.current = false;
            released = performance.now();

            // After a hold with no scroll, catch the updates that arrived under the finger, even the last one.
            if (stick.current && pendingFollow.current) {
                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(() => {
                    if (stick.current && !gliding()) {
                        toEnd(element);
                    }
                });
            }
        };

        let width = element.clientWidth;
        let line = null;
        let adjusted;

        const remember = () => {
            line =
                !stick.current && element.scrollTop > 0 && column.current
                    ? readingLine(element, column.current)
                    : null;
        };

        const scrolled = () => {
            moved = performance.now();

            // Keep the original word across successive resize frames, including browser anchoring.
            if (element.scrollTop !== adjusted && width === element.clientWidth) {
                remember();
            }

            adjusted = undefined;
        };

        const gliding = () =>
            touching.current ||
            (performance.now() - released < GLIDE_MS && performance.now() - moved < 100);

        // A disclosure unrolls in place. Pause before its draw, then check the new distance before paint.
        // The next streamed words must not carry the open step away from under the reader.
        const disclose = (event) => {
            if (
                event.target.closest?.(
                    ".activity-head, .step-head, .timeline-earlier, .code [data-more], .inline-artifact :is(.rich-tabs button, .rich-run)",
                )
            ) {
                const group = event.target.closest(".activity");
                const shift =
                    group?.parentElement === column.current && motionLevel() !== "reduced"
                        ? activityShift(column.current, shifting.current, { group })
                        : null;

                stick.current = false;
                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(() => {
                    readPosition(element);

                    if (
                        shift &&
                        group.isConnected &&
                        !touching.current &&
                        !document.hidden &&
                        motionLevel() !== "reduced"
                    ) {
                        stopShift();
                        shifting.current = shift();
                    }
                });
            }
        };

        // Other changes near a tap or a key can also be something the reader opened.
        let pressed = -Infinity;

        const press = () => {
            interruptGlide(element);
            stopShift();
            pressed = performance.now();
        };

        // A wheel up ends the follow before its smooth scroll moves: what grows in between must not take the reader down.
        const wheel = (event) => {
            stopShift();

            if (event.deltaY < 0 && !event.ctrlKey && element.scrollTop > 0) {
                interruptGlide(element);
                stick.current = false;
            }
        };

        const opened = (changes) =>
            performance.now() - pressed < OPENED_MS &&
            changes.every((change) => change.target !== element);
        const barShift = composerMovement(element);
        const observer = new ResizeObserver((changes) => {
            const pane = changes.find((change) => change.target === element);
            const bars = pane && column.current && barShift(column.current);

            if (pane) {
                const next = element.clientWidth;

                if (
                    next &&
                    next !== width &&
                    !stick.current &&
                    keep.current === null &&
                    !gliding() &&
                    getSelection()?.isCollapsed &&
                    line
                ) {
                    element.scrollTop += line();
                    adjusted = element.scrollTop;
                }

                width = next || width;
                hiddenPane.current = pane.contentRect.height === 0;

                if (hiddenPane.current) {
                    stopShift();
                }
            }

            if (keep.current !== null) {
                restore(element);
            } else if (stick.current && !gliding() && !opened(changes)) {
                // Continue can take more room than the live line it replaces, especially on touch screens.
                const before = !pane && recovering.current ? element.scrollTop : null;

                toEnd(element);
                const offset = before === null ? bars : element.scrollTop - before;

                if (
                    offset &&
                    changes.length === 1 &&
                    !document.hidden &&
                    !element.hasAttribute("data-approval") &&
                    !isAssistantOpen() &&
                    !catching() &&
                    getSelection()?.isCollapsed &&
                    motionLevel() !== "reduced"
                ) {
                    const shift = activityShift(column.current, shifting.current, { offset });

                    stopShift();
                    shifting.current = shift();
                }
            } else if (!stick.current) {
                if (pane && !line) {
                    remember();
                }

                // What grew below the reader: they are that much further from the bottom (`transcriptPlace`).
                place(element);
            }
        });

        // Web Animations do not follow CSS when the app or system motion setting changes.
        const motion = new MutationObserver(() => {
            if (motionLevel() === "reduced") {
                stopShift();
                glide.current?.finish();
            }
        });

        motion.observe(document.documentElement, { attributeFilter: ["data-motion"] });
        document.addEventListener("visibilitychange", stopShift);
        element.addEventListener("click", disclose, true);
        element.addEventListener("touchstart", down, { passive: true });
        element.addEventListener("touchend", up, { passive: true });
        element.addEventListener("touchcancel", up, { passive: true });
        element.addEventListener("scroll", scrolled, { passive: true });
        element.addEventListener("pointerdown", press, { capture: true, passive: true });
        element.addEventListener("keydown", press, { capture: true, passive: true });
        element.addEventListener("wheel", wheel, { passive: true });
        observer.observe(element);

        if (column.current) {
            observer.observe(column.current);
        }

        return () => {
            stopShift();
            motion.disconnect();
            document.removeEventListener("visibilitychange", stopShift);
            observer.disconnect();
            cancelAnimationFrame(frame);
            touching.current = false;
            element.removeEventListener("click", disclose, true);
            element.removeEventListener("touchstart", down);
            element.removeEventListener("touchend", up);
            element.removeEventListener("touchcancel", up);
            element.removeEventListener("scroll", scrolled);
            element.removeEventListener("pointerdown", press, { capture: true });
            element.removeEventListener("keydown", press, { capture: true });
            element.removeEventListener("wheel", wheel);
        };
    }, [view.conversation?.id]);

    // A jump to a message (`jumpToEntry`) leaves the bottom, until the reader scrolls or taps: its smooth scroll starts
    // near the bottom, where `onScroll` would follow along again, and the next update (earlier rows that load for it)
    // would take them back down.
    useEffect(() => {
        const away = ({ detail }) => {
            // A replacement may omit the row Find asked for. Let the standard transcript reveal it.
            if (hasView("conversation") && !document.getElementById(`entry-${detail}`)) {
                setRevealing(viewKey("conversation"));
            }

            jumping.current = true;
            stick.current = false;
            keep.current = null;
            scroller.current?.style.removeProperty("overflow-anchor");
        };

        const back = () => (jumping.current = false);
        const takes = ["wheel", "touchstart", "pointerdown", "keydown"];

        document.addEventListener("pocket:reveal", away);

        for (const name of takes) {
            document.addEventListener(name, back, { capture: true, passive: true });
        }

        return () => {
            document.removeEventListener("pocket:reveal", away);

            for (const name of takes) {
                document.removeEventListener(name, back, { capture: true });
            }
        };
    }, []);

    // Images finish loading after the transcript renders and make it taller: stay at the bottom if we were there.
    useEffect(() => {
        const element = scroller.current;

        if (!element) {
            return;
        }

        const onLoad = (event) => {
            if (event.target?.tagName === "IMG" && stick.current) {
                toEnd(element);
            }
        };

        element.addEventListener("load", onLoad, true);

        return () => element.removeEventListener("load", onLoad, true);
    }, [view.conversation?.id]);

    // Only a live update after the first synced view may animate rows. Loading earlier messages
    // keeps `live`; a reconnect changes the stream. A catch-up already moves the column as a whole.
    const conversationId = view.conversation?.id;
    const previous = observed.current;
    const arriving =
        previous &&
        previous.stream === store.state.streamId &&
        previous.live !== view.live &&
        (!previous.first || previous.first === rows[start]?.id) &&
        open &&
        viewSynced(conversationId) &&
        !hiddenPane.current &&
        !document.hidden &&
        !isAssistantOpen() &&
        motionLevel() !== "reduced";

    settle(arriving ? conversationId : null);

    // Measure a sent message or a change of group or step, never a chunk of text or output.
    const appended = rows[counted.current];
    const sent =
        appended?.kind === "user" &&
        me &&
        view.authors?.[appended.id] === me &&
        rows[counted.current - 1]?.id === previous?.id;
    const tail = items.at(-1);
    const steps = tail?.type === "activity" ? tail.steps.length : 0;
    const handoff =
        previous?.live.busy !== view.live.busy &&
        (items.at(-2)?.type === "activity" ||
            (view.live.busy && items.at(-3)?.type === "activity"));
    const shift =
        arriving &&
        stick.current &&
        !touching.current &&
        !catching() &&
        !view.approvals?.length &&
        (sent || steps !== previous.steps || (steps && previous.approval) || handoff) &&
        getSelection()?.isCollapsed &&
        activityShift(column.current, shifting.current, { sent });

    // Only a new final reply, never streamed words or history.
    const replyStatus = useRef(null);

    useLayoutEffect(() => {
        const last = observed.current;
        const newest = rows.at(-1);
        const stream = store.state.streamId;

        settle(null);

        if (shift || view.approvals?.length || motionLevel() === "reduced" || !stick.current) {
            stopShift();
        }

        if (shift && stick.current) {
            shifting.current = shift();
        }

        observed.current =
            open && viewSynced(conversationId)
                ? {
                      stream,
                      id: newest?.id ?? 0,
                      first: rows[start]?.id,
                      live: view.live,
                      steps,
                      approval: Boolean(view.approvals?.length),
                  }
                : null;

        if (!last || !observed.current || !replyStatus.current || !newest || newest.id <= last.id) {
            return;
        }

        replyStatus.current.textContent =
            last.stream === stream &&
            !document.hidden &&
            !isAssistantOpen() &&
            newest.kind === "assistant" &&
            newest.stopReason === "stop" &&
            newest.blocks.some(says)
                ? "Pi replied."
                : "";
    }, [view, start]);

    // A `!` command whose entry arrived is no longer pending.
    const shells = useMemo(() => rows.filter((row) => row.kind === "shell").length, [rows]);
    const lastRowId = rows.at(-1)?.id;
    const seenRowId = useRef(lastRowId);
    const seenConversation = useRef(view.conversation?.id);

    useEffect(() => {
        if (seenConversation.current !== view.conversation?.id) {
            seenConversation.current = view.conversation?.id;
            seenRowId.current = lastRowId;
            setNewWhileAway(false);

            return;
        }

        if (lastRowId !== undefined && lastRowId !== seenRowId.current) {
            const grew = lastRowId > seenRowId.current;

            seenRowId.current = lastRowId;

            if (grew && showJump && !stick.current) {
                setNewWhileAway(true);
            }
        }
    }, [lastRowId, view.conversation?.id, showJump]);

    useEffect(() => {
        const pending = store.state.pendingShells;
        const left = pending.filter(
            (each) =>
                Date.now() - each.at < PENDING_MS &&
                !rows.some((row) => row.kind === "shell" && row.taskId === each.taskId),
        );

        if (left.length !== pending.length) {
            store.set({ pendingShells: left });
        }
    }, [shells]);

    const onScroll = () => readPosition(scroller.current, true);
    const newest = entries.at(-1);
    // Stopping before the first answer drops busy before the session list reports the stop.
    // Hold one line for the handoff, never the status or its buttons.
    const [ending, leaving] = usePresence(
        view.live.busy && newest?.kind === "user" && motionLevel() !== "reduced" ? newest.id : null,
        450,
    );

    const jumpToBottom = (event) => {
        const element = scroller.current;

        keep.current = null;
        jumping.current = false;
        stick.current = true;
        toBottom(element);
        setShowJump(false);
        setNewWhileAway(false);

        if (event.detail === 0) {
            element.focus({ preventScroll: true });
        }
    };

    const approvals = view.approvals ?? [];
    const busy = view.live.busy;
    const offer = showJump && conversationId != null && !missing && !held && !approvals.length;

    // Outside the scrollport: never cover a control or a selection, or move the bottom we measure.
    useLayoutEffect(() => {
        if (!offer) {
            return;
        }

        const show = jumpSlot.current;
        const label = newWhileAway ? "New messages, jump to bottom" : "To the bottom";

        show(html`<button
            class=${`jump ${newWhileAway ? "jump-new" : ""}`}
            aria-label=${label}
            title=${label}
            onClick=${jumpToBottom}
        >
            <${Icon} name="down" />
            ${(busy || newWhileAway) && html`<span class=${`jump-dot ${busy ? "pulse" : ""}`} aria-hidden="true"></span>`}
        </button>`);

        return () => show(null);
    }, [offer, busy, newWhileAway]);

    if (missing) {
        return html`<main class="scroller">
            <div class="empty">
                <p>${missing}</p>
                <button class="button" onClick=${() => navigate(null)}>All sessions</button>
            </div>
        </main>`;
    }

    if (!view.conversation || held) {
        const { connection, sessions, conversationId } = store.state;
        const title = sessions.find((session) => session.id === conversationId)?.title;

        // Nothing kept anywhere, or a session held for its changes: the loading screen in the session's own pane.
        const caption =
            connection === "connecting"
                ? "connecting"
                : connection === "open"
                  ? "loading session"
                  : "reconnecting";

        return html`<main class="scroller">
            <${Boot} inline caption=${caption} detail=${title ?? ""} />
        </main>`;
    }

    const keepPlace = () => {
        const element = scroller.current;

        if (!element) {
            return;
        }

        keep.current = rowsHeight(element) - element.scrollTop;
        keepRow.current = null;
        stick.current = false;
    };

    const showEarlier = () => {
        if (start >= TRANSCRIPT_ROWS || unloaded === 0) {
            keepPlace();
            store.set({ transcriptFrom: rows[Math.max(0, start - TRANSCRIPT_ROWS)].id });

            return;
        }

        // Not here yet: load the rows to show (and as many more), then show them.
        const id = conversation.id;

        setFetching(true);
        attempt(async () => {
            await loadEarlier({ rows: 2 * TRANSCRIPT_ROWS });
            const { view: now } = store.state;

            if (now.conversation?.id !== id) {
                return;
            }

            const loaded = now.order
                .slice(loadedFrom(now))
                .map((entryId) => now.entries.get(entryId))
                .filter(isRow);
            const at = loaded.findIndex((row) => row.id === rows[start]?.id);

            keepPlace();
            store.set({ transcriptFrom: loaded[Math.max(0, at - TRANSCRIPT_ROWS)]?.id ?? null });
        }).finally(() => setFetching(false));
    };

    const first = entries[0];
    const compacting = (view.live.compactions ?? []).length > 0;
    const conversation = view.conversation;
    const started = runStart(conversation.id, entries, busy);
    // Only a session this person can see is in their list.
    const { sessions, sessionsLoaded } = store.state;
    const source =
        conversation.forkedFrom && sessions.find((each) => each.id === conversation.forkedFrom.id);
    // The last run failed with no answer that says so (its compaction failed, say): the line stays until a run starts.
    // A failed answer after the newest message says it under itself already.
    const said =
        entries.findLast((entry) => entry?.kind === "assistant" || entry?.kind === "user")
            ?.stopReason === "error";
    const failure =
        busy || said
            ? undefined
            : sessions.find((each) => each.id === conversation.id && each.failed === true)?.failure;
    const stoppedAt = sessions.find((each) => each.id === conversation.id)?.stopped?.at;
    const stoppedEarly =
        !busy &&
        newest?.kind === "user" &&
        typeof stoppedAt === "number" &&
        stoppedAt >= (newest.at ?? Infinity);

    const empty = () => entries.length === 0 && !busy && html`<${EmptyHint} view=${view} />`;
    const transcript = () => html`<${Items}
        items=${items}
        results=${results}
        slots=${slots}
        approvals=${approvals}
        busy=${busy}
        conversationId=${conversation.id}
    />`;
    const builtIn = () => [empty(), transcript()];
    const waiting = custom || busy || compacting ? cardWaiting(view.surfaces) : "";
    const reveal = custom && revealing === viewKey("conversation");
    // A parked input card and the latest run's failure or stop must stay reachable in a summary-only view.
    const recoveringRun =
        custom &&
        !busy &&
        ((tail?.type === "reply" && ["error", "aborted"].includes(tail.entry.stopReason)) ||
            (tail?.type === "activity" && stoppedInCall(tail, results)));
    const body =
        !custom || reveal || waiting || recoveringRun
            ? builtIn()
            : renderView("conversation", builtIn, () => ({
                  model: {
                      conversationId,
                      title: conversation.title ?? "New session",
                      busy,
                      hasEarlier:
                          start > 0 ||
                          unloaded > 0 ||
                          first?.kind === "compaction" ||
                          first?.kind === "reset",
                      rows: visible,
                  },
                  actions: {
                      open(id) {
                          if (typeof id === "string" && visible.some((row) => row.id === id)) {
                              openTranscriptEntry(conversationId, Number(id));
                          }
                      },
                      bottom() {
                          if (scroller.current && store.state.conversationId === conversationId) {
                              jumpToBottom({ detail: 0 });
                          }
                      },
                  },
                  parts: { Empty: empty, Transcript: transcript },
              }));

    return html`<main
        class="scroller"
        tabindex="0"
        data-approval=${approvals.length ? "pending" : undefined}
        ref=${scroller}
        onScroll=${onScroll}
    >
        <span class="reply-status" role="status" aria-live="polite" ref=${replyStatus}></span>
        <div
            class=${`transcript ${entrance.current}`}
            data-part="transcript"
            ref=${column}
            onAnimationEnd=${landed}
            onAnimationCancel=${landed}
        >
            ${
                conversation.forkedFrom &&
                sessionsLoaded &&
                (source
                    ? html`<button class="breadcrumb" onClick=${() => navigate(source.id)}>
                        <${Icon} name="fork" size=${14} /> Forked from ${source.title ?? "New session"}
                    </button>`
                    : html`<p class="muted small">
                        <${Icon} name="fork" size=${14} /> Forked from another session
                    </p>`)
            }
            ${
                start > 0 || unloaded > 0
                    ? html`<div class="divider">
                        <button class="link" disabled=${fetching} onClick=${showEarlier}>
                            ${fetching ? html`<${Spinner} /> Loading earlier messages` : "Show earlier messages"}
                        </button>
                    </div>`
                    : first &&
                      (first.kind === "compaction" || first.kind === "reset") &&
                      html`<${History}
                          firstId=${first.id}
                          results=${results}
                          keepPlace=${keepPlace}
                          conversationId=${conversation.id}
                      />`
            }
            ${
                reveal &&
                html`<div class="divider">
                    <button class="link" onClick=${() => setRevealing(null)}>
                        Back to custom view
                    </button>
                </div>`
            }
            ${body}
            <${PendingShells} conversationId=${conversation.id} rows=${rows} />
            ${approvals.map(
                (approval) => html`<${ApprovalCard} key=${approval.id} approval=${approval} />`,
            )}
            ${
                failure &&
                html`<div class="error-box run-failure" data-part="run-failure" role="alert">
                    <div>Run failed: ${failure}</div>
                    <${TurnRecovery} kind="error" errorText=${failure} />
                </div>`
            }
            ${
                leaving &&
                ending === newest?.id &&
                !failure &&
                !stoppedEarly &&
                !compacting &&
                html`<div class="turn-exit" aria-hidden="true"><span class="live-dot"></span></div>`
            }
            ${
                stoppedEarly &&
                html`<div class="reply" data-part="reply">
                    <div class=${`stopped-end ${ending === newest.id ? "arriving" : ""}`}
                        ref=${ending === newest.id ? recovering : undefined}>
                        <span class="muted small">Stopped.</span>
                        <${TurnRecovery} kind="stopped" />
                    </div>
                </div>`
            }
            ${
                (busy || compacting) &&
                html`<${LiveLine}
                    live=${view.live}
                    approvals=${approvals}
                    cardWaiting=${waiting}
                    start=${started}
                    entries=${entries}
                    conversationId=${conversation.id}
                />`
            }
        </div>
    </main>
    ${
        showJump &&
        approvals.length > 0 &&
        html`<${ApprovalJump}
            label=${pendingLabel(approvals)}
            scroller=${scroller}
            column=${column}
            touching=${touching}
            onJump=${jumpToBottom}
        />`
    }`;
}
