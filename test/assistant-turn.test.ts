// The browser's side of an assistant mode turn (`web/assistant-turn.js`): one poll at a time, rows that only grow, tries
// again after a failure, stops for good on 401, 403, and 404 and once the turn ends, and a timeout for dead sockets.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { followTurn, newRequestId } from "../web/assistant-turn.js";

type Snapshot = {
    turn: number;
    state: string;
    rows: { id: number }[];
    count: number;
    v: string;
};

const realFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = realFetch;
});

const first: Snapshot = { turn: 5, state: "working", rows: [{ id: 1 }], count: 1, v: "a" };

/** A fake server: `answer` gives the answer to each poll, by its query. */
function serve(answer: (query: URLSearchParams, signal: AbortSignal) => Promise<Response>) {
    const polls: URLSearchParams[] = [];
    let open = 0;
    let most = 0;

    globalThis.fetch = (async (input: string, init: RequestInit) => {
        const url = new URL(input, "http://x");
        const signal = init.signal!;

        polls.push(url.searchParams);
        open++;
        most = Math.max(most, open);

        try {
            return await answer(url.searchParams, signal);
        } finally {
            open--;
        }
    }) as typeof fetch;

    return { polls, most: () => most };
}

const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
    });

const never = (signal: AbortSignal) =>
    new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
            const error = new Error("aborted");

            error.name = "AbortError";
            reject(error);
        });
    });

test("rows only grow, the poll says what it has and whether the page shows, and the end stops it", async () => {
    const answers: Snapshot[] = [
        { turn: 5, state: "working", rows: [{ id: 2 }], count: 2, v: "b" },
        // A late reader's count: lower than what the browser has, so it keeps its rows.
        { turn: 5, state: "working", rows: [], count: 1, v: "c" },
        { turn: 5, state: "done", rows: [{ id: 3 }], count: 3, v: "d" },
    ];
    const fake = serve(async () => json(answers.shift()));
    const seen: Snapshot[] = [];

    await new Promise<void>((resolve) => {
        followTurn(
            first,
            (snapshot: Snapshot) => {
                seen.push(snapshot);

                if (snapshot.state === "done") {
                    resolve();
                }
            },
            { visible: () => false },
        );
    });

    assert.deepEqual(
        fake.polls.map((query) => [query.get("have"), query.get("v"), query.get("visible")]),
        [
            ["1", "a", "0"],
            ["2", "b", "0"],
            ["2", "c", "0"],
        ],
    );
    assert.deepEqual(
        seen.map((snapshot) => snapshot.rows.map((row) => row.id)),
        [
            [1, 2],
            [1, 2],
            [1, 2, 3],
        ],
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.polls.length, 3, "no poll after the end");
    assert.equal(fake.most(), 1, "one poll at a time");
});

test("a failed poll is tried again; 401, 403, and 404 stop it", async () => {
    for (const status of [401, 403, 404]) {
        let calls = 0;

        serve(async () => {
            calls++;

            if (calls === 1) {
                throw new TypeError("Failed to fetch");
            }

            return json({ error: "gone" }, status);
        });

        const stopped = await new Promise<number | undefined>((resolve) => {
            followTurn(first, () => {}, { onStop: (error) => resolve(error.status) });
        });

        assert.equal(stopped, status);
        assert.equal(calls, 2, "one try again after the network failure, none after the stop");
    }
});

test("a poll that hears nothing gives up and polls again; poll() and close() take effect at once", async () => {
    let calls = 0;

    serve(async (_query, signal) => {
        calls++;

        return never(signal);
    });

    const follow = followTurn(first, () => {}, { timeoutMs: 30 });

    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.ok(calls >= 2, `polls after timeouts: ${calls}`);

    const before = calls;

    follow.poll();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(calls, before + 1, "poll() asks again at once");
    follow.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls, before + 1, "nothing after close()");
});

test("its page listeners go when the turn ends by itself, without close()", async () => {
    const page = globalThis as unknown as Record<string, unknown>;
    const doc = new EventTarget();
    const win = new EventTarget();
    const open = new Set<string>();

    const track =
        (target: EventTarget, name: string, add: boolean) =>
        (type: string, listener: EventListener) => {
            if (add) {
                open.add(`${name}:${type}`);
                target.addEventListener(type, listener);
            } else {
                open.delete(`${name}:${type}`);
                target.removeEventListener(type, listener);
            }
        };

    page.document = {
        visibilityState: "visible",
        addEventListener: track(doc, "document", true),
        removeEventListener: track(doc, "document", false),
    };
    page.addEventListener = track(win, "window", true);
    page.removeEventListener = track(win, "window", false);

    try {
        serve(async () => json({ turn: 5, state: "done", rows: [{ id: 2 }], count: 2, v: "z" }));
        await new Promise<void>((resolve) => {
            followTurn(first, (snapshot: Snapshot) => snapshot.state === "done" && resolve());
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual([...open], []);
    } finally {
        delete page.document;
        delete page.addEventListener;
        delete page.removeEventListener;
    }
});

test("poll() asked as a poll answered still waits before the next try after a failure", async () => {
    const times: number[] = [];
    let follow: ReturnType<typeof followTurn> | undefined;

    serve(async () => {
        times.push(Date.now());

        if (times.length === 2) {
            // Asked to poll again just as this poll's answer comes: it is answered all the same.
            follow?.poll();

            return json({ turn: 5, state: "working", rows: [], count: 1, v: "b" });
        }

        if (times.length === 3) {
            throw new TypeError("Failed to fetch");
        }

        return json({
            turn: 5,
            state: times.length >= 4 ? "done" : "working",
            rows: [],
            count: 1,
            v: "c",
        });
    });
    await new Promise<void>((resolve) => {
        follow = followTurn(first, (snapshot: Snapshot) => snapshot.state === "done" && resolve());
    });
    assert.ok(times[3]! - times[2]! >= 400, `waited ${times[3]! - times[2]!} ms after the failure`);
});

test("request ids are new each time and fit the server's pattern", () => {
    const ids = new Set(Array.from({ length: 100 }, () => newRequestId()));

    assert.equal(ids.size, 100);

    for (const id of ids) {
        assert.match(id, /^[A-Za-z0-9_-]{8,60}$/);
    }
});
