// Opening a session's linked ones in the list, and folding them: the button stays where it was, and its neighbors slide.
import { isStill } from "./kit.js";

/**
 * Where the rows and groups around a fold stand. A linked shortcut can go above the parent as its children come below:
 * walk out from the button to the visible edges only; neighboring groups move as a unit.
 */
export function foldPositions(button, box) {
    const positions = new Map();
    const bounds = box.getBoundingClientRect();
    const row = button.closest(".session-row");
    const group = row.closest(".session-group");

    for (const node of [row, group]) {
        for (const direction of ["previousElementSibling", "nextElementSibling"]) {
            for (let each = node[direction]; each; each = each[direction]) {
                const { top, bottom } = each.getBoundingClientRect();

                if (top >= bounds.bottom || bottom <= bounds.top) {
                    break;
                }

                positions.set(each, top);
            }
        }
    }

    for (const each of [row, group.firstElementChild]) {
        positions.set(each, each.getBoundingClientRect().top);
    }

    return positions;
}

/** Slide what moved since `before` to where it stands, and fade in what is new. Returns how to stop, if any moves. */
export function slideFold(button, box, before) {
    const easing = getComputedStyle(box).getPropertyValue("--ease-out");
    const animations = new Set();
    // `data-motion` includes the system's changes under Auto. Watch only while rows move.
    const motion = new MutationObserver(() => isStill() && stop());

    function stop() {
        motion.disconnect();

        for (const animation of animations) {
            animation.cancel();
        }

        animations.clear();
    }

    for (const [row, top] of foldPositions(button, box)) {
        const from = before.get(row);
        const distance = (from ?? top) - top;

        if (from !== undefined && (Math.abs(distance) < 1 || Math.abs(distance) > 220)) {
            continue;
        }

        // Leave room for the neighboring text to clear first.
        const animation =
            from === undefined
                ? row.animate({ opacity: [0, 1] }, { duration: 190, easing: "ease-in-out" })
                : row.animate({ translate: [`0 ${distance}px`, "0 0"] }, { duration: 240, easing });

        animations.add(animation);

        animation.onfinish = animation.oncancel = () => {
            if (animations.delete(animation) && animations.size === 0) {
                stop();
            }
        };
    }

    if (animations.size === 0) {
        return null;
    }

    motion.observe(document.documentElement, { attributeFilter: ["data-motion"] });

    return stop;
}
