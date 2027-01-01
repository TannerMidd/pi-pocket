// Kiln's shell: the whole window draws Kiln, and a layout preset chooses it.
export default function setup(pocket) {
    const { h } = pocket;

    pocket.contribute("workspace", {
        id: "kiln",
        title: "Kiln",
        component({ BuiltIn }) {
            const kiln = pocket.use("kiln");

            return kiln ? h("main", { class: "kiln" }, kiln.title) : h(BuiltIn);
        },
    });
    pocket.contribute("core:layout", {
        id: "kiln-layout",
        title: "Kiln",
        data: { preset: { wide: { views: { workspace: "ext:kiln-shell:kiln" } } } },
    });
}
