// @ts-check
/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    pocket.launcher({
        id: "open-notes",
        label: "Open notes",
        async run() {
            /** @type {{ rows: { title: string, done: boolean }[] }} */
            const { rows } = await pocket.api("notes");

            pocket.notify("info", `${rows.filter((row) => !row.done).length} open notes`);
        },
    });
}
