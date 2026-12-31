// A selected editor owns its DOM and editing engine. The session controller still owns the draft,
// attachments, suggestions and delivery. Only this mount can feed its buffer, never a DOM ref from a module.
import { useLayoutEffect, useReducer, useRef, useState } from "preact/hooks";
import { sessionVisit, store } from "./store-state.js";
import { html } from "./ui.js";
import { renderView, viewAccess, viewKey } from "./views.js";

const slot = "core:composer-editor";
const input = "[data-composer-input]";

export const fieldOf = (box) => box?.field ?? box;

// The textarea operations used by the controller and dictation. Keep offsets in the host's plain
// text, not in a provider's nodes. A host edit (quote, mention, dictation, receipt) also comes this way.
function buffer(value, refresh) {
    return {
        value,
        visit: sessionVisit(),
        presses: new WeakSet(),
        selectionStart: value.length,
        selectionEnd: value.length,
        selectionDirection: "none",
        composing: false,
        focused: false,
        get isConnected() {
            return this.field?.isConnected;
        },
        focus(options) {
            this.field?.focus(options);
        },
        setSelectionRange(start, end = start, direction = "none") {
            const clamp = (n) => Math.max(0, Math.min(this.value.length, n));
            const a = clamp(start);
            const b = Math.max(a, clamp(end));

            if (
                a !== this.selectionStart ||
                b !== this.selectionEnd ||
                direction !== this.selectionDirection
            ) {
                this.selectionStart = a;
                this.selectionEnd = b;
                this.selectionDirection = direction;
                refresh();
            }
        },
    };
}

// Inside the view guard. The editor must leave one stable, labelled focus target in its own tree.
// A missing field, also after a child's independent render, restores the native input.
function Surface({ port, box, setBox, handlers, children }) {
    const root = useRef(null);
    const [broken, fail] = useState(false);

    useLayoutEffect(() => {
        const node = root.current;
        const field = node.querySelector(input);

        const valid = () => {
            const found = node.querySelectorAll(input);
            const native = box.current instanceof HTMLTextAreaElement && node.contains(box.current);

            if (!field) {
                return found.length === 0 && native;
            }

            return (
                !native &&
                found.length === 1 &&
                found[0] === field &&
                field instanceof HTMLElement &&
                !field.hidden &&
                (field.getAttribute("aria-label")?.trim() ||
                    field.getAttribute("aria-labelledby")?.trim()) &&
                (field instanceof HTMLTextAreaElement || field.getAttribute("role") === "textbox")
            );
        };

        if (!valid()) {
            fail(true);

            return;
        }

        if (field) {
            port.field = field;
            setBox(port);
        }

        const observer = new MutationObserver(() => {
            if (!valid()) {
                fail(true);
            }
        });

        observer.observe(node, {
            childList: true,
            subtree: true,
            attributeFilter: [
                "data-composer-input",
                "role",
                "aria-labelledby",
                "aria-label",
                "hidden",
            ],
        });

        return () => {
            observer.disconnect();

            if (box.current === port) {
                setBox(null);
            }

            port.field = null;
        };
    }, []);

    if (broken) {
        throw new Error("Keep one labelled data-composer-input textbox or render BuiltIn");
    }

    return html`<div ref=${root} style="display: contents" ...${handlers}>${children}</div>`;
}

