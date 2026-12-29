// The title gives way first, down to a few words. Then buttons go, one by one. Menu has what goes.
// The bar can be narrower than the screen, and its buttons are up to the person and other modules.
const TITLE_MIN = 140;
const LAST = [".files-toggle", ".find-toggle", ".changes-button", ".people-button"];
const KEPT =
    ".topbar-back, .title, .family-context, .jump, .navigation-trigger, .pip-close, .topbar-view, .essential-nav";

function fit(title) {
    // A parent can draw the title and buttons in its own row, inside the bar.
    const bar = title.parentElement;
    const buttons = [...bar.children].filter((each) => !each.matches(KEPT));
    const last = LAST.map((selector) => buttons.find((each) => each.matches(selector)));
    const going = [...buttons.filter((each) => !last.includes(each)).reverse(), ...last].filter(
        Boolean,
    );

    going.forEach((each) => each.removeAttribute("data-no-room"));

    const words = title.querySelector(".title-main");
    const least = Math.min(TITLE_MIN, words.scrollWidth + 28);

    for (const each of going) {
        if (title.offsetWidth >= least && bar.scrollWidth <= bar.clientWidth) {
            break;
        }

        each.setAttribute("data-no-room", "");
    }

    return buttons
        .filter((each) => each.dataset.item !== undefined && !each.checkVisibility())
        .map((each) => each.dataset.item);
}

/** Observe the row of our own title, not the whole page. Report ids only, never elements. */
export function useBarFit({ useLayoutEffect, useRef }, conversationId, overflow) {
    const inside = useRef(null);

    useLayoutEffect(() => {
        const title = inside.current;
        const bar = title.parentElement;

        // The containing view's actions are live only after the first commit.
        const look = () => {
            if (title.isConnected) {
                overflow(fit(title));
            }
        };

        const sizes = new ResizeObserver(look);
        // The buttons come, go and change counts. The attribute set by fit is not one of these.
        const changes = new MutationObserver(look);

        fit(title);
        queueMicrotask(look);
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

            for (const each of bar.children) {
                each.removeAttribute("data-no-room");
            }
        };
    }, [conversationId]);

    return inside;
}
