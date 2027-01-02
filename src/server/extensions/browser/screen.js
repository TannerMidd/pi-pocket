// The shared page streams over the authorized session service. Input goes back in order.
import { screenPaste } from "./paste.js";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The page's newest frame, `{ src, width, height }` (CSS pixels), while `active`. Each answer asks for the next. */
export function useFrames(pocket, conversationId, active) {
    const { useState, useEffect } = pocket;
    const [frame, setFrame] = useState(null);

    useEffect(() => {
        if (!active) {
            return undefined;
        }

        let stopped = false;
        let request = null;
        let shown = null;
        let seq = 0;

        (async () => {
            let failures = 0;

            while (!stopped) {
                request = new AbortController();

                try {
                    const frame = await pocket
                        .use("core:browser")
                        .frame(conversationId, seq, request.signal);

                    if (stopped) {
                        return;
                    }

                    if (!frame.blob) {
                        // Closed pages have no frames: wait for one to open.
                        if (frame.closed) {
                            await sleep(1000);
                        }

                        continue;
                    }

                    seq = frame.seq;
                    const src = URL.createObjectURL(frame.blob);
                    const image = new Image();

                    image.src = src;
                    // Decoded before it shows, so frames swap without a flash.
                    await image.decode().catch(() => {});

                    if (stopped) {
                        URL.revokeObjectURL(src);

                        return;
                    }

                    const previous = shown;

                    shown = src;
                    setFrame({
                        src,
                        width: frame.width || image.naturalWidth,
                        height: frame.height || image.naturalHeight,
                    });

                    if (previous) {
                        setTimeout(() => URL.revokeObjectURL(previous), 1000);
                    }

                    failures = 0;
                } catch {
                    if (stopped) {
                        return;
                    }

                    failures++;
                    await sleep(Math.min(5000, 400 * failures));
                }
            }
        })();

        return () => {
            stopped = true;
            request?.abort();
            const last = shown;

            if (last) {
                setTimeout(() => URL.revokeObjectURL(last), 1000);
            }
        };
    }, [conversationId, active]);

    return frame;
}

/**
 * Input events go out in order, one request at a time; what piles up meanwhile goes in the next one, with moves and
 * scrolls merged. An error shows once, not for every move.
 */
export function useSender(pocket, conversationId) {
    const sender = pocket.useMemo(() => {
        let stopped = false;
        let queue = [];
        let busy = false;
        let lastError = { message: "", at: 0 };

        const flush = async () => {
            if (stopped || busy || queue.length === 0) {
                return;
            }

            busy = true;
            const events = queue;

            queue = [];

            try {
                await pocket.use("core:browser").control(conversationId, "input", { events });
            } catch (error) {
                queue = [];

                if (
                    !stopped &&
                    (error.message !== lastError.message || Date.now() - lastError.at > 5000)
                ) {
                    pocket.notify("error", error.message);
                }

                lastError = { message: error.message, at: Date.now() };
            }

            busy = false;
            flush();
        };

        const send = (event) => {
            const last = queue.at(-1);

            if (
                last &&
                event.type === "mouse" &&
                event.action === "move" &&
                last.type === "mouse" &&
                last.action === "move" &&
                Boolean(last.pressed) === Boolean(event.pressed)
            ) {
                queue[queue.length - 1] = event;
            } else if (last && event.type === "wheel" && last.type === "wheel") {
                last.dx += event.dx;
                last.dy += event.dy;
            } else {
                queue.push(event);
            }

            flush();
        };

        return {
            send,
            stop: () => {
                stopped = true;
                queue = [];
            },
        };
    }, [conversationId]);

    pocket.useLayoutEffect(() => sender.stop, [sender]);

    return sender.send;
}

