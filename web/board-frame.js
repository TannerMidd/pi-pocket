// The frame of a board in the conversation's place. Back, Esc and the focus are the app's, whoever draws the inside, so
// each board has a way out. A question before something stops or goes is the app's too (`useQuestion`).
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { control } from "./control-view.js";
import { Confirm } from "./model-confirm.js";
import { store } from "./store.js";
import { html, Icon, usePresence } from "./ui.js";

/** Only the host can create a button with the session-specific meaning and request. */
export function stopPart(parts, flow, id, title, expanded, ask) {
    const custom = control(
        flow,
        { Label: "Stop" },
        {
            active: expanded,
            optional: { Icon: html`<${Icon} name="stop" size=${13} />` },
        },
    );

    if (custom) {
        parts[`stop:${id}`] = () => html`<button
            type="button"
            class=${flow === "team" ? "agent-stop" : "rb-stop"}
            aria-label=${title}
            aria-expanded=${expanded}
            ...${custom.props}
            onClick=${() => ask(id)}
        >${custom.body}</button>`;
    }
}

/** Close the board: back to the conversation, or the home screen, it took the place of. */
export const closeBoard = () => store.set({ board: false, boardAgents: null });

/** Whether nothing lies over the board: its keys are its own. */
export const boardActive = () => !store.state.sheet && !store.state.launcher;

/** Re-render when a media query starts or stops matching. */
export function useMatches(query) {
    const [matches, setMatches] = useState(query.matches);

    useEffect(() => {
        const change = () => setMatches(query.matches);

        query.addEventListener("change", change);

        return () => query.removeEventListener("change", change);
    }, []);

    return matches;
}

/** The boards go to one column below this width, as sheets come up from the bottom. */
export const PHONE = matchMedia("(max-width: 699px)");

/** The boards take the keys from their opener and return them on close, not on navigation. */
function useBoardFocus(box) {
    useLayoutEffect(() => {
        const board = box.current;
        const opener = document.activeElement;
        const from = store.state.conversationId;

        if (!boardActive()) {
            return;
        }

        board.focus({ preventScroll: true });

        return () => {
            if (
                store.state.conversationId === from &&
                board.contains(document.activeElement) &&
                opener instanceof HTMLButtonElement &&
                opener.isConnected
            ) {
                opener.focus({ preventScroll: true });
            }
        };
    }, []);
}

/** `part` is its name for themes, `box` a ref of the caller's. */
export function BoardFrame({ part, look = "", label, phone, box, children }) {
    useBack(true, closeBoard);

    // A cached board can take focus before passive effects run. Listen for Esc as soon as it does.
    // A view on `document` or something over the board still gets first refusal.
    useLayoutEffect(() => {
        const keys = (event) => {
            if (!event.defaultPrevented && boardActive() && event.key === "Escape") {
                event.preventDefault();
                closeBoard();
            }
        };

        addEventListener("keydown", keys);

        return () => removeEventListener("keydown", keys);
    }, []);
    useBoardFocus(box);

    return html`<section
        class=${`board ${look} ${phone ? "phone" : ""}`}
        data-part=${part}
        ref=${box}
        tabindex="-1"
        aria-label=${label}
    >
        ${children}
    </section>`;
}

/**
 * One question at a time before something stops or goes. `ask(about, question)` opens it, or closes the same one again:
 * `about` is what a view gets of it (`asking`), and `question` has what the app says and does. A view says where it
 * stands with `Place`, and closes it by taking that away; one that gives it no place still gets the question, from
 * `rescue`. `stands` says whether what it asks about is still there.
 */
export function useQuestion(draw = drawConfirm) {
    const [open, setOpen] = useState(null);
    const [lost, setLost] = useState(false);
    const [, again] = useReducer((count) => count + 1, 0);
    const places = useRef(0);
    const here = open !== null && open.stands() ? open : null;
    const [shown, leaving] = usePresence(here, 120);
    const drawn = useRef(null);
    const close = () => setOpen(null);

    drawn.current = shown && (() => draw(shown, !leaving, close));

    const Place = useMemo(
        () =>
            function QuestionPlace() {
                useLayoutEffect(() => {
                    places.current++;
                    again();

                    return () => {
                        places.current--;
                        // Its row went, or the person looks at something else: nobody reads the question any more.
                        queueMicrotask(() => places.current === 0 && setOpen(null));
                    };
                }, []);

                return drawn.current?.() ?? null;
            },
        [],
    );

    // One function for good: a new one would be another component to who draws it, and mount the question again.
    const place = useMemo(() => () => html`<${Place} />`, []);

    useLayoutEffect(() => {
        setLost(here !== null && places.current === 0);
    });
    // What it asked about went by itself: a later one of the same name must not find it open.
    useEffect(() => {
        if (open !== null && here === null) {
            setOpen(null);
        }
    });

    return {
        asking: shown && Object.freeze({ ...shown.about, closing: leaving }),
        ask(about, question) {
            setOpen(here?.key === question.key ? null : { ...question, about });
        },
        close,
        Place: place,
        rescue: lost && drawn.current?.(),
    };
}

/** `run` answers whether it is done: the question stays to try again when it is not. */
const drawConfirm = ({ key, title, text, yes, run }, open, close) =>
    html`<${Confirm}
        key=${key}
        open=${open}
        title=${title}
        text=${text}
        yes=${yes}
        onYes=${async () => (await run()) && close()}
        onNo=${close}
    />`;
