// One assistant mode turn (`docs/design/assistant-turns.md`): ask PiP once for each request id (`POST /api/pip/ask`),
// then follow that turn by long poll (`GET /api/pip/turns/:turn`). The server says what the turn is; this only keeps
// its rows and polls again. Imports only `api-client.js`, so Node tests drive it with a fake `fetch`.
import { api } from "./api-client.js";

/** A turn in one of these states changes no more. */
export const TERMINAL = new Set(["done", "stopped", "failed"]);

/** Longer than the server's 25 s hold: a poll that hears nothing by then is on a dead socket (a phone slept). */
const POLL_TIMEOUT_MS = 35_000;
/** Waits before the next try after a failed poll. */
const BACKOFF_MS = [500, 1000, 2000, 5000];
/** Answers that no try changes: signed out, not allowed, or no such turn. */
const FINAL_STATUS = new Set([401, 403, 404]);

/** A new request id: kept with the words, so a Retry of the same words is the same request. */
export function newRequestId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Ask PiP: the turn's first snapshot. The same `requestId` again gives the same turn. */
export function askTurn(text, requestId) {
    return api("pip/ask", { text, requestId });
}

const pageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/**
 * Follow a turn from its first snapshot until it is terminal: `onSnapshot` gets each new one, its rows whole (they only
 * grow). `onStop` gets the error that ends it early (401, 403, 404). At most one poll is open at a time, and each gives
 * up after `timeoutMs`. Returns a handle whose `close` stops it, and `poll` to poll again at once. Its page listeners
 * go when it ends, by itself or by `close`.
 */
export function followTurn(
    first,
    onSnapshot,
    { onStop = () => {}, visible = pageVisible, timeoutMs = POLL_TIMEOUT_MS } = {},
) {
    let rows = [...first.rows];
    let v = first.v;
    let state = first.state;
    let closed = false;
    /** The poll open now: how to abort it, and whether `poll` asked for a new one (then its end is no failure). */
    let attempt = null;
    let failures = 0;
    let wake = null;

    const pause = (ms) =>
        new Promise((resolve) => {
            const timer = setTimeout(done, ms);

            function done() {
                clearTimeout(timer);
                wake = null;
                resolve();
            }

            wake = done;
        });

    const poll = () => {
        failures = 0;

        if (attempt !== null) {
            attempt.restarted = true;
            attempt.controller.abort();
        }

        wake?.();
    };

    // Back from sleep, a network change, or a change of visibility (the server counts visible polls): poll again now.
    let listening = typeof document !== "undefined" && typeof addEventListener === "function";

    if (listening) {
        document.addEventListener("visibilitychange", poll);
        addEventListener("online", poll);
    }

    const detach = () => {
        if (listening) {
            listening = false;
            document.removeEventListener("visibilitychange", poll);
            removeEventListener("online", poll);
        }
    };

    const once = async () => {
        const have = rows.length;
        const ask = { controller: new AbortController(), restarted: false };
        const timeout = setTimeout(() => ask.controller.abort(), timeoutMs);

        attempt = ask;

        try {
            const snapshot = await api(
                `pip/turns/${first.turn}?have=${have}&v=${encodeURIComponent(v)}&visible=${visible() ? 1 : 0}`,
                undefined,
                { signal: ask.controller.signal },
            );

            if (closed) {
                return;
            }

            failures = 0;

            // Rows past what this had: the server's count is lower only for a turn read late, which keeps them.
            if (snapshot.count >= have) {
                rows = [...rows.slice(0, have), ...snapshot.rows];
            }

            v = snapshot.v;
            state = snapshot.state;
            onSnapshot({ ...snapshot, rows });
        } catch (error) {
            if (closed || ask.restarted) {
                return;
            }

            if (FINAL_STATUS.has(error?.status)) {
                closed = true;
                onStop(error);

                return;
            }

            await pause(BACKOFF_MS[Math.min(failures++, BACKOFF_MS.length - 1)]);
        } finally {
            clearTimeout(timeout);

            if (attempt === ask) {
                attempt = null;
            }
        }
    };

    const follow = async () => {
        try {
            while (!closed && !TERMINAL.has(state)) {
                await once();
            }
        } finally {
            // Over (the turn ended, it was stopped, or closed): nothing more to poll for.
            detach();
        }
    };

    void follow();

    return {
        poll,
        close() {
            closed = true;
            attempt?.controller.abort();
            wake?.();
            detach();
        },
    };
}
