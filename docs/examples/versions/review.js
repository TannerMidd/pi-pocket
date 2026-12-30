// The start page and one public filter. Neither an id nor a search string goes in the address.
/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { h } = pocket;
    const pending = "review/pending";

    pocket.page({
        id: "index",
        title: "Review desk",
        address: true,
        commandPieces: [pending],
        component({ piece }) {
            const waiting = piece === pending;
            const { sessions } = pocket.use("core:session-list").get();
            const rows = waiting ? sessions.filter((row) => row.needsYou) : sessions;

            return h(
                "section",
                { id: waiting ? "review-pending" : "review-all" },
                h("h2", {}, waiting ? "Needs me" : "All sessions"),
                h(
                    "button",
                    {
                        class: "button",
                        onClick: () => pocket.openPage("index", { piece: waiting ? "" : pending }),
                    },
                    waiting ? "Show all sessions" : "Show only sessions that need me",
                ),
                rows.length === 0 && h("p", { class: "muted" }, "No sessions here."),
                rows.map((row) =>
                    h(
                        "button",
                        {
                            key: row.id,
                            class: "button",
                            onClick: () => pocket.openConversation(row.id),
                        },
                        row.title,
                    ),
                ),
            );
        },
    });
    pocket.launcher({ id: "review", label: "Review desk", page: "index" });
}
