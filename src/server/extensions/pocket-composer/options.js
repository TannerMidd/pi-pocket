const OPTION_LABELS = { history: "Sent before", mention: "Files", slash: "Slash commands" };

export function makeOptions(pocket) {
    const { html, useLayoutEffect, usePresence, useRef } = pocket;

    return function Options({ options, cancel, children }) {
        const { kind = null, pick, count } = options ?? {};
        const [shown, leaving] = usePresence(kind, 140);
        const list = useRef(null);

        // Scroll only the list. During rotation, scrollIntoView can also move the short pane and
        // leave Send behind the rail after the keyboard settles. Divide out any ancestor transform
        // scale (such as desktop window popin) because rects are visual while scrollTop is layout px.
        const showPick = () => {
            const menu = list.current;
            const option = menu && !menu.inert && menu.querySelector(".command.on");

            if (!option) {
                return;
            }

            const box = menu.getBoundingClientRect();
            const scale = menu.offsetHeight > 0 ? box.height / menu.offsetHeight : 0;

            if (!(scale > 0)) {
                return;
            }

            const row = option.getBoundingClientRect();
            const top = box.top + menu.clientTop * scale;
            const bottom = top + menu.clientHeight * scale;

            if (row.top < top) {
                menu.scrollTop += (row.top - top) / scale;
            } else if (row.bottom > bottom) {
                menu.scrollTop += (row.bottom - bottom) / scale;
            }
        };

        useLayoutEffect(() => {
            if (!kind) {
                return;
            }

            const menu = list.current;
            const editor = menu.parentElement;
            const pane = menu.closest(".pane");
            const chat = pane?.querySelector(":scope > .scroller");
            const dock = pane?.querySelector(":scope > .composer-wrap > .dock");
            const box = editor.querySelector(".composer");

            if (!chat || !dock || !box) {
                return;
            }

            const place = () => {
                let room = 0;

                if (
                    dock.matches(":empty") &&
                    !chat.hasAttribute("data-approval") &&
                    !editor.hasAttribute("data-side-options") &&
                    !editor.querySelector(".command-hint")
                ) {
                    // Measure with the list out of flow. Inline, it can push the top of the chat
                    // up in a short pane, making room that disappears as soon as the list floats.
                    menu.toggleAttribute("data-floating", true);
                    room =
                        Math.floor(
                            box.getBoundingClientRect().top -
                                Math.max(0, chat.getBoundingClientRect().top),
                        ) - 16;
                }

                const floating = room >= 112;

                menu.toggleAttribute("data-floating", floating);
                menu.style.setProperty("--options-room", floating ? `${room}px` : "");
            };

            // An approval, rotation or keyboard can shrink the list without resizing the input.
            const observer = new ResizeObserver(place);
            const selection = new ResizeObserver(showPick);

            place();
            selection.observe(menu);
            observer.observe(pane);
            observer.observe(chat);
            observer.observe(editor);
            observer.observe(dock);
            const approval = new MutationObserver(place);

            approval.observe(chat, { attributes: true, attributeFilter: ["data-approval"] });

            return () => {
                observer.disconnect();
                approval.disconnect();
                selection.disconnect();
            };
        }, [kind]);
        useLayoutEffect(showPick, [pick, count, kind]);

        return (
            shown &&
            html`<div
                id=${leaving ? undefined : "composer-options"}
                class=${`commands ${shown}-options`}
                role="listbox"
                aria-label=${OPTION_LABELS[shown]}
                onCancel=${cancel}
                data-state=${leaving ? "closing" : undefined}
                inert=${leaving}
                ref=${list}
            >
                ${children}
            </div>`
        );
    };
}
