// One text field and a button: renaming, resetting, instructions, compacting, and your name.
import { useEffect, useRef, useState } from "preact/hooks";
import { replaces } from "../screen-view.js";
import { attempt, closeSheet, store } from "../store.js";
import { html, Sheet } from "../ui.js";

export function TextSheet({
    title,
    label,
    hint = "",
    initial = "",
    placeholder = "",
    submit,
    multiline = false,
    required = !multiline,
    button = "Save",
    header = null,
    footer = null,
    size = "form",
}) {
    const [value, setValue] = useState(initial);
    const [busy, setBusy] = useState(false);
    const field = useRef(null);
    const emptyBlocked = required && value.trim() === "";

    useEffect(() => {
        const element = field.current;

        if (!element) {
            return;
        }

        element.focus({ preventScroll: true });

        if (!multiline && typeof element.select === "function") {
            element.select();
        }
    }, []);

    const save = () => {
        if (busy || emptyBlocked) {
            return;
        }

        const opened = store.state.sheet;

        setBusy(true);

        return attempt(async () => {
            try {
                await submit(value);

                if (store.state.sheet === opened) {
                    closeSheet();
                }
            } finally {
                setBusy(false);
            }
        });
    };

    const text = html`<div class="field">
            <div class="label">${label}</div>
            ${
                multiline
                    ? html`<textarea
                        ref=${field}
                        rows="4"
                        readonly=${busy}
                        aria-label=${label}
                        value=${value}
                        placeholder=${placeholder}
                        onInput=${(event) => setValue(event.currentTarget.value)}
                    ></textarea>`
                    : html`<input
                        ref=${field}
                        aria-label=${label}
                        value=${value}
                        placeholder=${placeholder}
                        onInput=${(event) => setValue(event.currentTarget.value)}
                        readonly=${busy}
                        onKeyDown=${(event) => {
                            if (
                                event.key === "Enter" &&
                                !event.isComposing &&
                                event.keyCode !== 229
                            ) {
                                save();
                            }
                        }}
                    />`
            }
        </div>`;
    const buttons = html`<div class="sheet-actions dialog-bar">
            <button type="button" class="button" disabled=${busy} onClick=${closeSheet}>
                Cancel
            </button>
            <button
                type="button"
                class="button primary"
                disabled=${busy || emptyBlocked}
                onClick=${save}
            >
                ${busy && button === "Save" ? "Saving…" : button}
            </button>
        </div>`;

    return html`<${Sheet}
        title=${title}
        onClose=${closeSheet}
        size=${size}
        replace=${() => ({
            model: { value, busy, canSave: !busy && !emptyBlocked, label, placeholder },
            actions: { input: (next) => !busy && setValue(next), save },
        })}
        sections=${[
            ["Header", header],
            [
                replaces(store.state.sheet?.type) ? null : "Hint",
                hint && html`<p class="muted small">${hint}</p>`,
            ],
            ["Field", text],
            ["Buttons", buttons],
            ["Footer", footer],
        ]}
    />`;
}
