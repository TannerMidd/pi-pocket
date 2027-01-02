// Which rows are selected: with Ctrl/⌘ or Shift and a mouse, or with Select in a held row's sheet, and then with taps.
import { dragRows, holdRow } from "./press.js";

/**
 * `box`: a ref of the list. `visible`: one of the ids of the rows in view, in order. `rows()`: the ids that have a row,
 * also in a folded group. `openId`: the open session. `hasMenu(id)`: this person can do something with it. `open(id)`:
 * a plain click. `chosen` in what comes back: the selected ones that have a row, so that an action runs only on rows
 * that the person can see were picked.
 */
export function useSelection(pocket, { app, box, visible, rows, openId, hasMenu, open }) {
    const { useBack, useEffect, useRef, useState } = pocket;
    const [selected, setSelected] = useState(() => new Set());
    // Taps select rows instead of opening them: a selection started from a long press's sheet, on a touch screen.
    const [taps, setTaps] = useState(false);
    // The selection as drags and clicks see it between draws; the row a Shift+click extends from; the row a Ctrl/⌘
    // press already selected, whose click then does nothing; and how to let go of a press under way.
    const picked = useRef(selected);
    const anchor = useRef(null);
    const held = useRef(null);
    const unpress = useRef(null);
    const here = useRef(true);

    const set = (next) => {
        picked.current = next;
        setSelected(next);

        if (next.size === 0) {
            setTaps(false);
        }
    };

    const clear = () => {
        anchor.current = null;

        if (picked.current.size > 0) {
            set(new Set());
        }
    };

    // What Select in a held row's sheet does here. The sheet can outlive the list.
    const selection = useRef(null);

    selection.current ??= Object.freeze({
        select(id) {
            if (here.current) {
                anchor.current = id;
                set(new Set([...picked.current, id]));
                setTaps(true);
            }
        },
        clear: () => here.current && clear(),
        count: () => (here.current ? picked.current.size : 0),
    });

    useEffect(
        () => () => {
            here.current = false;
            unpress.current?.();
        },
        [],
    );

    /** The rows from `from` to `to` as they show, or just `to` when either is out of view. */
    const span = (from, to) => {
        const ids = visible.current;
        const a = ids.indexOf(from);
        const b = ids.indexOf(to);

        return a === -1 || b === -1 ? [to] : ids.slice(Math.min(a, b), Math.max(a, b) + 1);
    };

    const chosen = selected.size === 0 ? [] : rows().filter((id) => selected.has(id));
    // Taps select while the bar shows: not for rows selected and then hidden (archived, searched away, or folded).
    const tapping = taps && chosen.length > 0;

    /**
     * A plain click opens the session. Shift+click selects from the last row picked (or the open one) to this row;
     * Ctrl/⌘+Enter on a focused row selects it or lets it go.
     */
    const pick = (event, id) => {
        // A Ctrl/⌘ press already selected, or a touch moved too far to count as a tap.
        if (held.current === id && event.detail > 0) {
            held.current = null;

            return;
        }

        if (event.shiftKey) {
            // From the last row picked, or else the open session, if it shows; or else from this row on.
            if (!visible.current.includes(anchor.current)) {
                anchor.current = visible.current.includes(openId) ? openId : id;
            }

            set(new Set([...picked.current, ...span(anchor.current, id)]));

            return;
        }

        if (event.ctrlKey || event.metaKey || tapping) {
            const next = new Set(picked.current);

            if (!next.delete(id)) {
                next.add(id);
            }

            anchor.current = id;
            set(next);

            return;
        }

        clear();
        open(id);
    };

    /** A Ctrl/⌘ press selects a row, or lets it go; dragged on, it does the same to every row up to the pointer. */
    const drag = (event, id) => {
        const before = picked.current;
        const adding = !before.has(id);
        let reached = null;

        const reach = (to) => {
            if (to === reached || !visible.current.includes(to)) {
                return;
            }

            reached = to;
            const next = new Set(before);

            for (const each of span(id, to)) {
                if (adding) {
                    next.add(each);
                } else {
                    next.delete(each);
                }
            }

            set(next);
        };

        held.current = id;
        anchor.current = id;
        reach(id);
        dragRows(event, box.current, reach);
    };

    const select = (event, id, shows) => {
        if (event.button !== 0 || !event.isPrimary) {
            return;
        }

        held.current = null;

        if (event.pointerType !== "mouse") {
            if (!hasMenu(id)) {
                return;
            }

            unpress.current?.();
            unpress.current = holdRow(event, {
                shows,
                open: () => app().menu(id, { selection: selection.current }),
                strayed: () => (held.current = id),
                ended: () => (unpress.current = null),
            });

            return;
        }

        // No text selection: a click with Shift extends the selection, and a press with Ctrl/⌘ starts one.
        if (event.shiftKey) {
            event.preventDefault();
        } else if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            drag(event, id);
        }
    };

    // Ctrl+click (a Mac's right-click) still selects; Shift+right-click keeps the browser's own menu, though Shift+F10
    // (the Menu key, with no button down) opens ours, under the row. A long press already did its own.
    const menu = (event, id) => {
        // No button down (Chromium says -1), or Shift+F10 where a browser says 0: a key, not a pointer.
        const keyboard = event.button === -1 || (event.button === 0 && event.shiftKey);

        if ((event.shiftKey && !keyboard) || event.defaultPrevented) {
            return;
        }

        event.preventDefault();

        if (event.ctrlKey) {
            return;
        }

        const { left, bottom } = event.currentTarget.getBoundingClientRect();

        app().menu(id, {
            selection: selection.current,
            at: keyboard
                ? { x: Math.round(left + 24), y: Math.round(bottom) }
                : { x: event.clientX, y: event.clientY },
        });
    };

    const selecting = selected.size > 0;

    // On a touch screen, back lets go of the selection.
    useBack(tapping, clear);

    // So does Esc, unless something else takes it: a sheet, the launcher, a text field, or a menu.
    useEffect(() => {
        if (!selecting) {
            return undefined;
        }

        const onKey = (event) => {
            if (event.key === "Escape" && !event.defaultPrevented && app().keysFree()) {
                // Taken: this Esc lets go of the selection, and closes nothing else.
                event.preventDefault();
                clear();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [selecting]);

    return { selected, chosen, tapping, clear, pick, select, menu };
}
