// Save over shelf.js. Version 2 adds a number in title order. The id is still the identity.
/** @typedef {{ id: number; title: string }} Row */
/** @typedef {{ read(): { edition: string; rows: Row[] }; pin(id: number): boolean }} Shelf */
/** @typedef {{ read(): { edition: string; rows: (Row & { key: number })[] }; pin(key: number | null, id: number): boolean }} Numbered */

/** @param {import("pi-pocket").Pocket} pocket */
function numbered(pocket) {
    const { sessions } = pocket.use("core:session-list").get();
    const sorted = sessions.toSorted((a, b) => a.title.localeCompare(b.title) || a.id - b.id);
    const keys = new Map(sorted.map((row, index) => [row, index + 1]));

    return sessions.map((row) => ({ id: row.id, title: row.title, key: keys.get(row) ?? 0 }));
}

/** @type {import("pi-pocket").BrowserService<{ 1: Shelf; 2: Numbered }, 2>} */
export const pocketService = {
    version: 2,
    contracts: { 1: { read: true, pin: true }, 2: { read: true, pin: true } },
    accepts: {
        1: {
            read: {
                to: "read",
                args: () => [],
                result: ({ edition, rows }) => ({
                    edition,
                    rows: rows.map(({ id, title }) => ({ id, title })),
                }),
            },
            pin: { to: "pin", args: (id) => [null, id] },
        },
    },
    methods: {
        read: (pocket) => ({ edition: "Numbered shelf", rows: numbered(pocket) }),
        pin(pocket, key, id) {
            // null means the person chose by id alone. Never trust a row number as the identity.
            const [row, another] = numbered(pocket).filter((r) => r.id === id || r.key === key);

            if (!row || another || row.id !== id || (key !== null && row.key !== key)) {
                return false;
            }

            pocket.use("core:session-list").pin(row.id, true);

            return true;
        },
    },
};

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    pocket.page({
        id: "shelf",
        title: "Shelf",
        component: () => pocket.h("p", {}, "Pin by id or by the number beside a session."),
    });
    pocket.launcher({ id: "show", label: "About numbered Shelf", page: "shelf" });
}
