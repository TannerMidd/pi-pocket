// A separate drop-in. No imports from either module, no route, and no access to tag or design names.
export const pocketApi = 2;

export default function setup({ screen, contribute, layer, h }) {
    if (!screen) {
        return;
    }

    contribute("screen:session-tags:sheet:filter", {
        id: "frequent",
        title: "Most used tags first",
        contract: 1,
        component({ model, actions, parts, RowName }) {
            const tags = [...model.tags].sort((a, b) => b.count - a.count);
            const first = tags[0];

            return h(
                "div",
                { id: "frequent-tags" },
                parts.Search && h(parts.Search),
                first &&
                    h(
                        "button",
                        {
                            class: "button",
                            id: "top-tag",
                            "aria-pressed": first.selected,
                            onClick: () => actions.toggle(first.id),
                        },
                        first.selected ? "Unselect " : "Select ",
                        h(RowName, { row: first.id }),
                        ` · ${first.count}`,
                    ),
                parts.Empty && h(parts.Empty),
                h(
                    "div",
                    { role: "group", "aria-label": "Tags by use" },
                    tags.map(({ id }) => h(parts["tag:" + id], { key: id })),
                ),
                h(parts.Summary),
                h(parts.Footer),
            );
        },
    });

    const panel = "screen:design:panel:design";

    layer({
        id: "sizes",
        title: "Preview sizes",
        screens: [panel],
        contracts: { [panel]: 1 },
        place: "below",
        component({ model, actions }) {
            if (!actions.setDevice) {
                return null;
            }

            const phone = model.device === "mobile";

            return h(
                "button",
                {
                    class: "button",
                    id: "preview-size",
                    onClick: () => actions.setDevice(phone ? "tablet" : "mobile"),
                },
                phone ? "Compare on tablet" : "Compare on phone",
            );
        },
    });
}
