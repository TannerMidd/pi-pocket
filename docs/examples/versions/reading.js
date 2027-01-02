// Reading knows only Shelf 1. A pending choice keeps a row and a lookup, not a method.
/** @typedef {{ id: number; title: string }} Row */
/** @typedef {{ read(): { edition: string; rows: Row[] }; pin(id: number): boolean }} Methods */
/** @typedef {{ row: Row; refresh: () => import("pi-pocket").ServiceResolution<Methods> }} Choice */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    if (typeof pocket.resolveService !== "function") {
        return;
    }

    const { h } = pocket;
    const list = pocket.use("core:session-list");
    /** @type {typeof pocket.resolveService<"shelf", 1, Methods>} */
    const resolve = pocket.resolveService;

    pocket.panel({
        id: "notes",
        title: "Reading notes",
        draftVersion: "1",
        component() {
            const [choice, choose] = pocket.useState(/** @type {Choice | null} */ (null));
            const [notice, say] = pocket.useState("");
            const [, draw] = pocket.useState(0);

            pocket.useLayoutEffect(() => list.subscribe(() => draw((n) => n + 1)), []);

            const shelf = resolve("shelf", 1, { read: true, pin: true });
            const data = shelf.status === "ready" ? shelf.service.read() : null;
            const pins = list
                .get()
                .sessions.filter((row) => row.pinned)
                .map((row) => row.title);

            function confirm() {
                if (!choice) {
                    return;
                }

                const { id } = choice.row;
                const now = choice.refresh();

                choose(null);

                if (
                    now.status === "ready" &&
                    now.service.read().rows.filter((row) => row.id === id).length === 1 &&
                    now.service.pin(id)
                ) {
                    say("Pinned.");
                } else {
                    say("Cannot pin that session now. Pick again.");
                }
            }

            return h(
                "section",
                { "aria-label": "Reading" },
                h("input", { "aria-label": "Reading note", placeholder: "Note" }),
                h(
                    "h3",
                    {},
                    data?.edition ??
                        (shelf.status === "incompatible" ? "Needs Shelf v1" : "Shelf unavailable"),
                ),
                h("div", { role: "status" }, notice),
                shelf.status === "ready" &&
                    (choice
                        ? h(
                              "button",
                              { class: "button", onClick: confirm },
                              `Pin ${choice.row.title}`,
                          )
                        : data?.rows.map((row) =>
                              h(
                                  "button",
                                  {
                                      key: row.id,
                                      class: "button",
                                      onClick: () => {
                                          choose({ row, refresh: shelf.refresh });
                                          say("");
                                      },
                                  },
                                  row.title,
                              ),
                          )),
                h("output", {}, pins.length ? `Pinned: ${pins.join(", ")}` : "No pins"),
            );
        },
    });
    pocket.launcher({ id: "notes", label: "Reading notes", panel: "notes" });
}
