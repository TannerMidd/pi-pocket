// Follow the active destination and keep the selected numbered session in view.
export function indicators(pocket) {
    const {
        html,
        Icon,
        Slide,
        useEffect,
        useLayoutEffect,
        useRef,
        useState,
        useScrollMore,
        useSlide,
    } = pocket;

    // The second letter in lower case, in the sans face, so that "IO" does not read as 10.
    function tileMark(title) {
        const words = String(title)
            .trim()
            .split(/[\s\-_.]+/)
            .filter(Boolean);
        const word = words[0] ?? "?";
        const [first = "?", second = ""] = (
            word[0] + (words[1]?.[0] ?? word[1] ?? "")
        ).toUpperCase();

        return first + second.toLowerCase();
    }

    /** The folded sidebar's sessions, numbered like Waybar's workspaces. */
    function RailTiles({ model, actions }) {
        const { activeId: conversationId, shortcuts: order } = model;
        const items = useRef(null);
        // The tiles are as tall as each other: the open session's place in the order says where its marker goes.
        const at = order.findIndex((session) => session.id === conversationId);
        const indicator = useSlide(items, ".ws.active", "y", at);
        const more = useScrollMore();
        // One ref for both: the marker's slide reads the element, and the fades follow its scrolling.
        const [ref] = useState(() => (element) => {
            items.current = element;
            more(element);
        });
        const [hidden, setHidden] = useState({ up: 0, down: 0 });
        const [count] = useState(() => () => {
            const box = items.current?.getBoundingClientRect();
            let up = 0;
            let down = 0;

            for (const tile of items.current?.querySelectorAll(".ws") ?? []) {
                const rect = tile.getBoundingClientRect();

                if (rect.top < box.top - 1) {
                    up++;
                } else if (rect.bottom > box.bottom + 1) {
                    down++;
                }
            }

            setHidden((was) => (was.up === up && was.down === down ? was : { up, down }));
        });

        useLayoutEffect(() => {
            const box = items.current;
            const sizes = new ResizeObserver(() => {
                // The counters cover the edges. Keep the selected number between them on short rails.
                const tile = box.querySelector(".ws.active");

                if (tile && box.scrollHeight > box.clientHeight) {
                    const top = tile.offsetTop - box.scrollTop;

                    if (top < 21 || top + tile.offsetHeight > box.clientHeight - 21) {
                        box.scrollTop = tile.offsetTop - (box.clientHeight - tile.offsetHeight) / 2;
                    }
                }

                count();
            });

            sizes.observe(box);
            box.addEventListener("scroll", count, { passive: true });

            return () => {
                sizes.disconnect();
                box.removeEventListener("scroll", count);
            };
        }, [at]);

        useEffect(count, [order.length]);

        const scroll = (dir) =>
            items.current?.scrollBy({
                top: dir * Math.max(36, items.current.clientHeight - 72),
                behavior: model.reducedMotion ? "auto" : "smooth",
            });

        const counter = (dir, n) => {
            const where = dir < 0 ? "above" : "below";
            const label = `${n} more ${n === 1 ? "session" : "sessions"} ${where}`;

            return html`<button
                type="button"
                class=${`rail-more ${where}`}
                tabindex="-1"
                title=${label}
                aria-label=${label}
                onClick=${() => scroll(dir)}
            >
                +${n}
            </button>`;
        };

        return html`<div class="rail-tiles" style=${`--tiles:${order.length}`}>
            <div class="rail-items" ref=${ref}>
                <${Slide} box=${indicator} />
                ${order.map((session, index) => {
                    const title = session.title ?? "New session";
                    const state = session.waiting
                        ? ", waiting"
                        : session.busy
                          ? ", working"
                          : session.failed
                            ? ", failed"
                            : session.background
                              ? ", running commands in the background"
                              : "";

                    return html`<button
                        key=${session.id}
                        class=${`ws ${session.id === conversationId ? "active" : ""} ${session.busy ? "busy" : ""} ${session.waiting ? "waiting" : ""} ${session.failed ? "failed" : ""} ${session.background ? "has-background" : ""}`}
                        style=${`--i:${index}`}
                        title=${`${title}${session.failed ? " (failed)" : ""}${index < 9 ? ` (Alt+${index + 1})` : ""}`}
                        aria-label=${`${title}${state}`}
                        aria-current=${session.id === conversationId ? "page" : undefined}
                        onClick=${() => actions.session(session.id)}
                    >
                        ${index < 9 ? index + 1 : html`<span class="ws-mark">${tileMark(title)}</span>`}
                        ${
                            session.failed &&
                            html`<${Icon} class="ws-failed" name="close" size=${9} stroke=${2.4} />`
                        }
                        ${
                            session.unread &&
                            session.id !== conversationId &&
                            html`<span class="unread-dot"></span>`
                        }
                    </button>`;
                })}
            </div>
            ${hidden.up > 0 && counter(-1, hidden.up)} ${hidden.down > 0 && counter(1, hidden.down)}
        </div>`;
    }

    /** The edge follows the selected destination, not the pinned shortcuts in their own scroller. */
    function RailEdge({ rail, mobile, at }) {
        const box = useSlide(rail, "[data-nav].on", mobile ? "x" : "y", at);

        if (!box) {
            return null;
        }

        return html`<span
            class=${`rail-edge ${box.instant ? "instant" : ""}`}
            aria-hidden="true"
            style=${`--center:${box.at + box.size / 2}px;--place-length:${box.size}px`}
        ></span>`;
    }

    return { RailTiles, RailEdge };
}
