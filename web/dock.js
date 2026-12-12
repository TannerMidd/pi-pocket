// The dock: what sits above the message box (who is typing, the queue, and the bars), and how it shares the room
// with the conversation. The bars always show whole. The rest of the dock's share goes to the two parts that scroll,
// the queue and the subagents' list:
//
// - The dock's share is 45% of the room the conversation and the dock have together, so a taller message box, a phone's
//   keyboard, or a short window all leave the conversation the rest.
// - Folded, the queue takes what the bars leave, one row at least.
// - Unfolded, the list takes it, one whole row at least: the queue keeps two rows if it can, else one, else it folds
//   away to how many wait.
// - The count of waiting messages shows whenever the queue does not show them all.
// - When the bars would leave the conversation too little (a short screen with several of them), the plan, goal, and
//   trust bars keep one line each: their words cut short, their buttons whole. Who drives keeps its own, for the people
//   to hand over to. Bars that still need more than the share show whole: the dock grows past it.
// - If they still leave too little, the plan, goal, and watch bars fold into one line, with Show to open them.
// - If the bars leave less than a quarter of the room, the dock scrolls. If even one control and a few lines cannot
//   fit together, the window scrolls instead, with the message box at its lower edge; then a call that waits for an
//   answer in the list shows whole, with Deny and Allow, as far as the window goes.
//
// CSS cannot measure the bars, so this sets the queue's and the list's heights. It does so as the dock's content changes
// (not after every draw of the message box, which comes with each word Pi streams), and whenever the conversation's
// height changes (a window resized, a message box that grew).
import { useLayoutEffect, useRef } from "preact/hooks";

/** The dock's share of the room it and the conversation have together. */
const SHARE = 0.45;
/** Below this share of that room for the conversation, the bars keep one line each. */
const LEAST_CONVERSATION = 0.3;
/** What the conversation keeps whatever the dock holds: this share of the room, up to a few lines. */
const FLOOR = 0.25;

/** An element's height with its margins; nothing for none. */
function outer(element) {
    if (!element) {
        return 0;
    }

    const style = getComputedStyle(element);

    return (
        element.getBoundingClientRect().height +
        parseFloat(style.marginTop) +
        parseFloat(style.marginBottom)
    );
}

const height = (element) => element?.getBoundingClientRect().height ?? 0;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/** How tall the conversation's content is, a few lines at least: less than its room when it is short. */
function conversationHeight(pane, rem) {
    const scroller = pane?.querySelector(":scope > .scroller");

    if (!scroller) {
        return Infinity;
    }

    let sum = 0;

    for (const child of scroller.children) {
        sum += outer(child);
    }

    return Math.max(sum, 6 * rem);
}

/**
 * The room the conversation and the dock have together: their window, less what else is in it (the top bar, peek
 * tiles) and the rest of the message box. Not the two heights added up: a conversation squeezed to nothing would make
 * that too much.
 */
function shared(dock, minimum) {
    const wrap = dock.closest(".composer-wrap");
    const pane = wrap?.parentElement;

    if (!pane) {
        return innerHeight * 0.5;
    }

    const style = getComputedStyle(pane);
    let room = pane.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);

    for (const child of pane.children) {
        if (child !== wrap && !child.classList.contains("scroller")) {
            room -= outer(child);
        }
    }

    // A Peek strip can take more room than a long draft leaves for the conversation. On desktop
    // let the editor give way first. Add its current height back so the limit cannot feed on itself.
    const editor = wrap.querySelector(":scope > .composer-edit");

    if (editor) {
        const strip = pane.querySelector(":scope > .peek-strip");
        const reserve = Math.max(minimum, pane.clientHeight / 5);
        const limit =
            strip && !matchMedia("(pointer: coarse)").matches
                ? room - (outer(wrap) - height(dock) - height(editor)) - reserve
                : null;

        editor.style.setProperty("--peek-limit", limit === null ? "" : `${Math.floor(limit)}px`);
    }

    return Math.max(0, room - (outer(wrap) - height(dock)));
}

