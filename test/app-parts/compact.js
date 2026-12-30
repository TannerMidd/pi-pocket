// A second plugin: only the declarations are shared. No runtime import of the app or its helper.
/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    /** @type {import("./app-parts.d.ts").ContributeTo<import("./saved.d.ts").Saved>} */
    const contribute = pocket.contribute;

    contribute("saved.tabs", {
        id: "compact",
        title: "Section switch",
        component({ model, actions, pocket: { h } }) {
            const next = model.section === "pinned" ? "all" : "pinned";

            return h("a", { href: actions.href(next) }, `See ${next}`);
        },
    });
}
