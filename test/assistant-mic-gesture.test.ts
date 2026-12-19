// Unit tests for Assistant mode's big mic gesture state machine (`web/assistant-mic-gesture.js`):
// quick tap (< 250 ms) latches listening, second tap stops and sends, long press (>= 250 ms) holds and sends on
// release, drag-away cancels start without sending, and Space/Enter follows the same tap-vs-hold rule.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CANCEL_DRAG_PX, createMicGesture, TOUCH_HOLD_MS } from "../web/assistant-mic-gesture.js";

function harness({ disabled = false, startSucceeds = true, initialListening = false } = {}) {
    let time = 1_000;
    let listening = initialListening;
    let isDisabled = disabled;
    const events: string[] = [];

    const gesture = createMicGesture({
        isListening: () => listening,
        isDisabled: () => isDisabled,
        start: () => {
            events.push("start");

            if (!startSucceeds) {
                return false;
            }

            listening = true;

            return true;
        },
        latch: () => {
            events.push("latch");
        },
        stopAndSend: (source) => {
            events.push(source ? `send:${source}` : "send");
            listening = false;
        },
        cancel: () => {
            events.push("cancel");
            listening = false;
        },
        now: () => time,
    });

    return {
        gesture,
        events,
        advance(ms: number) {
            time += ms;
        },
        setListening(next: boolean) {
            listening = next;
        },
        setDisabled(next: boolean) {
            isDisabled = next;
        },
        isListening: () => listening,
    };
}

