// Reading notes. Only the public v1 promise of Shelf is known here, not its implementation.
import { defineApp } from "./app-parts.js";
import { peer, PeerUnavailableError } from "./peer.js";

/** @typedef {{ id: number; title: string }} Row */
/** @typedef {{ read(): { title: string; rows: Row[] }; pin(id: number): void }} Methods */
/** @typedef {{ module: "shelf"; api: 1; methods: Methods }} Shelf */
/** @typedef {{ row: Row; pin: Methods["pin"] }} Choice */
/** @typedef {{
 *   module: "reading"; views: "bookmark-v1";
 *   model: { rows: Row[]; selected: Row | null };
 *   actions: { select(row: Row | null): void; confirm(): void };
 * }} Reading */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { h } = pocket;
    const list = pocket.use("core:session-list");
    /** @type {typeof peer<Shelf>} */
    const lookup = peer;
    /** @type {typeof defineApp<Reading>} */
    const define = defineApp;
    const { App, views } = define(pocket, {
        title: "Reading notes",
        views: {
            "bookmark-v1": {
                title: "Bookmark",
                component({ model: { rows, selected }, actions }) {
                    if (selected) {
                        return [
                            h(
                                "button",
                                { class: "button", onClick: actions.confirm },
                                `Pin ${selected.title}`,
                            ),
                            h(
                                "button",
                                { class: "button", onClick: () => actions.select(null) },
                                "Cancel",
                            ),
                        ];
                    }

                    return rows.map((row) =>
                        h(
                            "button",
                            {
                                class: "button",
                                key: row.id,
                                onClick: () => actions.select(row),
                            },
                            row.title,
                        ),
                    );
                },
            },
        },
    });

    pocket.page({
        id: "notes",
        title: "Reading notes",
        component() {
            const [, redraw] = pocket.useState(0);
            const refresh = () => redraw((n) => n + 1);
            const [choice, choose] = pocket.useState(/** @type {Choice | null} */ (null));
            const [notice, say] = pocket.useState("");

            pocket.useLayoutEffect(() => pocket.onService("shelf", refresh), []);
            pocket.useLayoutEffect(() => list.subscribe(refresh), []);

            const shelf = lookup(pocket, "shelf", 1, { read: true, pin: true });
            const data = shelf?.read();
            const pins = list
                .get()
                .sessions.filter((row) => row.pinned)
                .map((row) => row.title);

            function confirm() {
                if (!choice) {
                    return;
                }

                try {
                    // The pin belongs to the list the person picked from, not a newly loaded one.
                    choice.pin(choice.row.id);
                } catch (error) {
                    if (!(error instanceof PeerUnavailableError)) {
                        throw error;
                    }

                    say("Shelf changed. Pick again.");
                    refresh();
                }

                choose(null);
            }

            return h(
                "section",
                { "aria-label": "Reading" },
                h("input", { "aria-label": "Note", placeholder: "Reading note" }),
                h(
                    "h3",
                    {},
                    data?.title ?? (pocket.use("shelf") ? "Needs Shelf v1" : "Shelf unavailable"),
                ),
                h("div", { role: "status" }, notice),
                h(
                    App,
                    {
                        target: choice?.row.id ?? null,
                        model: { rows: data?.rows ?? [], selected: choice?.row ?? null },
                        actions: {
                            select(row) {
                                choose(
                                    row && shelf && data?.rows.includes(row)
                                        ? { row, pin: shelf.pin }
                                        : null,
                                );
                                say("");
                            },
                            confirm,
                        },
                    },
                    data && h(views["bookmark-v1"], {}),
                ),
                h("output", {}, pins.length ? `Pinned: ${pins.join(", ")}` : "No pins"),
            );
        },
    });
    pocket.launcher({ id: "notes", label: "Reading notes", page: "notes" });
}
