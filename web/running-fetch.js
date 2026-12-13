// Apart from the board, so the rail and its pins ask ahead without loading the board.
import { api, store } from "./store.js";

let lastBoard = null;
let lastAt = 0;
let ahead = null;
// A late answer to an older ask, from a board closed since or from the ask ahead, is dropped.
let asks = 0;
let kept = 0;

export function keepBoard(ask, data) {
    if (ask > kept) {
        kept = ask;
        lastBoard = data;
        lastAt = Date.now();
    }
}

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

export const lastRunningBoard = () => lastBoard;

export const lastRunningBoardAt = () => lastAt;

export function askBoard(first) {
    if (first && ahead !== null) {
        return { ask: undefined, answer: ahead };
    }

    const ask = ++asks;

    return { ask, answer: api("running/board") };
}
