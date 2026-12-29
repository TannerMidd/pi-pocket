// The live line while Pi works: how long the run has taken, what it does now, and Pi's thinking above it.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { fromServer } from "./seen.js";
import { actions, attempt, canSteer, notify, openSheet, store } from "./store.js";
import { prefs } from "./theme.js";
import { formatDuration, html, Icon } from "./ui.js";
import { clock, COARSE, keep, Memo, settledFor } from "./transcript-shared.js";
import { drawThought, THOUGHT } from "./transcript-thought.js";
import { viewKey } from "./views.js";

/** When the runs this tab saw started, per conversation: the newest message then, and the time. */
const runsSeen = new Map();

/**
 * When the running work started: when the newest message was sent, if this run is its answer; otherwise when this tab
 * first saw it run (a retry, or a run this tab opened in the middle of). A steer joins the run on the clock; a message
 * queued for after a run starts the clock again, once that run gave its answer.
 */
export function runStart(conversationId, entries, busy) {
    if (!busy) {
        runsSeen.delete(conversationId);

        return undefined;
    }

    const at = entries.findLastIndex((entry) => entry.kind === "user");
    const newest = entries[at];
    const finished = (from, to) =>
        entries
            .slice(from, to)
            .some((entry) => entry.kind === "assistant" && entry.stopReason !== "toolUse");

    const begin = () => {
        // Pi answered it already (stopped, failed, or done): this run is not that message's.
        const sent =
            newest?.at === undefined || finished(at + 1)
                ? undefined
                : Math.min(Date.now(), fromServer(newest.at));

        return { message: newest?.id, at: sent ?? Date.now() };
    };

    let seen = runsSeen.get(conversationId);

    if (seen === undefined) {
        seen = begin();
    } else if (seen.message !== newest?.id) {
        const before = entries.findIndex((entry) => entry.id === seen.message);

        seen = finished(before + 1, at) ? begin() : { ...seen, message: newest?.id };
    }

    keep(runsSeen, conversationId, seen);

    return seen.at;
}

/** A question can be yours to answer without the call beside it being yours to allow. */
function pendingText(approvals) {
    const { me, server, users } = store.state;
    const questions = approvals.some((each) => each.form);

    if (questions && approvals.some((each) => !each.form)) {
        return "Question and approval pending";
    }

    if (questions) {
        const yours = me && canSteer() && approvals.some((each) => each.requestedBy === me.id);

        return yours ? "Waiting for your answer" : "Waiting for an answer";
    }

    const yours =
        me &&
        canSteer() &&
        approvals.some(
            ({ requestedBy, ownerOnly }) =>
                users?.some((user) => user.id === requestedBy && user.role !== "viewer") &&
                (me.role === "owner" ||
                    (!ownerOnly && (server?.approvalRule !== "others" || requestedBy !== me.id))),
        );

    return yours ? "Waiting for your approval" : "Waiting for approval";
}

/**
 * The live thinking of the sessions in this tab: the ones someone opened or folded by hand (true open, false folded).
 * Show thinking says how it starts (open, or folded until opened), and a hand's choice holds from one run to the next,
 * and over a reload.
 */
const THINKING_CHOICE_KEY = "pocket.thinkingChoice";
/** The sessions folded by hand before Show thinking had three modes: a list of ids. */
const THINKING_FOLDED_KEY = "pocket.thinkingFolded";

/** What this tab kept of those choices, as `[id, open]` pairs. */
function keptThinkingChoices() {
    try {
        const kept = JSON.parse(sessionStorage.getItem(THINKING_CHOICE_KEY) ?? "[]");
        const folded = JSON.parse(sessionStorage.getItem(THINKING_FOLDED_KEY) ?? "[]");

        return [
            ...(Array.isArray(folded) ? folded.map((id) => [id, false]) : []),
            ...(Array.isArray(kept) ? kept.filter((pair) => Array.isArray(pair)) : []),
        ];
    } catch {
        return [];
    }
}

const thinkingChoices = new Map(keptThinkingChoices());

/** Whether a session's live thought shows: opened or folded by hand, else as Show thinking says. */
const showsLiveThought = (conversationId) =>
    thinkingChoices.get(conversationId) ?? prefs().showThinking === "open";

/**
 * The active response is authoritative, even before it shares any thinking: never pass an old thought off as the new
 * one. While tools work, use only the latest response in this turn, even if it shared no thinking. Keys follow
 * responses and block positions, not text prefixes: two thoughts may start with the same words.
 */
