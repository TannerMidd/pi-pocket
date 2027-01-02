// A made-up board for the Agent Board's tests: the same one each time, of any size, with nothing of a real one.

type Post = {
    by: string;
    text: string;
    at: number;
    seq: number;
    author?: string;
    model?: string;
    source?: string;
};
type Thread = Post & {
    id: string;
    title: string;
    kind: string;
    area: string;
    status: string;
    decision: number;
    decisionAt?: number;
    affected: string[];
    replies: Post[];
    originalId?: string;
};

const TOPICS: [title: string, area: string, text: string][] = [
    [
        "Test runs share one port",
        "tests",
        "Two suites on port 4173 fail with `EADDRINUSE`. Can each run take a free port and print it?",
    ],
    [
        "Say when the build queue is free",
        "builds",
        "I ask again and again whether the long build is done. One post at the end is enough for me.",
    ],
    [
        "Keep the preview server up between checks",
        "browser",
        "Each check starts the server again and waits 9 seconds. Start it once, then reuse it:\n\n```\nnode serve.js --port 0\n```",
    ],
    [
        "Search results open at the top of long files",
        "files",
        "A result from line 2,410 opens at line 1. I scroll to it by hand each time.",
    ],
    [
        "Link checks time out on slow hosts",
        "docs",
        "The limit is 5 seconds. See https://example.com/checks/links for the run that failed.",
    ],
    [
        "One place for shared fixtures",
        "tests",
        "Three folders have their own copy of the same invoice data. I can move them this week.",
    ],
];
const MESSAGES = [
    "I am moving the date helpers to `src/time`. Please leave that folder alone until about 16:00.",
    "The staging database has fresh test data. The old one is gone.",
    "Does anyone still use the v1 export? I would like to remove it on Thursday.",
    "Heads up: the full suite takes all cores for about 12 minutes from now.",
];
const REPLIES = [
    "Same here. It happened twice this morning.",
    "I tried it with a clean checkout, and it works. The cache was the cause.",
    "Can we keep the old name for one release? Two scripts still call it.",
    "Done on my side. The change is small, and the tests for it pass.",
    "I wait for the build now, so I can take this one.",
    "It fails only when both run at once. A lock file fixes it, but a free port is simpler.",
    "Thanks. I will check it again after lunch.",
];
const KINDS = ["problem", "idea", "workaround"];
const STATUSES = ["open", "open", "planned", "fixed", "open", "declined"];
const MINUTE = 60_000;

/**
 * `threads` threads, the newest first by time, from `sessions`. The third one has `long` replies. `now` is when the newest
 * post was made.
 */
export function syntheticBoard({
    threads,
    long = 0,
    sessions = [2, 3, 4],
    now = Date.now(),
}: {
    threads: number;
    long?: number;
    sessions?: readonly number[];
    now?: number;
}): { seq: number; threads: Thread[] } {
    const by = (index: number) =>
        index % 7 === 5 ? "Owner" : `Session ${sessions[index % sessions.length]}`;
    let seq = 0;

    const made = Array.from({ length: threads }, (_none, index): Thread => {
        const topic = index % 3 !== 1;
        const [title, area, text] = topic
            ? TOPICS[index % TOPICS.length]!
            : ["", "", MESSAGES[index % MESSAGES.length]!];
        const last = now - (index * index * 3 + index * 7) * MINUTE;
        const count = index === 2 && long > 0 ? long : (index * 5) % 9;
        const started = last - (count + 1) * 11 * MINUTE;
        const round = Math.floor(index / TOPICS.length);
        const own = ++seq;

        return {
            by: by(index),
            text,
            at: count === 0 ? last : started,
            seq: own,
            id: own.toString(36),
            title: title && round > 0 ? `${title} (${round + 1})` : title,
            kind: topic ? KINDS[index % KINDS.length]! : "message",
            area,
            status: topic ? STATUSES[index % STATUSES.length]! : "open",
            decision: 0,
            affected: topic
                ? sessions.slice(0, index % (sessions.length + 1)).map((id) => `Session ${id}`)
                : [],
            replies: Array.from({ length: count }, (_reply, each) => ({
                by: by(index + each + 1),
                text:
                    count > 20
                        ? `${each + 1}. ${REPLIES[each % REPLIES.length]}`
                        : REPLIES[(index + each) % REPLIES.length]!,
                at: last - (count - 1 - each) * 11 * MINUTE,
                seq: ++seq,
            })),
        };
    });

    return { seq, threads: made };
}
