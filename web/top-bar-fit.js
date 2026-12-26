// The top bar's room. The title gives way first, down to a few words; then buttons go, one at a time, so the menu, which
// has what goes, always shows. Not in CSS: how many buttons there are is up to the person and the extensions.
import { useLayoutEffect } from "preact/hooks";
import { store } from "./store.js";

/** What the title keeps while a button can still go for it. */
const TITLE_MIN = 140;
/** The bar's own buttons go last, in this order, after what a person put back and extensions' (from the right). */
const LAST = [".files-toggle", ".find-toggle", ".changes-button", ".people-button"];
const KEPT = ":first-child, .title, .family-context, .jump, .navigation-trigger, .pip-close";

function fit(bar) {
    const buttons = [...bar.children].filter((each) => !each.matches(KEPT));
    const last = LAST.map((selector) => buttons.find((each) => each.matches(selector)));
    const going = [...buttons.filter((each) => !last.includes(each)).reverse(), ...last].filter(
        Boolean,
    );

    going.forEach((each) => each.removeAttribute("data-no-room"));

    const title = bar.querySelector(".title");
    const words = title.querySelector(".title-main");
    const least = Math.min(TITLE_MIN, words.scrollWidth + 28);

    for (const each of going) {
        if (title.offsetWidth >= least && bar.scrollWidth <= bar.clientWidth) {
            break;
        }

        each.setAttribute("data-no-room", "");
    }

    const left = buttons
        .filter((each) => each.dataset.item !== undefined && !each.checkVisibility())
        .map((each) => each.dataset.item);

    if (left.join() !== store.state.barLeft.join()) {
        store.set({ barLeft: left });
    }
}

/** Keep the menu in the bar around `title` (a ref) at any width. It looks again when the bar's width, its buttons, or its title change. */
export function useBarFit(title) {
    useLayoutEffect(() => {
        const bar = title.current.closest(".topbar");
        const look = () => fit(bar);
        const sizes = new ResizeObserver(look);
        // The buttons come, go, and change their counts. The attribute that `fit` sets is not one of these.
        const changes = new MutationObserver(look);

        look();
        sizes.observe(bar);
        changes.observe(bar, {
            childList: true,
            subtree: true,
            characterData: true,
            attributeFilter: ["class"],
        });

        return () => {
            sizes.disconnect();
            changes.disconnect();
        };
    }, []);
}
