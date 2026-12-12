// What Running now shows, asked for ahead of the board: the last answer, and the one on its way. Apart from the board,
// so the rail and its pins ask ahead without loading the board (which reads the session list's work counts).
import { api, store } from "./store.js";

/**
 * The last board this page got, and one asked for ahead: the board shows the last one at once while it asks again,
 * and a press on its button asks before the click lands.
 */
let lastBoard = null;
/** When `lastBoard` came. */
let lastAt = 0;
let ahead = null;
/**
 * Every ask for the board is numbered, and `lastBoard` keeps the answer to the newest one: a late answer to an older
 * one, from a board closed since or from the ask ahead, is dropped.
 */
let asks = 0;
let kept = 0;

export function keepBoard(ask, data) {
    if (ask > kept) {
        kept = ask;
        lastBoard = data;
        lastAt = Date.now();
    }
}

/** Ask for the board now, ahead of opening it (a pointer down on its button); the board takes this answer. */
export function prefetchRunning() {
    if (ahead === null) {
        const ask = ++asks;

        ahead = api("running/board")
            .then((data) => {
                keepBoard(ask, data);

                return data;
            })
            .finally(() => setTimeout(() => (ahead = null), 1000));
    }

    return ahead;
}

// Asked once the page is idle after it loads and someone is signed in, so the first press shows a board at once, not
// "Looking". Until then it waits, and tries again.
const idle = globalThis.requestIdleCallback ?? ((run) => setTimeout(run, 1000));

function warm(tries = 0) {
    idle(
        () => {
            if (store.state.me) {
                prefetchRunning().catch(() => undefined);
            } else if (tries < 30) {
                setTimeout(() => warm(tries + 1), 1000);
            }
        },
        { timeout: 5000 },
    );
}

warm();

/** The last board this page got, or null. */
export const lastRunningBoard = () => lastBoard;

/** When the last board came, or 0. */
export const lastRunningBoardAt = () => lastAt;

/** Ask for the board: the answer asked for ahead when `first` and one is on its way, else a new numbered ask. */
export function askBoard(first) {
    if (first && ahead !== null) {
        return { ask: undefined, answer: ahead };
    }

    const ask = ++asks;

    return { ask, answer: api("running/board") };
}
