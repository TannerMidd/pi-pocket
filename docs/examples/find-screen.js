// One portable results view. The host still draws each match and handles the search field.
export const pocketApi = 2;

export default function setup({ contribute, h, ui }) {
    function Matches({ model, parts, actions, BuiltIn }) {
        if (!model.results.length || model.activeId === null) {
            return h(BuiltIn);
        }

        const labels = { user: "Message", assistant: "Reply", other: "Activity" };
        const rows = model.results.map(({ id, role, position }) =>
            h(
                ui.Column,
                { key: id },
                h(ui.Text, {}, `${labels[role]} ${position}`),
                h(parts[`result:${id}`]),
            ),
        );

        return h(
            ui.Column,
            {},
            h(ui.Button, { onClick: () => actions.jump(model.activeId) }, "Open selected match"),
            ...rows,
        );
    }

    contribute("screen:core:sheet:find", {
        id: "find-screen",
        title: "Find by speaker",
        component: Matches,
    });
}
