// A compatible revision: order by activity and include a date for new clients.
/** @typedef {{ id: number; title: string; at: number }} Recent */
/** @typedef {{ api: 1; read(): { title: string; rows: Recent[] }; pin(id: number): void }} Shelf */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const sessions = pocket.use("core:session-list");
    /** @type {Shelf} */
    const service = {
        api: 1,
        read() {
            const rows = sessions
                .get()
                .sessions.map(({ id, title, updatedAt }) => ({ id, title, at: updatedAt }))
                .sort((a, b) => b.at - a.at);

            return { title: "Recent sessions", rows };
        },
        pin(id) {
            sessions.pin(id, true);
        },
    };

    pocket.provide(Object.freeze(service));
}
