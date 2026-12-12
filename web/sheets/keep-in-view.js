// Keep a form open in a sheet in view: its field and its buttons, above a phone's keyboard and after a resize.
import { useEffect } from "preact/hooks";

/**
 * While `active`, scroll the element in `ref` into its sheet's view when it opens, when focus moves into it, and when
 * the window or the visual viewport changes size (a phone's keyboard opening or closing).
 */
export function useKeepInView(ref, active = true) {
    useEffect(() => {
        const element = ref.current;

        if (!active || !element) {
            return undefined;
        }

        let frame = 0;

        const keep = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                if (element.isConnected) {
                    element.scrollIntoView({ block: "nearest" });
                }
            });
        };

        keep();
        element.addEventListener("focusin", keep);
        addEventListener("resize", keep);
        visualViewport?.addEventListener("resize", keep);

        return () => {
            cancelAnimationFrame(frame);
            element.removeEventListener("focusin", keep);
            removeEventListener("resize", keep);
            visualViewport?.removeEventListener("resize", keep);
        };
    }, [active]);
}