function Editor({ native, host, active }) {
    const { box, setBox, text, sending, files, model, writable } = host;
    const [, refresh] = useReducer((n) => n + 1, 0);
    const [port] = useState(() => buffer(text, refresh));
    const live = () =>
        !port.retired && !port.visit.aborted && active() && viewAccess(slot, "editor");
    const current = () => box.current === port && live() && writable();
    const editable = () => current() && !sending && !host.pending();

    // Retire even if a round trip away from the session takes less than a render.
    useLayoutEffect(
        () =>
            store.subscribe(() => {
                if (!port.retired && !live()) {
                    port.retired = true;
                    refresh();
                }
            }),
        [],
    );

    if (!live()) {
        return native();
    }

    if (port.value !== text) {
        port.value = text;
        port.selectionStart = port.selectionEnd = text.length;
        port.selectionDirection = "none";
    }

    port.readOnly = sending;

    const select = (start, end = start, direction = "none") => {
        if (
            current() &&
            Number.isInteger(start) &&
            Number.isInteger(end) &&
            ["forward", "backward", "none"].includes(direction)
        ) {
            port.setSelectionRange(start, end, direction);
            host.caret(port.selectionStart);
        }
    };

    // Remember the actual event on its way to this field or its own submit button. A look-alike
    // object, an unrelated click, a held key, and a press replayed after dispatch cannot submit.
    const arm = (event) => {
        if (!event.isTrusted || event.defaultPrevented || !editable() || port.composing) {
            return;
        }

        const button = event.target.closest?.("button[data-composer-submit]:enabled");
        const enter =
            event.target === port.field &&
            event.key === "Enter" &&
            !event.isComposing &&
            event.keyCode !== 229 &&
            !event.repeat &&
            !event.shiftKey &&
            !event.altKey &&
            (!model.touch || event.ctrlKey || event.metaKey);

        if (event.type === "click" ? button && event.currentTarget.contains(button) : enter) {
            port.presses.add(event);
        }
    };

    const submit = (event) => {
        if (
            !port.presses.delete(event) ||
            !event.eventPhase ||
            event.defaultPrevented ||
            port.composing ||
            port.value !== text ||
            !editable()
        ) {
            return;
        }

        if (event.type === "keydown") {
            host.key(event);
        } else {
            host.send(event);
        }
    };

    const fieldEvent = (event) => current() && event.target === port.field;

    const track = (event) => {
        if (!fieldEvent(event)) {
            return;
        }

        port.focused = event.type !== "focusout" && document.activeElement === port.field;

        if (event.type !== "focusin") {
            port.composing = event.type === "compositionstart";
        }

        refresh();
    };

    const handlers = {
        onCompositionStartCapture: track,
        onCompositionEndCapture: track,
        onFocusInCapture(event) {
            if (fieldEvent(event)) {
                track(event);
                host.ready();
            }
        },
        onFocusOutCapture: track,
        onClickCapture: arm,
        onKeyDownCapture: arm,
        onKeyDown(event) {
            if (
                !fieldEvent(event) ||
                event.defaultPrevented ||
                event.isComposing ||
                event.keyCode === 229 ||
                port.composing
            ) {
                return;
            }

            if (event.key === "Enter") {
                submit(event);
            } else {
                host.key(event);
            }
        },
        onInput(event) {
            if (fieldEvent(event) && event.inputType?.startsWith("history")) {
                host.afterHistory(port);
            }
        },
        onPaste(event) {
            if (fieldEvent(event) && !event.defaultPrevented && editable()) {
                host.paste(event);
            }
        },
        onBeforeInput(event) {
            if (fieldEvent(event) && !event.defaultPrevented) {
                if (!editable()) {
                    event.preventDefault();
                } else {
                    host.before(event);
                }
            }
        },
    };
    const describe = () => ({
        model: {
            ...model,
            text,
            start: port.selectionStart,
            end: port.selectionEnd,
            direction: port.selectionDirection,
            composing: port.composing,
            focused: port.focused,
            sending,
            attachments: Object.freeze(
                files.map(({ key, name, size, state }) =>
                    Object.freeze({ key, name, size, state }),
                ),
            ),
        },
        actions: {
            edit(value, start = value?.length, end = start, direction) {
                if (typeof value !== "string" || value.length > 1_000_000 || !editable()) {
                    return;
                }

                port.presses = new WeakSet();
                port.value = value;
                select(start, end, direction);
                host.edit(value, port.selectionStart);
            },
            select,
            focus: () => current() && port.focus({ preventScroll: true }),
            attach: () => editable() && host.attach(),
            retry: (key) => editable() && host.retry(key),
            remove: (key) => editable() && host.remove(key),
            submit,
        },
    });

    const wrap = (node) => html`<${Surface}
        port=${port}
        box=${box}
        setBox=${setBox}
        handlers=${handlers}
    >
        ${node}
    <//>`;

    return renderView(slot, native, describe, wrap, { own: false });
}

export function renderEditor(native, host) {
    if (!host.active() || !viewAccess(slot, "editor")) {
        return native();
    }

    const key = viewKey(slot);
    const active = () => host.active() && viewKey(slot) === key;

    return html`<${Editor} key=${key} native=${native} host=${host} active=${active} />`;
}
