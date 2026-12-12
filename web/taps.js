// Whether a person just tapped the page or pressed a key. A script cannot make such an event (`isTrusted`), so an action
// that must come from a person can ask for one. This is the rule that the frame of an artifact keeps for its follow-ups
// (`ARTIFACT_BRIDGE` in `src/server/http/artifacts.ts`): a tap serves for 5 seconds, and for one action.

const TAP_MS = 5000;
let tapped = -Infinity;

const tap = (event) => {
    if (event.isTrusted) {
        tapped = performance.now();
    }
};

// One event for each tap: a mouse's press, a finger's or pen's lift, a key's press but not its repeats.
addEventListener("keydown", (event) => event.key !== "Escape" && !event.repeat && tap(event), true);
addEventListener(
    "pointerdown",
    (event) => {
        if (event.pointerType === "mouse") {
            tap(event);
        } else if (event.pointerType === "touch" && event.isPrimary) {
            showPress(event);
        }
    },
    { capture: true, passive: true },
);
addEventListener("pointerup", (event) => event.pointerType !== "mouse" && tap(event), true);

/** True when a person tapped or pressed a key in the last 5 seconds, and not for an action already; uses that tap. */
export function spendTap() {
    const fresh = performance.now() - tapped <= TAP_MS;

    tapped = -Infinity;

    return fresh;
}

// A touchscreen laptop still matches (hover: hover) after a tap. Ignore the browser's
// synthetic hover until a mouse or pen moves over this control again.
function resumeHover({ pointerType, currentTarget }) {
    if (pointerType !== "touch") {
        currentTarget.removeAttribute("data-touch-hover");
        currentTarget.removeEventListener("pointermove", resumeHover);
    }
}

// Keep gesture owners (session rows, hold-to-talk) out of the shared press treatment.
const PRESS_TARGETS = [
    ".button, .icon-button, .list-item, .segmented button, .switch, .notice",
    ".send-button, .stop-button, .model-chip, .mode-pick-button, .mode-switch button, .plan-chip",
    ".status-line .context, .status-line .usage-now, .pop-menu-row",
    ".answer-actions .answer-tool, .answer-actions .reaction, .activity-head, .step-head",
    ".new-button, .search-launcher, .title-open, .title-branch, .rail-place:not(.rail-assistant)",
].join(", ");

// Touch browsers can wait until the lift to set :active. Light only the control under the finger,
// without taking the pointer, moving focus, or deciding whether the press becomes a click.
function showPress({ target, pointerId, clientX, clientY }) {
    const control = target.closest?.("button, a[href]");

    if (!control?.matches(PRESS_TARGETS) || control.matches(":disabled, [aria-disabled=true]")) {
        return;
    }

    if (matchMedia("(hover: hover)").matches) {
        control.setAttribute("data-touch-hover", "");
        control.addEventListener("pointermove", resumeHover, { passive: true });
    }

    const press = new AbortController();
    const options = { capture: true, passive: true, signal: press.signal };

    const release = () => {
        press.abort();
        control.removeAttribute("data-touch-press");
    };

    control.setAttribute("data-touch-press", "");
    // A sheet drag can take over before the browser cancels the pointer. Use the same 8px as gestures.js.
    addEventListener(
        "pointermove",
        (event) => {
            if (
                event.pointerId === pointerId &&
                Math.max(Math.abs(event.clientX - clientX), Math.abs(event.clientY - clientY)) >= 8
            ) {
                release();
            }
        },
        options,
    );

    for (const type of [
        "pointerup",
        "pointercancel",
        "lostpointercapture",
        "pointerdown",
        "scroll",
        "contextmenu",
        "pagehide",
    ]) {
        addEventListener(type, release, options);
    }

    addEventListener("blur", release, { signal: press.signal });
    document.addEventListener("visibilitychange", release, options);
}