describe("assistant mic gesture", () => {
    test("quick pointer tap starts and latches; second quick tap stops and sends once", () => {
        const h = harness();

        assert.deepEqual(h.gesture.pointerDown({ pointerId: 1, x: 100, y: 100 }), {
            captured: true,
        });
        assert.equal(h.isListening(), true);
        h.advance(TOUCH_HOLD_MS - 1);
        h.gesture.pointerUp({ pointerId: 1 });
        assert.deepEqual(h.events, ["start", "latch"]);
        assert.equal(h.isListening(), true);

        // Second quick tap stops listening and sends once.
        assert.deepEqual(h.gesture.pointerDown({ pointerId: 2, x: 100, y: 100 }), {
            captured: true,
        });
        h.advance(60);
        h.gesture.pointerUp({ pointerId: 2 });
        assert.deepEqual(h.events, ["start", "latch", "send"]);
        assert.equal(h.isListening(), false);
    });

    test("long pointer press at or past the threshold holds to talk and sends on release", () => {
        const h = harness();

        h.gesture.pointerDown({ pointerId: 1, x: 50, y: 50 });
        h.advance(TOUCH_HOLD_MS);
        h.gesture.pointerUp({ pointerId: 1 });
        assert.deepEqual(h.events, ["start", "send:pointer"]);
        assert.equal(h.isListening(), false);
    });

    test("long pointer press while already tap-listening stops and sends once", () => {
        const h = harness();

        h.gesture.pointerDown({ pointerId: 1, x: 50, y: 50 });
        h.advance(50);
        h.gesture.pointerUp({ pointerId: 1 });

        h.gesture.pointerDown({ pointerId: 2, x: 50, y: 50 });
        h.advance(TOUCH_HOLD_MS + 300);
        h.gesture.pointerUp({ pointerId: 2 });

        assert.deepEqual(h.events, ["start", "latch", "send"]);
        assert.equal(h.isListening(), false);
    });

    test("tap while already listening from an external hold stops and sends once", () => {
        const h = harness({ initialListening: true });

        assert.deepEqual(h.gesture.pointerDown({ pointerId: 1, x: 20, y: 20 }), {
            captured: true,
        });
        h.advance(40);
        h.gesture.pointerUp({ pointerId: 1 });

        assert.deepEqual(h.events, ["send"]);
        assert.equal(h.isListening(), false);
    });

    test("dragging past CANCEL_DRAG_PX cancels a start press without sending; small jitter does not", () => {
        const h = harness();

        h.gesture.pointerDown({ pointerId: 1, x: 100, y: 100 });
        assert.deepEqual(h.gesture.pointerMove({ pointerId: 1, x: 100 + CANCEL_DRAG_PX, y: 100 }), {
            cancelled: false,
        });
        assert.equal(h.isListening(), true);

        assert.deepEqual(
            h.gesture.pointerMove({ pointerId: 1, x: 100 + CANCEL_DRAG_PX + 1, y: 100 }),
            { cancelled: true },
        );
        h.gesture.pointerUp({ pointerId: 1 });

        assert.deepEqual(h.events, ["start", "cancel"]);
        assert.equal(h.isListening(), false);
    });

    test("dragging past CANCEL_DRAG_PX or pointercancel during a stop press keeps listening", () => {
        const h = harness({ initialListening: true });

        h.gesture.pointerDown({ pointerId: 1, x: 100, y: 100 });
        assert.deepEqual(
            h.gesture.pointerMove({ pointerId: 1, x: 100, y: 100 + CANCEL_DRAG_PX + 10 }),
            { cancelled: true },
        );
        h.gesture.pointerUp({ pointerId: 1 });
        assert.deepEqual(h.events, []);
        assert.equal(h.isListening(), true);

        h.gesture.pointerDown({ pointerId: 2, x: 100, y: 100 });
        h.gesture.pointerCancel({ pointerId: 2 });
        h.gesture.pointerUp({ pointerId: 2 });
        assert.deepEqual(h.events, []);
        assert.equal(h.isListening(), true);
    });

    test("pointercancel during start cancels; lostPointerCapture releases only if still active", () => {
        const h = harness();

        h.gesture.pointerDown({ pointerId: 1, x: 0, y: 0 });
        h.gesture.pointerCancel({ pointerId: 1 });
        assert.deepEqual(h.events, ["start", "cancel"]);

        // Normal pointerUp clears active before lostPointerCapture fires.
        h.gesture.pointerDown({ pointerId: 2, x: 0, y: 0 });
        h.advance(50);
        h.gesture.pointerUp({ pointerId: 2 });
        h.gesture.lostPointerCapture();
        assert.deepEqual(h.events, ["start", "cancel", "start", "latch"]);

        // Unexpected lostPointerCapture while starting releases the hold.
        h.setListening(false);
        h.gesture.pointerDown({ pointerId: 3, x: 0, y: 0 });
        h.gesture.lostPointerCapture();
        assert.deepEqual(h.events, ["start", "cancel", "start", "latch", "start", "send:pointer"]);
    });

    test("ignores non-primary button, disabled state, failed start, and secondary pointers", () => {
        const h = harness();

        assert.deepEqual(h.gesture.pointerDown({ pointerId: 1, x: 0, y: 0, button: 2 }), {
            captured: false,
        });
        h.setDisabled(true);
        assert.deepEqual(h.gesture.pointerDown({ pointerId: 1, x: 0, y: 0 }), {
            captured: false,
        });
        h.setDisabled(false);

        // Secondary pointer while first pointer is down is ignored.
        assert.deepEqual(h.gesture.pointerDown({ pointerId: 1, x: 0, y: 0 }), { captured: true });
        assert.deepEqual(h.gesture.pointerDown({ pointerId: 2, x: 0, y: 0 }), { captured: false });
        h.gesture.pointerUp({ pointerId: 2 });
        assert.deepEqual(h.events, ["start"]);
        h.advance(50);
        h.gesture.pointerUp({ pointerId: 1 });
        assert.deepEqual(h.events, ["start", "latch"]);

        const failed = harness({ startSucceeds: false });

        assert.deepEqual(failed.gesture.pointerDown({ pointerId: 1, x: 0, y: 0 }), {
            captured: false,
        });
        failed.gesture.pointerUp({ pointerId: 1 });
        assert.deepEqual(failed.events, ["start"]);
    });

    test("keyboard Space and Enter follow the same quick-tap toggle and long-press hold rules", () => {
        const h = harness();

        // Quick Space press starts and latches; key repeats are ignored.
        h.gesture.keyDown({ key: " " });
        h.gesture.keyDown({ key: " ", repeat: true });
        h.advance(80);
        h.gesture.keyUp({ key: " " });
        assert.deepEqual(h.events, ["start", "latch"]);
        assert.equal(h.isListening(), true);

        // Second quick Enter press stops and sends.
        h.gesture.keyDown({ key: "Enter" });
        h.advance(60);
        h.gesture.keyUp({ key: "Enter" });
        assert.deepEqual(h.events, ["start", "latch", "send"]);
        assert.equal(h.isListening(), false);

        // Long Space press holds and sends on keyup.
        h.gesture.keyDown({ key: " " });
        h.advance(TOUCH_HOLD_MS + 50);
        h.gesture.keyUp({ key: " " });
        assert.deepEqual(h.events, ["start", "latch", "send", "start", "send:pointer"]);
        assert.equal(h.isListening(), false);
    });

    test("keyBlur releases an active keyboard start press, and reset clears pending state", () => {
        const h = harness();

        h.gesture.keyDown({ key: " " });
        h.gesture.keyBlur();
        h.gesture.keyUp({ key: " " });
        assert.deepEqual(h.events, ["start", "send:pointer"]);

        h.gesture.pointerDown({ pointerId: 1, x: 0, y: 0 });
        h.gesture.reset();
        h.gesture.pointerUp({ pointerId: 1 });
        assert.deepEqual(h.events, ["start", "send:pointer", "start"]);
    });
});
