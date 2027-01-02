// Shelf, version 2. Rows are in title order and numbered, and `pin` takes that number, not a session id.
// Version 1 took a session id. The author keeps that promise here by hand, for readers that know only version 1.
/** @typedef {{ id: number; title: string }} Row */
/** @typedef {Row & { key: number }} KeyRow */
/** @typedef {{ api: 1; read(): { title: string; rows: Row[] }; pin(id: number): void }} ShelfV1 */
/** @typedef {{ api: 2; read(): { title: string; rows: KeyRow[] }; pin(key: number): void }} ShelfV2 */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const list = pocket.use("core:session-list");
    const sessions = () => list.get().sessions.map(({ id, title }) => ({ id, title }));
    /** @type {ShelfV2} */
    const v2 = Object.freeze({
        api: 2,
        read() {
            const rows = sessions()
                .sort((a, b) => a.title.localeCompare(b.title))
                .map((row, index) => ({ ...row, key: index + 1 }));

            return { title: "Numbered shelf", rows };
        },
        pin(key) {
            const row = v2.read().rows.find((item) => item.key === key);

            if (!row) {
                throw new RangeError(`No session has the key ${key}`);
            }

            list.pin(row.id, true);
        },
    });
    /** @type {ShelfV1} */
    const v1 = {
        api: 1,
        // As version 1 gave it: every session, in the order of the session list.
        read: () => ({ title: "Reading shelf", rows: sessions() }),
        pin(id) {
            // Keys move when a title changes. Find the session's key now, in the same turn as the pin.
            const [row, another] = v2.read().rows.filter((item) => item.id === id);

            if (row && !another) {
                v2.pin(row.key);
            } else {
                // Version 1 gives no answer, and its readers know no error of this. So Shelf tells the person.
                pocket.notify("warning", "Shelf cannot find that session now. Nothing was pinned.");
            }
        },
    };

    pocket.provide(Object.freeze({ ...v1, v2 }));
}
