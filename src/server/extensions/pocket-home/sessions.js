// What Home says of the sessions, apart from its UI.

/** How many are at work, wait, are pinned or at work, and need the person. `workOf(id)`: `core:home`'s `work`. */
export function countSessions(sessions, workOf) {
    const counts = { all: 0, working: 0, waiting: 0, pinnedOrWorking: 0, requests: 0, failures: 0 };

    for (const { id, archived, pinned, needsYou } of sessions) {
        if (archived) {
            continue;
        }

        const work = workOf(id);

        counts.all++;

        if (work?.state) {
            counts[work.state]++;
        }

        if (pinned || work?.active) {
            counts.pinnedOrWorking++;
        }

        if (needsYou === "ask") {
            counts.requests++;
        } else if (needsYou) {
            counts.failures++;
        }
    }

    return counts;
}

/** "12 · 2 working · 1 waiting". */
export const summaryOf = ({ all, working, waiting }) =>
    [String(all), working && `${working} working`, waiting && `${waiting} waiting`]
        .filter(Boolean)
        .join(" · ");

/** "1 waiting · 2 failed": what the sessions that need the person need. */
export const attentionOf = ({ requests, failures }) =>
    [requests && `${requests} waiting`, failures && `${failures} failed`]
        .filter(Boolean)
        .join(" · ");