function newestThought(generation, entries) {
    if (generation !== undefined) {
        const blocks = generation.message?.blocks ?? [];
        const index = blocks.findLastIndex((block) => block.type === "thinking");

        if (index === -1) {
            return null;
        }

        const previous = entries.findLast((entry) => entry.kind === "assistant")?.id;

        return {
            block: blocks[index],
            key: `live:${previous}:${generation.attempt}:${index}`,
            handoff: `${previous}:${index}`,
            writing: true,
        };
    }

    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];

        if (entry.kind === "user") {
            break;
        }

        if (entry.kind !== "assistant") {
            continue;
        }

        const at = entry.blocks.findLastIndex((block) => block.type === "thinking");
        const previous = entries.findLast(
            (each, before) => before < index && each.kind === "assistant",
        )?.id;

        return at === -1
            ? null
            : {
                  block: entry.blocks[at],
                  key: `entry:${entry.id}:${at}`,
                  handoff: `${previous}:${at}`,
                  writing: false,
              };
    }

    return null;
}

/**
 * A quiet reading area above the live line, separate from the timeline's Thought steps. Follow new words until the
 * reader scrolls up; follow again for a new thought, but not when the current response is saved for the tool phase.
 * Mounted only when open, and memoized away from the live timer: no selection, text diff, or layout work while hidden.
 */
function LiveThought({ generation, entries, id, conversationId, arriving }) {
    const [fresh] = useState(arriving);
    const box = useRef(null);
    const follow = useRef(true);
    const previous = useRef(null);
    const thought = newestThought(generation, entries);
    const text = thought?.block.redacted ? "" : (thought?.block.text ?? "");
    // A coalesced update can skip whole responses. Only the same response/block keeps the reader's scroll.
    const handedOff =
        previous.current?.writing === true &&
        thought?.writing === false &&
        previous.current.handoff === thought.handoff;

    if (thought?.key !== previous.current?.key && !handedOff) {
        follow.current = true;
    }

    previous.current = thought;

    useLayoutEffect(() => {
        if (follow.current && box.current) {
            box.current.scrollTop = box.current.scrollHeight;
        }
    }, [text, thought?.key]);

    const onScroll = () => {
        const element = box.current;

        follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
    };

    const empty = text === "";
    const label = empty ? "Thinking" : thought.writing ? "Current thought" : "Latest thought";
    const shown = !empty
        ? text
        : thought?.block.redacted
          ? "The model has hidden its thinking."
          : generation !== undefined && generation.message === undefined
            ? "Waiting for thinking text…"
            : "No thinking text shared for this response.";

    const words = () => html`<div
        class=${`live-thought-text ${empty ? "is-empty" : ""}`}
        ref=${box}
        onScroll=${onScroll}
        tabindex="0"
        role="region"
        aria-label=${label}
    >${shown}</div>`;
    const original = () => html`<div class="live-thought-label">${label}</div>${words()}`;

    return html`<section
        class=${`live-thought ${fresh ? "arriving" : ""}`}
        id=${id}
        aria-label="Pi's thinking"
    >
        ${drawThought(
            {
                conversationId,
                block: thought?.block,
                part: "Live",
                label,
                streaming: Boolean(thought?.writing),
                open: true,
                words,
            },
            original,
        )}
    </section>`;
}

/**
 * The end of the live turn, in one line: what Pi does (thinks, works, waits for an approval, retries a failed request,
 * compacts its context), for how long, and how to stop it. Screen readers hear what it does when that changes, not the
 * seconds counting. With Show thinking on (Open or Folded), Pi's newest thought shows above the line, and a chevron
 * before the line's dot folds it; folded, nothing of the thought is drawn or looked for.
 */