/** The page itself: a frame to look at, which takes taps, drags, the wheel, and (once focused) the keyboard. */
export function Screen({ pocket, frame, interactive, send }) {
    const { html, useRef, useEffect } = pocket;
    const ref = useRef(null);
    const drag = useRef(null);
    const lastDown = useRef({ at: 0, x: 0, y: 0, count: 0 });
    const size = useRef(frame);

    size.current = frame;

    const toPage = (event) => {
        const box = ref.current.getBoundingClientRect();
        const { width, height } = size.current;

        return {
            x: Math.round(
                Math.min(width, Math.max(0, ((event.clientX - box.left) / box.width) * width)),
            ),
            y: Math.round(
                Math.min(height, Math.max(0, ((event.clientY - box.top) / box.height) * height)),
            ),
        };
    };

    const scale = () => size.current.width / ref.current.getBoundingClientRect().width;

    // The wheel scrolls the page, not the app: a listener that may prevent the default.
    useEffect(() => {
        const element = ref.current;

        if (!element || !interactive) {
            return undefined;
        }

        const wheel = (event) => {
            event.preventDefault();
            const unit =
                event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? size.current.height : 1;

            send({
                type: "wheel",
                ...toPage(event),
                dx: event.deltaX * unit,
                dy: event.deltaY * unit,
            });
        };

        element.addEventListener("wheel", wheel, { passive: false });

        return () => element.removeEventListener("wheel", wheel);
    }, [interactive, send]);

    // Firefox gives a paste to the element it last edited, not the focused screen: take it on the document, in
    // the capture phase, before that element's own paste handler (the composer's) can act on it.
    useEffect(() => {
        if (!interactive) {
            return undefined;
        }

        const paste = (event) => {
            const text = screenPaste(event, ref.current, document.activeElement);

            if (text !== null) {
                event.preventDefault();
                event.stopPropagation();
                send({ type: "text", text });
            }
        };

        document.addEventListener("paste", paste, true);

        return () => document.removeEventListener("paste", paste, true);
    }, [interactive, send]);

    if (!interactive) {
        return html`<img
            class="browser-screen"
            src=${frame.src}
            alt="The page"
            draggable="false"
        />`;
    }

    const down = (event) => {
        ref.current.focus({ preventScroll: true });
        const at = toPage(event);

        ref.current.setPointerCapture?.(event.pointerId);

        if (event.pointerType === "mouse") {
            if (event.button !== 0) {
                return;
            }

            event.preventDefault();
            const previous = lastDown.current;
            const count =
                Date.now() - previous.at < 400 &&
                Math.hypot(at.x - previous.x, at.y - previous.y) < 6
                    ? Math.min(previous.count + 1, 3)
                    : 1;

            lastDown.current = { at: Date.now(), ...at, count };
            drag.current = { mouse: true, count };
            send({ type: "mouse", action: "down", ...at, count });

            return;
        }

        drag.current = {
            startX: event.clientX,
            startY: event.clientY,
            lastX: event.clientX,
            lastY: event.clientY,
            at,
            scrolling: false,
        };
    };

    const move = (event) => {
        if (event.pointerType === "mouse") {
            send({
                type: "mouse",
                action: "move",
                ...toPage(event),
                ...(drag.current?.mouse ? { pressed: true } : {}),
            });

            return;
        }

        const touch = drag.current;

        if (!touch || touch.mouse) {
            return;
        }

        if (
            !touch.scrolling &&
            Math.hypot(event.clientX - touch.startX, event.clientY - touch.startY) > 8
        ) {
            touch.scrolling = true;
        }

        if (!touch.scrolling) {
            return;
        }

        const by = scale();

        send({
            type: "wheel",
            ...touch.at,
            dx: (touch.lastX - event.clientX) * by,
            dy: (touch.lastY - event.clientY) * by,
        });
        touch.lastX = event.clientX;
        touch.lastY = event.clientY;
    };

    const up = (event) => {
        const held = drag.current;

        drag.current = null;

        if (!held) {
            return;
        }

        if (held.mouse) {
            send({ type: "mouse", action: "up", ...toPage(event), count: held.count });
        } else if (!held.scrolling) {
            send({ type: "click", ...held.at });
        }
    };

    const key = (event) => {
        if (event.isComposing || pocket.reservedKey(event)) {
            return;
        }

        // Pasting is this device's clipboard: let the paste event come, and send its text.
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "v") {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        // AltGr (Ctrl+Alt on Windows layouts) and Option on a Mac type characters such as @ and €: text, not shortcuts.
        const option =
            /Mac|iPhone|iPad/.test(navigator.platform ?? "") &&
            event.altKey &&
            !event.ctrlKey &&
            !event.metaKey;

        if (
            event.key.length === 1 &&
            (option || event.getModifierState?.("AltGraph") || (event.ctrlKey && event.altKey))
        ) {
            send({ type: "text", text: event.key });

            return;
        }

        const modifiers =
            (event.altKey ? 1 : 0) |
            (event.ctrlKey ? 2 : 0) |
            (event.metaKey ? 4 : 0) |
            (event.shiftKey ? 8 : 0);

        send({ type: "key", key: event.key, modifiers });
    };

    return html`<img
        ref=${ref}
        class="browser-screen live"
        src=${frame.src}
        alt="The page. Click to use it; once focused, keys go to the page."
        tabindex="0"
        draggable="false"
        onPointerDown=${down}
        onPointerMove=${move}
        onPointerUp=${up}
        onPointerCancel=${() => (drag.current = null)}
        onContextMenu=${(event) => event.preventDefault()}
        onKeyDown=${key}
    />`;
}

export const dismissOnEscape = (close) => (event) => {
    if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault();
        close();
    }
};

/**
 * Text for the page on touch screens, whose keyboards only open for a text field of the app's own. It stays in the page
 * while hidden: iOS opens the keyboard only for a field focused during the tap that shows it.
 */
export function TypeBar({ pocket, send, onClose, input, shown }) {
    const { html, Icon } = pocket;

    const submit = (event) => {
        event.preventDefault();
        const text = input.current.value;

        if (text !== "") {
            send({ type: "text", text });
        }

        input.current.value = "";
    };

    return html`<form
        class=${`browser-type ${shown ? "" : "hidden"}`}
        aria-hidden=${shown ? "false" : "true"}
        onKeyDown=${dismissOnEscape(onClose)}
        onSubmit=${submit}
    >
        <input
            ref=${input}
            tabindex=${shown ? "0" : "-1"}
            aria-label="Type into the page"
            placeholder="Type into the page…"
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            spellcheck="false"
            enterkeyhint="send"
        />
        <button type="submit" class="button small">Send</button>
        <button
            type="button"
            class="key"
            aria-label="Enter"
            title="Enter"
            onClick=${() => send({ type: "key", key: "Enter" })}
        >
            ⏎
        </button>
        <button
            type="button"
            class="key"
            aria-label="Backspace"
            title="Backspace"
            onClick=${() => send({ type: "key", key: "Backspace" })}
        >
            ⌫
        </button>
        <button
            type="button"
            class="key"
            aria-label="Tab"
            title="Tab"
            onClick=${() => send({ type: "key", key: "Tab" })}
        >
            ⇥
        </button>
        <button
            type="button"
            class="icon-button small"
            aria-label="Close the keyboard bar"
            onClick=${onClose}
        >
            <${Icon} name="close" size=${14} />
        </button>
    </form>`;
}
