// Kiln's shell: the whole window draws Kiln with the host's essentials and no transcript, and a layout preset chooses it.
export default function setup(pocket) {
    const { h } = pocket;

    pocket.contribute("workspace", {
        id: "kiln",
        title: "Kiln",
        component({ parts, BuiltIn }) {
            const kiln = pocket.use("kiln");

            if (!kiln) {
                return h(BuiltIn);
            }

            // The host's essentials stay (the top bar, notices, worktrees and the message box); the transcript need
            // not: the host's Decisions surface shows what waits.
            return h(
                "div",
                { class: "kiln-window" },
                h(parts.Topbar),
                h(parts.Notices),
                h(parts.Worktrees),
                h("main", { class: "kiln" }, kiln.title),
                parts.Composer && h(parts.Composer),
            );
        },
    });
    pocket.contribute("core:layout", {
        id: "kiln-layout",
        title: "Kiln",
        data: { preset: { wide: { views: { workspace: "ext:kiln-shell:kiln" } } } },
    });
}
