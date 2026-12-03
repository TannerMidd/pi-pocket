// Touch press-and-hold gesture to start Assistant mode listening from PiP entry points or the mobile rail.
// Pure leaf module (no app-state imports) so `pip.js`, `sessions.js`, and `rail-pins.js` can share it without cycles.
import { useEffect, useRef } from "preact/hooks";

/** Hold duration (ms) before a touch press enters Assistant mode listening. */
export const TOUCH_HOLD_MS = 250;
/** Movement (px) before the hold threshold that cancels the pending hold (e.g. scrolling a sheet). */
export const PRE_HOLD_SLOP_PX = 14;
/** Movement (px) away from the touch start point while listening that cancels without sending. */
export const CANCEL_DRAG_PX = 72;

let hooks = null;
let activeGesture = null;

/** Registered once by `assistant-state.js` so entry points stay cycle-free. */
export function registerAssistantHold(next) {
    hooks = next;
}

function hapticTick() {
    try {
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
            navigator.vibrate(10);
        }
    } catch {
        // Ignore environments that block vibration.
    }
}

/**
 * Suppress the single synthetic `click` that browsers synthesize after a touch pointerup when the press was
 * consumed by a hold gesture.
 */
function suppressNextClick() {
    let done = false;

    const finish = () => {
        if (done) {
            return;
        }

        done = true;
        clearTimeout(timer);
        window.removeEventListener("click", onClick, true);
    };

    const onClick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        finish();
    };

    const timer = setTimeout(finish, 450);

    window.addEventListener("click", onClick, true);
}

/**
 * Begin tracking a touch-only press-and-hold gesture from `event` (`pointerdown`). Mouse and pen pointers are
 * ignored completely so desktop behaviour stays unchanged. Returns a cleanup handle that cancels a pre-threshold
 * timer if the component unmounts before listening starts (an already-listening gesture stays tracked on `window`
 * until the finger lifts or drags away).
 */
export function startTouchHold(event, { onBeforeStart } = {}) {
    if (event.pointerType !== "touch" || event.isPrimary === false || !hooks?.enabled()) {
        return null;
    }

    if (activeGesture !== null) {
        activeGesture.abortPending();
    }

    // Sound must be unlocked inside the gesture itself: iOS keeps audio suspended when it starts after the hold timer.
    hooks.unlock?.();

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    let started = false;
    let finished = false;
    let timer = null;

    target?.classList.add("holding");

    const cleanup = () => {
        if (finished) {
            return;
        }

        finished = true;

        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }

        target?.classList.remove("holding");
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("contextmenu", onContextMenu, true);
        window.removeEventListener("blur", onBlur);

        if (activeGesture === handle) {
            activeGesture = null;
        }
    };

    const onMove = (moveEvent) => {
        if (moveEvent.pointerId !== pointerId || finished) {
            return;
        }

        const distance = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);

        if (!started) {
            if (distance > PRE_HOLD_SLOP_PX) {
                cleanup();
            }
        } else if (distance > CANCEL_DRAG_PX) {
            suppressNextClick();
            cleanup();
            hooks?.cancel("touch-entry");
        }
    };

    const onUp = (upEvent) => {
        if (upEvent.pointerId !== pointerId || finished) {
            return;
        }

        const wasStarted = started;

        cleanup();

        if (wasStarted) {
            suppressNextClick();
            hooks?.release("touch-entry");
        }
    };

    const onCancel = (cancelEvent) => {
        if (cancelEvent.pointerId !== pointerId || finished) {
            return;
        }

        const wasStarted = started;

        cleanup();

        if (wasStarted) {
            suppressNextClick();
            hooks?.cancel("touch-entry");
        }
    };

    const onContextMenu = (menuEvent) => {
        if (!finished) {
            menuEvent.preventDefault();
        }
    };

    const onBlur = () => {
        if (!started) {
            cleanup();
        }
    };

    const handle = {
        abortPending() {
            if (!started) {
                cleanup();
            }
        },
    };

    activeGesture = handle;
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("blur", onBlur);

    timer = setTimeout(() => {
        timer = null;

        if (finished) {
            return;
        }

        if (!hooks?.enabled()) {
            cleanup();

            return;
        }

        started = true;
        target?.classList.remove("holding");
        onBeforeStart?.();
        hooks.start("touch-entry");

        if (hooks.isListening()) {
            hapticTick();
        }
    }, TOUCH_HOLD_MS);

    return handle;
}

/**
 * Preact hook returning touch-hold props (`onPointerDown`) for a button that opens on tap and talks on touch hold.
 */
export function useTouchHoldToTalk({ onBeforeStart } = {}) {
    const beforeStartRef = useRef(onBeforeStart);
    const pendingRef = useRef(null);

    beforeStartRef.current = onBeforeStart;

    useEffect(
        () => () => {
            pendingRef.current?.abortPending();
            pendingRef.current = null;
        },
        [],
    );

    return {
        onPointerDown(event) {
            pendingRef.current = startTouchHold(event, {
                onBeforeStart: () => beforeStartRef.current?.(),
            });
        },
    };
}
