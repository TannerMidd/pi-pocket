// One layer for several screens. It reads the shape of each screen, and knows none of them by name.
export const pocketApi = 2;

const SCREENS = [
    "screen:core:sheet:find",
    "screen:core:panel:launcher",
    "screen:core:sheet:model",
    "screen:core:sheet:branch",
    "screen:core:sheet:workspaces",
];

/** The screen's list of rows, whatever it calls it. */
const rowsOf = (model) =>
    Object.values(model).find((each) => Array.isArray(each) && each[0]?.position === 1) ?? [];

export default function setup(pocket) {
    const { h } = pocket;

    if (typeof pocket.layer !== "function") {
        pocket.notify("warning", "Quick pick needs a newer Pi Pocket.");

        return;
    }

    pocket.layer({
        id: "pick",
        title: "Quick pick",
        screens: SCREENS,
        place: "above",
        component({ model, actions, RowName }) {
            const rows = rowsOf(model);
            // Where the keyboard is, else the row in use.
            const row =
                rows.find(({ id }) => id === model.activeId) ?? rows.find(({ current }) => current);
            const act = actions.jump ?? actions.choose;

            return (
                row &&
                act &&
                h(
                    "button",
                    {
                        type: "button",
                        class: "button primary",
                        style: { width: "100%", minHeight: "44px" },
                        title: `${row.position} of ${rows.length}`,
                        // The search field keeps the keyboard.
                        onMouseDown: (event) => event.preventDefault(),
                        onClick: () => act(row.id),
                    },
                    "Choose ",
                    // The app paints the name. It never comes to this module.
                    RowName ? h(RowName, { row: row.id }) : row.position,
                )
            );
        },
    });
}
