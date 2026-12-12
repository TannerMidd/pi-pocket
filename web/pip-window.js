// PiP's remembered floating size. A smaller viewport never writes over the preference.
import { useLayoutEffect } from "preact/hooks";

export function usePipResize(ref, account) {
    // Some phone keyboards shrink only the visual viewport. Follow it without chasing a pinch zoom.
    useLayoutEffect(() => {
        const panel = ref.current;
        const viewport = window.visualViewport;

        if (!panel || !viewport) {
            return;
        }

        const fit = () => {
            const covered = innerHeight - viewport.height;
            // The bottom bar of a touch screen (a phone on its side, a tablet): the floating panel keeps above it. A
            // keyboard that covers the bottom covers the bar too.
            const bar = document.querySelector(".mobile-rail");
            const barTop = bar?.getClientRects().length
                ? bar.getBoundingClientRect().top
                : innerHeight;
            const barHeight = covered > 1 ? 0 : Math.max(0, Math.round(innerHeight - barTop));

            panel.style.setProperty("--pip-bar", `${barHeight}px`);

            if (viewport.scale === 1 && covered > 1) {
                panel.style.setProperty("--pip-visible", `${viewport.height}px`);
                panel.style.setProperty(
                    "--pip-covered",
                    `${Math.max(0, covered - viewport.offsetTop)}px`,
                );
            } else {
                panel.style.removeProperty("--pip-visible");
                panel.style.removeProperty("--pip-covered");
            }
        };

        fit();
        viewport.addEventListener("resize", fit);
        viewport.addEventListener("scroll", fit);
        window.addEventListener("resize", fit);

        return () => {
            viewport.removeEventListener("resize", fit);
            viewport.removeEventListener("scroll", fit);
            window.removeEventListener("resize", fit);
        };
    }, []);
    useLayoutEffect(() => {
        const panel = ref.current;

        if (!panel || !account) {
            return;
        }

        const key = `pocket.pip.size.${account}`;

        panel.style.removeProperty("--pip-width");
        panel.style.removeProperty("--pip-height");

        // Each dimension apart: a drag on the left edge chose a width only, and the height stays the default, which
        // follows the window's height.
        const size = ({ width, height }) => {
            if (Number.isFinite(width)) {
                panel.style.setProperty("--pip-width", `${Math.max(420, Math.min(800, width))}px`);
            }

            if (Number.isFinite(height)) {
                panel.style.setProperty("--pip-height", `${Math.max(360, height)}px`);
            }
        };

        const saved = () => {
            try {
                return JSON.parse(localStorage.getItem(key)) ?? {};
            } catch {
                // A missing or invalid preference uses the normal CSS size.
                return {};
            }
        };

        size(saved());

        let drag = null;

        const stop = () => {
            if (drag) {
                const { id, selection } = drag;

                drag = null;
                delete panel.dataset.resizing;
                document.documentElement.style.userSelect = selection;

                if (panel.hasPointerCapture(id)) {
                    panel.releasePointerCapture(id);
                }
            }
        };

        const cancel = (event) => {
            if (drag && (event.pointerId === undefined || event.pointerId === drag.id)) {
                panel.style.setProperty("--pip-width", drag.beforeWidth);
                panel.style.setProperty("--pip-height", drag.beforeHeight);
                stop();
            }
        };

        const down = (event) => {
            const edge = event.target.closest("[data-pip-resize]")?.dataset.pipResize;

            if (!edge || !event.isPrimary || event.button !== 0 || innerWidth < 700 || drag) {
                return;
            }

            event.preventDefault();
            const rect = panel.getBoundingClientRect();
            const style = getComputedStyle(panel);

            drag = {
                id: event.pointerId,
                beforeWidth: panel.style.getPropertyValue("--pip-width"),
                beforeHeight: panel.style.getPropertyValue("--pip-height"),
                x: event.clientX,
                y: event.clientY,
                width: rect.width,
                height: rect.height,
                maxWidth: parseFloat(style.maxWidth),
                maxHeight: parseFloat(style.maxHeight),
                edge,
                selection: document.documentElement.style.userSelect,
            };
            panel.dataset.resizing = edge;
            document.documentElement.style.userSelect = "none";
            panel.setPointerCapture(event.pointerId);
        };

        const move = (event) => {
            if (!drag || event.pointerId !== drag.id) {
                return;
            }

            const dx = drag.edge === "top" ? 0 : drag.x - event.clientX;
            const dy = drag.edge === "left" ? 0 : drag.y - event.clientY;

            if (!drag.moved && Math.max(Math.abs(dx), Math.abs(dy)) < 3) {
                return;
            }

            drag.moved = true;
            size({
                width: drag.edge === "top" ? undefined : Math.min(drag.maxWidth, drag.width + dx),
                height:
                    drag.edge === "left" ? undefined : Math.min(drag.maxHeight, drag.height + dy),
            });
        };

        const up = (event) => {
            if (!drag || event.pointerId !== drag.id) {
                return;
            }

            // Only a size someone chose: a tap on an edge keeps the default, which follows the window's height.
            if (drag.moved) {
                const rect = panel.getBoundingClientRect();

                try {
                    localStorage.setItem(
                        key,
                        JSON.stringify({
                            ...saved(),
                            ...(drag.edge === "top" ? {} : { width: rect.width }),
                            ...(drag.edge === "left" ? {} : { height: rect.height }),
                        }),
                    );
                } catch {
                    // Resizing still works when browser storage is unavailable.
                }
            }

            stop();
        };

        addEventListener("resize", cancel);
        panel.addEventListener("pointerdown", down);
        panel.addEventListener("pointermove", move);
        panel.addEventListener("pointerup", up);
        panel.addEventListener("lostpointercapture", cancel);
        panel.addEventListener("pointercancel", cancel);

        return () => {
            stop();
            removeEventListener("resize", cancel);
            panel.removeEventListener("pointerdown", down);
            panel.removeEventListener("pointermove", move);
            panel.removeEventListener("pointerup", up);
            panel.removeEventListener("lostpointercapture", cancel);
            panel.removeEventListener("pointercancel", cancel);
        };
    }, [account]);
}
