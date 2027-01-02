// @ts-check
export const pocketApi = 2;

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    pocket.launcher({
        id: "latest",
        label: "Show latest session title",
        keys: "Alt+Shift+J",
        async run() {
            /** @type {{title: string}} */
            const { title } = await pocket.api("latest");

            pocket.notify("info", `Latest: ${title}`);
        },
    });
}
