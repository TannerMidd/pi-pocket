import { useId, useLayoutEffect, useRef } from "preact/hooks";
import { useBack } from "./back.js";
import { focusLost, html, usePresence } from "./ui.js";

export function Confirm({ open = true, text, title, yes, onYes, onNo }) {
    const ref = useRef(null);
    const triggerRef = useRef(null);
    const sheetRef = useRef(null);
    const description = useId();
    const pending = useRef(false);
    const [shown, leaving] = usePresence(open ? { text, title, yes } : null, 120);

    useBack(open, onNo);

    useLayoutEffect(() => {
        if (!open) {
            return undefined;
        }

        triggerRef.current = document.activeElement;
        sheetRef.current = ref.current?.closest(".sheet") ?? null;
        ref.current?.focus();

        return () => {
            const trigger = triggerRef.current;
            const sheet = sheetRef.current;

            requestAnimationFrame(() => {
                if (focusLost()) {
                    trigger?.focus();
                }

                if (focusLost()) {
                    sheet?.focus();
                }
            });
        };
    }, [open]);

    if (!shown) {
        return null;
    }

    return html`<div
        class=${`inline-collapse models-confirm-wrap ${leaving ? "leaving" : ""}`}
        data-state=${leaving ? "closing" : "open"}
        inert=${leaving || undefined}
        aria-hidden=${leaving ? "true" : undefined}
    >
        <div class="inline-collapse-clip">
            <div
                class="models-confirm"
                role="alertdialog"
                aria-label=${shown.title}
                aria-describedby=${description}
                onKeyDown=${(event) => {
                    if (leaving) {
                        return;
                    }

                    if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                        event.preventDefault();
                        event.stopPropagation();
                        onNo();
                    }
                }}
            >
                <strong>${shown.title}</strong>
                <span id=${description}>${shown.text}</span>
                <div class="models-confirm-actions">
                    <button
                        type="button"
                        class="button small"
                        ref=${ref}
                        disabled=${leaving}
                        onClick=${onNo}
                    >
                        Keep it
                    </button>
                    <button
                        type="button"
                        class="button small danger"
                        disabled=${leaving}
                        onClick=${async () => {
                            if (pending.current || leaving) {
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
                        ${shown.yes}
                    </button>
                </div>
            </div>
        </div>
    </div>`;
}
