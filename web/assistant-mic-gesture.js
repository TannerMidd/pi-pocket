// Gesture state machine for Assistant mode's big mic button: quick tap (< 250 ms) starts listening and stays
// listening until a second tap sends; a longer press (>= 250 ms) holds to talk and sends on release, with drag-away
// cancel. Keyboard Space/Enter on the focused mic follows the same tap-vs-hold rule. No imports, so Node tests it.

/** Press duration (ms) separating a quick tap from a hold, shared with `assistant-hold.js`. */
export const TOUCH_HOLD_MS = 250;

/** Movement (px) away from the press start point while holding that cancels without sending. */
export const CANCEL_DRAG_PX = 72;

/**
 * Track pointer and keyboard presses on Assistant mode's mic button.
 *
 * - Not listening: down starts listening immediately (`start()`). Lifting before `holdMs` latches (`latch()`) so
 *   listening continues hands-free; lifting at or after `holdMs` sends (`stopAndSend("pointer")`). Dragging past
 *   `cancelDragPx` or pointercancel aborts without sending (`cancel()`).
 * - Already listening (by tap, hold, shortcut, or bottom-bar entry): down arms a stop press; lifting stops and sends
 *   once (`stopAndSend()`), whether short or long. Dragging past `cancelDragPx` or pointercancel abandons the stop
 *   press and leaves listening running.
 */
export function createMicGesture({
    isListening,
    isDisabled,
    start,
    latch,
    stopAndSend,
    cancel,
    now = () => performance.now(),
    holdMs = TOUCH_HOLD_MS,
    cancelDragPx = CANCEL_DRAG_PX,
}) {
    /** @type {null | { kind: "pointer", mode: "start" | "stop", pointerId: number, startX: number, startY: number, downAt: number } | { kind: "key", mode: "start" | "stop", key: string, downAt: number }} */
    let active = null;

    return {
        pointerDown({ pointerId, x, y, button = 0 }) {
            if (button !== 0 || isDisabled() || active !== null) {
                return { captured: false };
            }

            if (isListening()) {
                active = {
                    kind: "pointer",
                    mode: "stop",
                    pointerId,
                    startX: x,
                    startY: y,
                    downAt: now(),
                };

                return { captured: true };
            }

            if (start() === false) {
                return { captured: false };
            }

            active = {
                kind: "pointer",
                mode: "start",
                pointerId,
                startX: x,
                startY: y,
                downAt: now(),
            };

            return { captured: true };
        },

        pointerMove({ pointerId, x, y }) {
            if (active === null || active.kind !== "pointer" || active.pointerId !== pointerId) {
                return { cancelled: false };
            }

            const distance = Math.hypot(x - active.startX, y - active.startY);

            if (distance <= cancelDragPx) {
                return { cancelled: false };
            }

            const mode = active.mode;

            active = null;

            if (mode === "start") {
                cancel();
            }

            return { cancelled: true };
        },

        pointerUp({ pointerId }) {
            if (active === null || active.kind !== "pointer" || active.pointerId !== pointerId) {
                return;
            }

            const gesture = active;

            active = null;

            if (gesture.mode === "stop") {
                stopAndSend();

                return;
            }

            if (now() - gesture.downAt < holdMs) {
                latch();
            } else {
                stopAndSend("pointer");
            }
        },

        pointerCancel({ pointerId }) {
            if (active === null || active.kind !== "pointer" || active.pointerId !== pointerId) {
                return;
            }

            const mode = active.mode;

            active = null;

            if (mode === "start") {
                cancel();
            }
        },

        lostPointerCapture() {
            if (active === null || active.kind !== "pointer") {
                return;
            }

            const gesture = active;

            active = null;

            if (gesture.mode === "start") {
                stopAndSend("pointer");
            }
        },

        keyDown({ key, repeat = false }) {
            if (repeat || isDisabled() || active !== null) {
                return;
            }

            if (isListening()) {
                active = {
                    kind: "key",
                    mode: "stop",
                    key,
                    downAt: now(),
                };

                return;
            }

            if (start() === false) {
                return;
            }

            active = {
                kind: "key",
                mode: "start",
                key,
                downAt: now(),
            };
        },

        keyUp({ key }) {
            if (active === null || active.kind !== "key" || active.key !== key) {
                return;
            }

            const gesture = active;

            active = null;

            if (gesture.mode === "stop") {
                stopAndSend();

                return;
            }

            if (now() - gesture.downAt < holdMs) {
                latch();
            } else {
                stopAndSend("pointer");
            }
        },

        keyBlur() {
            if (active === null || active.kind !== "key") {
                return;
            }

            const gesture = active;

            active = null;

            if (gesture.mode === "start") {
                stopAndSend("pointer");
            }
        },

        reset() {
            active = null;
        },
    };
}
