// Number keys address the rows in title order. The id still opens the session.
/** @typedef {{ id: number; title: string; key: number }} Shortcut */
/** @typedef {{ api: 2; read(): { title: string; rows: Shortcut[] }; pin(key: number): void }} Numbered */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const list = pocket.use("core:session-list");
    const rows = () =>
        list
            .get()
            .sessions.map(({ id, title }) => ({ id, title }))
            .sort((a, b) => a.title.localeCompare(b.title))
            .map((item, index) => ({ ...item, key: index + 1 }));
    /** @type {Numbered} */
    const service = {
        api: 2,
        read: () => ({ title: "Numbered shelf", rows: rows() }),
        pin(key) {
            const row = rows().find((item) => item.key === key);

            if (row) {
                list.pin(row.id, true);
            }
        },
    };

    pocket.provide(Object.freeze(service));
}
