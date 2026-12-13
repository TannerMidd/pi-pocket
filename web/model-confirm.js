import { useId, useLayoutEffect, useRef } from "preact/hooks";
import { useBack } from "./back.js";
import { focusLost, html } from "./ui.js";

export function Confirm({ text, title, yes, onYes, onNo }) {
    const ref = useRef(null);
    const description = useId();
    const pending = useRef(false);

    useBack(true, onNo);

    useLayoutEffect(() => {
        const trigger = document.activeElement;
        const sheet = ref.current?.closest(".sheet");

        ref.current?.focus();

        return () =>
            requestAnimationFrame(() => {
                if (focusLost()) {
                    trigger?.focus();
                }

                if (focusLost()) {
                    sheet?.focus();
                }
            });
    }, []);

    return html`<div
        class="models-confirm"
        role="alertdialog"
        aria-label=${title}
        aria-describedby=${description}
        onKeyDown=${(event) => {
            if (event.key === "Escape" && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                onNo();
            }
        }}
    >
        <strong>${title}</strong>
        <span id=${description}>${text}</span>
        <div class="models-confirm-actions">
            <button type="button" class="button small" ref=${ref} onClick=${onNo}>
                Keep it
            </button>
            <button
                type="button"
                class="button small danger"
                onClick=${async () => {
                    if (pending.current) {
                        return;
                    }

                    pending.current = true;

                    try {
                        await onYes();
                    } finally {
                        pending.current = false;
                    }
                }}
            >
                ${yes}
            </button>
        </div>
    </div>`;
}
