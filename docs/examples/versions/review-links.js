// An independent author's option. The ordinary Find shortcut still opens Find.
/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    /** @type {import("pi-pocket").CommandBindings<"review/pending">} */
    const data = {
        bindings: [
            {
                from: "core:find",
                to: { page: "screen:review:page:index", piece: "review/pending" },
                when: { surface: "launcher" },
            },
        ],
    };

    pocket.contribute("screen:core:panel:launcher", {
        id: "pending",
        title: "Find opens pending reviews in Launcher",
        data,
    });
}
