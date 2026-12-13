import { useId, useLayoutEffect, useRef } from "preact/hooks";
import { useBack } from "./back.js";
import { focusLost, html } from "./ui.js";

/** An inline question before a step that is hard to undo: Remove, or turning Lancet Guard off. */
export function Confirm({ text, title, yes, onYes, onNo }) {
    const ref = useRef(null);
    const description = useId();

    // Back (Android's, or the browser's) answers no, as Esc does.
    useBack(true, onNo);

    // Focus moves into the question, and back to the button that asked it when the question goes, else to the sheet.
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
            <button type="button" class="button small danger" onClick=${onYes}>${yes}</button>
        </div>
    </div>`;
}
