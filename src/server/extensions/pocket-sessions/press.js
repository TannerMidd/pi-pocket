// How a pointer picks rows: a finger held on one opens its actions, and Ctrl/⌘ with a mouse selects, a drag on too.

/**
 * How long a finger rests on a row before its actions open; how far it may stray meanwhile (as far as a scroll, or the
 * drawer's drag); and how long before the row shows the press, so a scroll's start does not light it.
 */
const PRESS_MS = 450;
const PRESS_SLOP = 8;
const PRESS_SHOWS_MS = 100;
/** How near the list's top or bottom a drag scrolls it. */
const EDGE = 36;

/** Listen on the page until the function that comes back is called. `listeners`: `[event, listener, capture]` each. */
function listenAll(listeners) {
    for (const [event, listener, capture = false] of listeners) {
        addEventListener(event, listener, capture);
    }

    return () => {
        for (const [event, listener, capture = false] of listeners) {
            removeEventListener(event, listener, capture);
        }
    };
}

/**
 * A finger (or a pen) held on a row opens its actions in a sheet, as a right-click does with a mouse. The row shows the
 * press while it is held (`shows`); moving (a scroll, a drag) lets it go (`strayed`). The click the lift may then make,
 * on the row or on the scrim that rose under it, does nothing. While the finger is held nothing on the page can be
 * selected: the sheet rises under the finger, and Android's own long press would otherwise select the word there and
 * raise its Copy bar over the sheet. Returns how to let go.
 */
export function holdRow(event, { shows, open, strayed, ended }) {
    const { pointerId, clientX: x, clientY: y, currentTarget } = event;
    const root = document.documentElement;
    const isOurs = (each) => each.pointerId === pointerId;
    let fired = false;
    let after = 0;

    const stop = () => {
        clearTimeout(showing);
        clearTimeout(opening);
        clearTimeout(after);
        shows(false);
        root.classList.remove("holding");
        silence();
        unlift();
        ended();
    };

    const cancel = () => {
        // Some pens and touchscreens still send a click after a short drag.
        strayed();
        stop();
    };

    const move = (each) => {
        if (
            isOurs(each) &&
            !fired &&
            Math.hypot(each.clientX - x, each.clientY - y) >= PRESS_SLOP
        ) {
            cancel();
        }
    };

    const lift = (each) => {
        if (!isOurs(each)) {
            return;
        }

        if (!fired) {
            stop();

            return;
        }

        // The lift's click comes at once, if at all; the next press is someone else's tap.
        unlift();
        after = setTimeout(stop, 400);
    };

    // A finger's mouse events only: its mousedown can close the scrim before the click, and Enter on a sheet's item is
    // a click too. Keep the guard through mousedown so the click cannot act on an item under the lift.
    const eat = (each) => {
        if (fired && each.detail > 0) {
            each.preventDefault();
            each.stopPropagation();

            if (each.type === "click") {
                stop();
            }
        }
    };

    const quiet = (each) => each.preventDefault();
    const showing = setTimeout(() => shows(true), PRESS_SHOWS_MS);
    const opening = setTimeout(() => {
        // A filter, a route change, or another person can remove the row under the finger.
        if (!currentTarget.isConnected) {
            stop();

            return;
        }

        fired = true;
        shows(false);
        open();
    }, PRESS_MS);

    root.classList.add("holding");

    const unlift = listenAll([
        ["pointerup", lift, true],
        ["pointercancel", lift, true],
    ]);
    const silence = listenAll([
        ["pointerdown", cancel, true],
        ["blur", cancel],
        ["pointermove", move, true],
        ["mousedown", eat, true],
        ["click", eat, true],
        ["contextmenu", quiet, true],
        ["selectstart", quiet, true],
    ]);

    return stop;
}

/** The session whose row is at this height of the list: held inside it, so a drag past its sides or ends counts. */
function rowAt(box, y) {
    const rect = box.getBoundingClientRect();
    const row = document
        .elementFromPoint(
            rect.left + box.clientWidth / 2,
            Math.min(rect.bottom - 2, Math.max(rect.top + 2, y)),
        )
        ?.closest?.(".session-row[data-id]");

    return row && box.contains(row) ? Number(row.dataset.id) : undefined;
}

/**
 * A Ctrl/⌘ press dragged on: `reach(id)` hears of each row that the pointer comes to. Once it moves, the list scrolls
 * along near its top or bottom edge.
 */
export function dragRows(event, box, reach) {
    const root = document.documentElement;
    const start = event.clientY;
    let y = start;
    // No frame until the pointer moves: a press near an edge is not a drag.
    let frame = 0;

    const under = () => {
        const id = rowAt(box, y);

        if (id !== undefined) {
            reach(id);
        }
    };

    const scroll = () => {
        const { top, bottom } = box.getBoundingClientRect();
        const past = y < top + EDGE ? y - top - EDGE : y > bottom - EDGE ? y - bottom + EDGE : 0;

        if (past !== 0) {
            box.scrollTop += Math.max(-24, Math.min(24, past / 2));
            under();
        }

        frame = requestAnimationFrame(scroll);
    };

    const stop = () => {
        cancelAnimationFrame(frame);
        root.classList.remove("selecting");
        silence();
    };

    const move = (each) => {
        // The button came up where this page did not hear it, say in another window.
        if ((each.buttons & 1) === 0) {
            stop();

            return;
        }

        y = each.clientY;

        if (frame === 0 && Math.abs(y - start) > 4) {
            frame = requestAnimationFrame(scroll);
        }

        under();
    };

    root.classList.add("selecting");
    getSelection()?.removeAllRanges();

    const silence = listenAll([
        ["pointermove", move],
        ["pointerup", stop],
        ["pointercancel", stop],
        ["blur", stop],
        // No text selection meanwhile, on the rows or past them.
        ["selectstart", (each) => each.preventDefault(), true],
    ]);
}