/** Share the dock's room: set the queue's and the list's heights, and whether the queue folds and its count shows. */
export function fitDock(dock) {
    if (!dock?.isConnected) {
        return;
    }

    const queue = dock.querySelector(":scope > .inbox");
    const count = dock.querySelector(":scope > .inbox-count");
    // The Team bar and the subagents bar look alike: the one unfolded gets the room, the first when both are.
    const bar =
        dock.querySelector(":scope > .agents-bar.open") ??
        dock.querySelector(":scope > .agents-bar");
    const list = bar?.querySelector(".agents-list");
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

    // What the queue and the list are: their rows' own heights, whatever room they have now. A small button's tap area
    // reaches past its row, and does not count.
    const rows = queue ? [...queue.querySelectorAll(":scope > .queued")] : [];
    const queueAll =
        rows.length === 0
            ? 0
            : rows.at(-1).getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top;
    const row = rows.length === 0 ? 0 : height(rows[0]);
    const gap = queue ? parseFloat(getComputedStyle(queue).rowGap) || 0 : 0;
    const queueMargin = queue ? parseFloat(getComputedStyle(queue).marginBottom) || 0 : 0;
    const countHeight = count ? 1.5 * rem : 0;
    const listAll = list?.scrollHeight ?? 0;
    // One whole row, and the line above the rows.
    const listLeast = list
        ? Math.min(listAll, height(list.querySelector(".agent-row, .team-finished")) + 1)
        : 0;
    const least = list
        ? listLeast + (queue ? countHeight : 0)
        : queue
          ? row + queueMargin + (queueAll > row + 1 ? countHeight : 0)
          : 0;

    // Everything that does not give up room: the bars, the typing line, and the subagents bar's own line.
    const fixedNow = () => {
        let sum = 0;

        for (const child of dock.children) {
            if (child !== queue && child !== count) {
                sum += outer(child) - (child === bar && list ? height(list) : 0);
            }
        }

        return sum;
    };

    // Measured with the bars at their whole height and the dock at its own, so the choices hold once they are made. A
    // dock that scrolls stops scrolling while it is measured: where the reader had it is put back after.
    const scrolled = dock.scrollTop;

    delete dock.dataset.compact;
    delete dock.dataset.capped;
    delete dock.dataset.bars;
    dock.style.maxHeight = "";
    let fixed = fixedNow();
    const pane = dock.closest(".pane");
    const pending = pane?.querySelector(":scope > .scroller[data-approval]");
    const answer = pending ? parseFloat(getComputedStyle(pending).minHeight) : 0;
    const minimumRoom = (answer || 6 * rem) + Math.min(least, 4 * rem);
    const together = shared(dock, minimumRoom + fixed);

    if (together - fixed - least < together * LEAST_CONVERSATION) {
        dock.dataset.compact = "on";
        fixed = fixedNow();
    }

    // Still too little: the plan, goal, and watch bars fold into their one-line summary, unless the person opened them.
    // Folded, a few lines of the conversation are enough: the window keeps its top bar instead of scrolling.
    let leastRoom = minimumRoom;

    if (together < minimumRoom + fixed && dock.querySelector(":scope > .bars-summary") !== null) {
        const open = dock.classList.contains("bars-open");

        dock.dataset.bars = open ? "open" : "folded";
        fixed = fixedNow();
        leastRoom = open || answer ? minimumRoom : 3 * rem + Math.min(least, 4 * rem);
    }

    // Keep a few lines of the conversation and at least one control of a scrolling list. If even that
    // cannot fit with the fixed bars, let the window scroll instead of cutting the controls off.
    const short = together < leastRoom + fixed;

    pane?.toggleAttribute("data-short-dock", short);

    const room = together * SHARE - fixed;
    let queueHeight = Math.min(queueAll, row);
    let folded = false;

    if (list) {
        const listMost = Math.min(listAll, innerHeight * 0.4, 22 * rem);
        // The room the queue takes at `size`, with its count when it does not show them all.
        const taken = (size) =>
            queue ? size + queueMargin + (size < queueAll - 1 ? countHeight : 0) : 0;
        let listHeight = Math.min(listMost, room);

        if (queue) {
            const queueMost = Math.min(queueAll, innerHeight * 0.14, 6 * rem);

            queueHeight = clamp(
                room - listMost - queueMargin,
                Math.min(queueAll, 2 * row + gap),
                queueMost,
            );
            listHeight = Math.min(listMost, room - taken(queueHeight));

            if (listHeight < listLeast) {
                queueHeight = Math.min(queueAll, row);
                listHeight = Math.min(listMost, room - taken(queueHeight));
            }

            if (listHeight < listLeast) {
                folded = true;
                listHeight = Math.min(listMost, room - countHeight);
            }
        }

        const minimum = short ? Math.min(listLeast, 4 * rem) : listLeast;
        // On a short screen (a phone on its side) a call that waits for an answer shows whole, Deny and Allow too: the
        // window scrolls from the message box (`data-short-dock`), so the conversation gives way while it waits, up to
        // what the window shows above the message box.
        const acts = short ? list.querySelector(".team-row.waiting .team-acts") : null;
        const wrap = dock.closest(".composer-wrap");
        const answering =
            acts && pane && wrap
                ? Math.min(
                      outer(acts) -
                          height(acts) +
                          acts.getBoundingClientRect().bottom -
                          list.getBoundingClientRect().top +
                          list.scrollTop +
                          1,
                      pane.clientHeight - (outer(wrap) - height(dock)) - fixed + rem / 2,
                  )
                : 0;

        list.style.maxHeight = `${Math.max(minimum, listHeight, answering)}px`;
    } else if (queue) {
        // The queue takes what the bars leave: one row at least, a few rows' height at most. A short conversation leaves
        // it more: the room the conversation does not use, so no row is cut under empty space.
        const spare = Math.max(0, together - fixed - conversationHeight(pane, rem) - queueMargin);
        const most = Math.max(
            Math.min(queueAll, innerHeight * 0.28, 12 * rem),
            Math.min(queueAll, spare),
        );

        queueHeight = clamp(Math.max(room, spare) - queueMargin, row, most);

        if (queueHeight < queueAll - 1) {
            queueHeight = clamp(Math.max(room, spare) - queueMargin - countHeight, row, most);
        }

        // A row tapped open shows whole, with its buttons, as far as the room goes.
        const opened = rows.find((each) => each.querySelector(":scope > .queued-text.open"));

        if (opened) {
            const reach =
                opened.getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top;
            const limit = together - fixed - queueMargin - countHeight - 3 * rem;

            queueHeight = Math.max(queueHeight, Math.min(reach, queueAll, limit));
        }
    }

    // Folded, the queue keeps its rows laid out, out of sight: they are measured again next time. One that shows them
    // all is no scroller: the tap areas that reach past its rows stay whole, and make nothing scroll.
    if (queue) {
        const all = !folded && queueHeight >= queueAll - 1;

        queue.style.maxHeight = all ? "none" : `${folded ? 0 : Math.ceil(queueHeight)}px`;
        queue.style.overflowY = all ? "visible" : "auto";

        // The row tapped open in sight in the queue, as much of it as fits, its start first.
        const opened = rows.find((each) => each.querySelector(":scope > .queued-text.open"));

        if (opened && !all && !folded) {
            const box = queue.getBoundingClientRect();
            const it = opened.getBoundingClientRect();

            if (it.bottom > box.bottom) {
                queue.scrollTop += Math.min(it.bottom - box.bottom, it.top - box.top);
            } else if (it.top < box.top) {
                queue.scrollTop -= box.top - it.top;
            }
        }
    }

    if (folded) {
        dock.dataset.queue = "folded";
    } else {
        delete dock.dataset.queue;
    }

    if (folded || (queue && queueHeight < queueAll - 1)) {
        dock.dataset.count = "on";
    } else {
        delete dock.dataset.count;
    }

    const floor = answer || Math.min(together * FLOOR, 5 * rem);

    // Where the reader had the dock when the list unfolded: it goes back there when the list folds.
    if (list && dock.dataset.listShown !== "on") {
        dock.dataset.scrolledFrom = String(scrolled);
    }

    if (!short && together - height(dock) < floor) {
        dock.dataset.capped = "on";
        dock.style.maxHeight = `${Math.max(0, together - floor)}px`;
        dock.scrollTop = scrolled;

        // A list just unfolded in a dock that scrolls: bring it into sight, once; then the scrolling is the reader's.
        const below = list
            ? list.getBoundingClientRect().bottom - dock.getBoundingClientRect().bottom
            : 0;

        if (list && dock.dataset.listShown !== "on" && below > 0) {
            dock.scrollTop = scrolled + below;
        }
    }

    if (list) {
        dock.dataset.listShown = "on";
    } else {
        // Folded again: back to where the reader had it, even as the list's going lets the dock fit for a moment.
        if (dock.dataset.scrolledFrom !== undefined) {
            dock.scrollTop = Number(dock.dataset.scrolledFrom);
        }

        delete dock.dataset.listShown;
        delete dock.dataset.scrolledFrom;
    }
}

