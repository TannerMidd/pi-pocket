// A session menu for clearing a list. Archive goes on to the next session that wants you, and a new session gets a pin.
// Every other row of the app stays, below these 2. The app does what a row says: this only names it, as data. The open
// chat's title, the launcher and `/new` then do the same.
export const pocketApi = 2;

export function rows({ stock, session, openSessionId, attentionCandidates }) {
    // Only the session that is open leaves a place to fill.
    const next =
        session.id === openSessionId &&
        (attentionCandidates.find((each) => each.waiting) ?? attentionCandidates[0]);
    const first = ["archive", "new-here"];

    return [
        {
            title: "Next",
            items: [
                // The app leaves a row out where this person or session cannot use it.
                {
                    intent: "archive",
                    ...(next && {
                        label: "Archive, then next",
                        after: { open: { sessionId: next.id } },
                    }),
                },
                { intent: "new-here", after: { pin: "top", open: "created" } },
            ],
        },
        ...stock.map(({ title, items }) => ({
            title,
            items: items.filter((each) => !first.includes(each.intent)),
        })),
    ];
}

export default function setup(pocket) {
    pocket.contribute("screen:core:sheet:session", {
        id: "next",
        title: "Archive, then next",
        behavior: rows,
    });
}
