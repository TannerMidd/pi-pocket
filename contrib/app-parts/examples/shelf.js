// Shelf: list sessions and pin one by its session id.
/** @typedef {{ id: number; title: string }} Row */
/** @typedef {{ api: 1; read(): { title: string; rows: Row[] }; pin(id: number): void }} Shelf */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const list = pocket.use("core:session-list");
    /** @type {Shelf} */
    const shelf = {
        api: 1,
        read() {
            const rows = list.get().sessions.map(({ id, title }) => ({ id, title }));

            return { title: "Reading shelf", rows };
        },
        pin: (id) => list.pin(id, true),
    };

    pocket.provide(Object.freeze(shelf));
}
