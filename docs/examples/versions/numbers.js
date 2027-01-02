// This reader knows only Shelf 2. The person chose both a number and a session.
/** @typedef {{ id: number; title: string; key: number }} Row */
/** @typedef {{ read(): { edition: string; rows: Row[] }; pin(key: number | null, id: number): boolean }} Methods */
/** @typedef {{ row: Row; refresh: () => import("pi-pocket").ServiceResolution<Methods> }} Choice */

/** @param {Row[]} rows @param {Row} chosen */
function matches(rows, { id, key }) {
    const [row, another] = rows.filter((r) => r.id === id || r.key === key);

    return row?.id === id && row.key === key && !another;
}

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    if (typeof pocket.resolveService !== "function") {
        return;
    }

    const { h } = pocket;
    const list = pocket.use("core:session-list");
    /** @type {typeof pocket.resolveService<"shelf", 2, Methods>} */
    const resolve = pocket.resolveService;

    pocket.panel({
        id: "notes",
        title: "Numbered notes",
        draftVersion: "1",
        component() {
            const [choice, choose] = pocket.useState(/** @type {Choice | null} */ (null));
            const [notice, say] = pocket.useState("");
            const [, draw] = pocket.useState(0);

            pocket.useLayoutEffect(() => list.subscribe(() => draw((n) => n + 1)), []);

            const shelf = resolve("shelf", 2, { read: true, pin: true });
            const data = shelf.status === "ready" ? shelf.service.read() : null;
            const pins = list
                .get()
                .sessions.filter((row) => row.pinned)
                .map((row) => row.title);

            // Once this reader has seen a changed assignment, moving it back cannot revive a choice.
            const moved = pocket.useRef(/** @type {Choice | null} */ (null));

            pocket.useLayoutEffect(() => {
                if (choice && data && !matches(data.rows, choice.row)) {
                    moved.current = choice;
                }
            }, [choice, data]);

            function confirm() {
                if (!choice) {
                    return;
                }

                const { id, key, title } = choice.row;
                const now = choice.refresh();

                choose(null);

                if (
                    now.status === "ready" &&
                    moved.current !== choice &&
                    matches(now.service.read().rows, choice.row) &&
                    now.service.pin(key, id)
                ) {
                    say("Pinned.");
                } else {
                    say(`Cannot confirm ${key} for ${title}. Pick again.`);
                }
            }

            return h(
                "section",
                { "aria-label": "Numbers" },
                h("input", { "aria-label": "Numbered note", placeholder: "Note" }),
                h(
                    "h3",
                    {},
                    data?.edition ??
                        (shelf.status === "incompatible" ? "Needs Shelf v2" : "Shelf unavailable"),
                ),
                h("div", { role: "status" }, notice),
                shelf.status === "ready" &&
                    (choice
                        ? h(
                              "button",
                              { class: "button", onClick: confirm },
                              `Pin ${choice.row.title}`,
                          )
                        : data?.rows
                              .toSorted((a, b) => a.key - b.key)
                              .map((row) =>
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
                                      `${row.key}. ${row.title}`,
                                  ),
                              )),
                h("output", {}, pins.length ? `Pinned: ${pins.join(", ")}` : "No pins"),
            );
        },
    });
    pocket.launcher({ id: "notes", label: "Numbered notes", panel: "notes" });
}
