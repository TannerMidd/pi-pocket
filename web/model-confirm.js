import { useId, useLayoutEffect, useRef } from "preact/hooks";
import { useBack } from "./back.js";
import { html } from "./ui.js";

/** An inline question before a step that is hard to undo: Remove, or turning Lancet Guard off. */
export function Confirm({ text, title, yes, onYes, onNo }) {
    const ref = useRef(null);
    const description = useId();

    // Back (Android's, or the browser's) answers no, as Esc does.
    useBack(true, onNo);

    // Focus moves into the question, and back to the button that asked it when the question goes. That button may be
    // gone (Remove) or off while its action runs (Remove, Guard on): then the card's first control that takes focus,
    // else its name. In a standalone setup sheet, return to the sheet itself.
    useLayoutEffect(() => {
        const trigger = document.activeElement;
        const box = ref.current?.closest(".models-confirm");
        const card = box?.closest(".models-card");
        const sheet = box?.closest(".sheet");

        ref.current?.focus();

        return () => {
            const active = document.activeElement;

            if (active === null || active === document.body || box?.contains(active)) {
                requestAnimationFrame(() => {
                    const usable = (node) => node?.isConnected && !node.disabled;
                    const target =
                        trigger !== document.body && usable(trigger)
                            ? trigger
                            : ([...(card?.querySelectorAll("button") ?? [])].find(usable) ??
                              card?.querySelector("h4") ??
                              sheet);

                    target?.focus();
                });
            }
        };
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
