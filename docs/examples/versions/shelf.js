// Version 1, before numbers. Save this as shelf.js beside shelf.ts.
/** @typedef {{ id: number; title: string }} Row */
/** @typedef {{ read(): { edition: string; rows: Row[] }; pin(id: number): boolean }} Shelf */

/** @type {import("pi-pocket").BrowserService<{ 1: Shelf }, 1>} */
export const pocketService = {
    version: 1,
    contracts: { 1: { read: true, pin: true } },
    accepts: {},
    methods: {
        read(pocket) {
            const { sessions } = pocket.use("core:session-list").get();

            return {
                edition: "Original shelf",
                rows: sessions.map(({ id, title }) => ({ id, title })),
            };
        },
        pin(pocket, id) {
            const list = pocket.use("core:session-list");

            if (list.get().sessions.filter((row) => row.id === id).length !== 1) {
                return false;
            }

            list.pin(id, true);

            return true;
        },
    },
};

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    pocket.page({
        id: "shelf",
        title: "Shelf",
        component: () => pocket.h("p", {}, "Reading can pin a session by its id."),
    });
    pocket.launcher({ id: "show", label: "About Shelf", page: "shelf" });
}
