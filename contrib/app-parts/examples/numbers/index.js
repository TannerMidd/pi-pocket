// Numbered notes: a new reader, written for version 2 of Shelf. It knows nothing of version 1.
import { peer, PeerUnavailableError } from "./peer.js";

/** @typedef {{ id: number; title: string; key: number }} Row */
/** @typedef {{ read(): { title: string; rows: Row[] }; pin(key: number): void }} Methods */
/** @typedef {{ module: "shelf"; api: 2; methods: Methods }} Shelf */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { h } = pocket;
    const list = pocket.use("core:session-list");
    /** @type {typeof peer<Shelf>} */
    const lookup = peer;
    // Version 2 is at `v2` of the service. `peer` checks what is there, also at each call.
    const place = { use: () => /** @type {any} */ (pocket.use("shelf"))?.v2 };

    pocket.page({
        id: "notes",
        title: "Numbered notes",
        component() {
            const [, redraw] = pocket.useState(0);
            const refresh = () => redraw((n) => n + 1);
            const [choice, choose] = pocket.useState(
                /** @type {{ row: Row; shelf: Readonly<Methods> } | null} */ (null),
            );
            const [notice, say] = pocket.useState("");

            pocket.useLayoutEffect(() => pocket.onService("shelf", refresh), []);
            pocket.useLayoutEffect(() => list.subscribe(refresh), []);

            const shelf = lookup(place, "shelf", 2, { read: true, pin: true });
            const data = shelf?.read();
            const pins = list
                .get()
                .sessions.filter((row) => row.pinned)
                .map((row) => row.title);

            function confirm() {
                if (!choice) {
                    return;
                }

                const { row, shelf } = choice;

                choose(null);

                try {
                    // A key is only a place, and Shelf stays the same object when its rows move. So the session
                    // and the key that the person chose must still be one row, and the only one with either.
                    const [now, another] = shelf
                        .read()
                        .rows.filter((item) => item.id === row.id || item.key === row.key);

                    if (now?.id === row.id && now.key === row.key && !another) {
                        shelf.pin(row.key);
                    } else {
                        say(`${row.title} is not number ${row.key} now. Pick again.`);
                    }
                } catch (error) {
                    if (!(error instanceof PeerUnavailableError)) {
                        throw error;
                    }

                    say("Shelf changed. Pick again.");
                }
            }

            /** @param {string} label @param {() => void} onClick */
            const button = (label, onClick) =>
                h("button", { class: "button", key: label, onClick }, label);

            return h(
                "section",
                { "aria-label": "Numbers" },
                h("input", { "aria-label": "Numbered note", placeholder: "Note" }),
                h(
                    "h3",
                    {},
                    data?.title ?? (pocket.use("shelf") ? "Needs Shelf v2" : "Shelf unavailable"),
                ),
                h("div", { role: "status" }, notice),
                shelf &&
                    (choice
                        ? [
                              button(`Pin ${choice.row.title}`, confirm),
                              button("Cancel", () => choose(null)),
                          ]
                        : data?.rows.map((row) =>
                              button(`${row.key}. ${row.title}`, () => {
                                  choose({ row, shelf });
                                  say("");
                              }),
                          )),
                h("output", {}, pins.length ? `Pinned: ${pins.join(", ")}` : "No pins"),
            );
        },
    });
    pocket.launcher({ id: "notes", label: "Numbered notes", page: "notes" });
}