export function LiveLine({ live, approvals, cardWaiting = "", start, entries, conversationId }) {
    const [fresh] = useState(() => settledFor === conversationId);
    const [, tick] = useState(0);
    const [whyOpen, setWhyOpen] = useState(false);
    const line = useRef(null);
    /** Where the line was on screen as the thought above it opened or closed, to keep it there. */
    const was = useRef(null);

    useEffect(() => {
        const timer = setInterval(() => tick((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, []);

    const whyText = live.limit?.reason ?? live.generation?.retry?.error ?? "";

    useEffect(() => {
        setWhyOpen(false);
    }, [whyText]);

    const thinking = prefs().showThinking !== "off";
    const open = thinking && showsLiveThought(conversationId);

    // Only as the thought opens or closes: not on the line's every tick.
    useLayoutEffect(() => {
        if (was.current === null) {
            return;
        }

        line.current.closest(".scroller").scrollTop +=
            line.current.getBoundingClientRect().top - was.current;
        was.current = null;
    }, [open]);

    const fold = () => {
        was.current = line.current.getBoundingClientRect().top;
        thinkingChoices.set(conversationId, !open);

        try {
            sessionStorage.setItem(THINKING_CHOICE_KEY, JSON.stringify([...thinkingChoices]));
        } catch {
            // Storage is full or off: the choice still holds in this page.
        }

        tick((n) => n + 1);
    };

    const partial = live.generation?.message?.blocks ?? [];
    const retry = live.generation?.retry;
    // The request waits to retry (`limit-gate.ts`), with a fixed reason from the server.
    const limit = live.limit;
    const working = (live.tools ?? []).some((slot) => slot.status !== "done");
    const waiting = approvals.length > 0 || cardWaiting !== "";
    const seconds = retry ? Math.ceil((fromServer(retry.at) - Date.now()) / 1000) : 0;
    let state;

    if (approvals.length > 0) {
        state = pendingText(approvals);
    } else if (cardWaiting) {
        state = cardWaiting;
    } else if (limit) {
        state = "Waiting to retry";
    } else if (retry) {
        state = "Retrying";
    } else if ((live.compactions ?? []).length > 0) {
        state = "Compacting context";
    } else if (working || (partial.length > 0 && partial.at(-1).type !== "thinking")) {
        state = "Working";
    } else {
        state = "Thinking";
    }

    const thoughtId = `live-thought-${conversationId}`;

    return html`${
        open &&
        html`<${Memo} deps=${[live.generation, entries, conversationId, viewKey(THOUGHT)]}>
            <${LiveThought}
                conversationId=${conversationId}
                generation=${live.generation}
                entries=${entries}
                id=${thoughtId}
                arriving=${fresh || was.current !== null}
            />
        <//>`
    }
        <div
            class=${`live-line ${waiting ? "waiting" : ""} ${fresh ? "arriving" : ""}`}
            data-part="live-line"
            ref=${line}
        >
        ${
            thinking &&
            html`<button
                class=${`live-fold ${open ? "open" : ""}`}
                aria-expanded=${open}
                aria-controls=${thoughtId}
                aria-label=${open ? "Hide Pi's thinking" : "Show Pi's thinking"}
                title=${open ? "Hide Pi's thinking" : "Show Pi's thinking"}
                onClick=${fold}
            ><${Icon} name="chevron" size=${14} class="chev" /></button>`
        }
        <span class="live-dot" data-part="live-mark" aria-hidden="true"></span>
        <span class="live-state" role="status">
            ${state}${retry && !waiting && seconds > 0 && html`<span aria-hidden="true"> in ${seconds}s</span>`}${retry && !waiting && html`<span class="muted"> (attempt ${(live.generation?.attempt ?? 0) + 1})</span>`}
        </span>
        ${
            limit &&
            !waiting &&
            html`<span class="live-limit" data-part="live-limit">
                ${limit.probing ? "trying now" : `next try in ${formatDuration(fromServer(limit.until) - Date.now())}`}${
                    limit.resetAt !== undefined && ` · resets ${clock(limit.resetAt)}`
                }
            </span>`
        }
        ${start !== undefined && html`<span class="live-time" aria-hidden="true">${limit && !waiting ? "run time " : ""}${formatDuration(Date.now() - start)}</span>`}
        ${
            limit &&
            !waiting &&
            html`<button
                type="button"
                class=${`live-why ${whyOpen ? "open" : ""}`}
                aria-expanded=${whyOpen}
                title=${limit.reason}
                onClick=${() => setWhyOpen((openNow) => !openNow)}
            >
                ${limit.reason}
            </button>`
        }
        ${
            limit &&
            !waiting &&
            canSteer() &&
            !limit.probing &&
            html`<button
                class="live-retry"
                data-part="live-retry"
                title="Send the request now. Stop ends the wait."
                onClick=${() =>
                    attempt(async () => {
                        // The gate takes one try each 30 seconds: a press it ignores says so.
                        if ((await actions.retryLimit(conversationId))?.ok === false) {
                            notify("info", "Already trying: wait a moment.");
                        }
                    })}
            >Retry now</button>`
        }
        ${
            limit &&
            !waiting &&
            canSteer() &&
            html`<button
                class="live-retry"
                data-part="live-switch-model"
                onClick=${() => openSheet({ type: "model" })}
            >Switch model</button>`
        }
        ${
            limit &&
            !waiting &&
            canSteer() &&
            html`<button
                class="live-retry live-stop"
                data-part="live-stop"
                onClick=${() => attempt(actions.abort)}
            >Stop</button>`
        }
        ${
            retry &&
            !waiting &&
            html`<button
                type="button"
                class=${`live-why ${whyOpen ? "open" : ""}`}
                aria-expanded=${whyOpen}
                title=${`Attempt ${(live.generation?.attempt ?? 0) + 1}, after: ${retry.error}`}
                onClick=${() => setWhyOpen((openNow) => !openNow)}
            >
                ${retry.error}
            </button>`
        }
        ${
            live.busy &&
            canSteer() &&
            !COARSE.matches &&
            html`<span class="live-esc" title="Press Esc twice">Esc ×2 stops</span>`
        }
    </div>`;
}