/**
 * What can change the room the dock's parts take: what comes and goes in it (a bar, the queue's rows, the list's), what
 * opens there, and words that change and may wrap anew. Not `style` or `data-` attributes, which `fitDock` writes.
 */
const CONTENT = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "open", "aria-expanded", "hidden"],
};

/** Fit `dock` now, and again as its content or the conversation's height changes. Returns what stops it. */
function watch(dock) {
    // Before the change shows: mutations are told at the end of the task that drew them.
    const content = new MutationObserver(() => fitDock(dock));
    const wrap = dock.closest(".composer-wrap");
    const pane = wrap?.parentElement;
    const scroller = pane?.querySelector(":scope > .scroller");
    let frame = 0;
    // A frame later: fitting changes the very heights this watches.
    const room = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => fitDock(dock));
    });

    // The box can take focus with only its first line in view after a scroll back to the bars.
    const reveal = (event) => {
        if (pane?.hasAttribute("data-short-dock") && event.target.matches(".composer textarea")) {
            pane.scrollTop = 0;
        }
    };

    content.observe(dock, CONTENT);

    if (pane && scroller) {
        // At its minimum height the transcript alone cannot tell us when room returns.
        content.observe(pane, { childList: true });
        content.observe(scroller, { attributes: true, attributeFilter: ["data-approval"] });
        wrap.addEventListener("focusin", reveal);
        room.observe(pane);
        room.observe(wrap);
        room.observe(scroller);
    }

    fitDock(dock);

    return () => {
        cancelAnimationFrame(frame);
        content.disconnect();
        room.disconnect();
        wrap?.removeEventListener("focusin", reveal);
        pane?.removeAttribute("data-short-dock");
    };
}

/** Keep the dock in `ref` fitted: as it mounts, as its content changes, and when the conversation's height changes. */
export function useDock(ref) {
    const watched = useRef(null);

    // Only a new dock element is watched anew (the message box and View only draw their own): nothing is measured here.
    useLayoutEffect(() => {
        const dock = ref.current ?? null;

        if (dock === (watched.current?.dock ?? null)) {
            return;
        }

        watched.current?.stop();
        watched.current = dock === null ? null : { dock, stop: watch(dock) };
    });
    useLayoutEffect(
        () => () => {
            watched.current?.stop();
            watched.current = null;
        },
        [],
    );
}
