import { useId, useLayoutEffect, useRef } from "preact/hooks";
import { control, decisionProps } from "./control-view.js";
import { ResetReview, reviewProps } from "./review.js";
import { useBack } from "./back.js";
import { focusLost, html, Icon, usePresence } from "./ui.js";

export function Confirm({ open = true, text, title, yes, onYes, onNo }) {
    const ref = useRef(null);
    const wrapRef = useRef(null);
    const triggerRef = useRef(null);
    const sheetRef = useRef(null);
    const prevOpen = useRef(false);
    const restoreFrame = useRef(0);
    const description = useId();
    const pending = useRef(false);
    const [shown, leaving] = usePresence(open ? { text, title, yes } : null, 120);

    // Capture the opener during render, before Preact commits DOM changes that may hide the trigger (e.g. sched-actions).
    if (open && !prevOpen.current) {
        const active = document.activeElement;

        if (active && active !== document.body && !wrapRef.current?.contains(active)) {
            triggerRef.current = active;
        }
    }

    prevOpen.current = open;

    useBack(open, onNo);

    useLayoutEffect(() => {
        if (!open) {
            return undefined;
        }

        cancelAnimationFrame(restoreFrame.current);
        restoreFrame.current = 0;
        sheetRef.current = ref.current?.closest(".sheet") ?? null;
        ref.current?.focus();

        return () => {
            const trigger = triggerRef.current;
            const sheet = sheetRef.current;
            const wrap = wrapRef.current;
            const needsFocus = () => focusLost() || Boolean(wrap?.contains(document.activeElement));

            const restore = () => {
                if (needsFocus() && trigger?.isConnected && !trigger.closest("[inert], [hidden]")) {
                    trigger.focus({ preventScroll: true });
                }

                if (needsFocus() && sheet?.isConnected && !sheet.closest("[inert]")) {
                    sheet.focus({ preventScroll: true });
                }
            };

            restore();
            restoreFrame.current = requestAnimationFrame(() => {
                restoreFrame.current = 0;
                restore();
            });
        };
    }, [open]);
    useLayoutEffect(() => () => cancelAnimationFrame(restoreFrame.current), []);

    if (!shown) {
        return null;
    }

    const fields = {
        Title: html`<strong>${shown.title}</strong>`,
        Reason: html`<span id=${description}>${shown.text}</span>`,
        Cancel: html`<button
            type="button"
            class="button small"
            ref=${ref}
            disabled=${leaving}
            onClick=${onNo}
        >
            Keep it
        </button>`,
        Confirm: html`<button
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
        </button>`,
    };
    const custom = control("confirm", fields, {
        busy: leaving,
        optional: { Shield: html`<${Icon} name="shield" size=${14} />` },
    });

    return html`<div
        ref=${wrapRef}
        class=${`inline-collapse models-confirm-wrap ${leaving ? "leaving" : ""}`}
        data-state=${leaving ? "closing" : "open"}
        inert=${leaving || undefined}
        aria-hidden=${leaving ? "true" : undefined}
    >
        <div class="inline-collapse-clip">
            <div
                class="models-confirm"
                ...${reviewProps("destructive")}
                ...${decisionProps(custom, "confirm", "running")}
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
                ${!custom && [fields.Title, fields.Reason]}
                ${custom?.reset}
                <${ResetReview} flow="destructive" />
                ${
                    custom?.body ??
                    html`<div class="models-confirm-actions">
                    ${fields.Cancel}${fields.Confirm}
                </div>`
                }
            </div>
        </div>
    </div>`;
}
