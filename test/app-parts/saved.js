// An owner-only page over Pocket's own list and pins. No copy of the list or of the selected section.
import { defineApp, definePage, sections } from "./app-parts.js";

/** @typedef {import("./saved.d.ts").Saved} Saved */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { h } = pocket;
    const list = pocket.use("core:session-list");
    /** @type {typeof defineApp<Saved>} */
    const define = defineApp;
    const { App, views } = define(pocket, {
        title: "Saved sessions",
        views: {
            tabs: {
                title: "Sections",
                component({ actions }) {
                    return h(
                        "nav",
                        {},
                        h("a", { href: actions.href("pinned") }, "Pinned"),
                        h("button", { onClick: () => actions.go("all") }, "All"),
                        h(
                            "button",
                            { onClick: () => actions.replace("pinned") },
                            "Show pinned instead",
                        ),
                        h("button", { onClick: actions.home }, "Home"),
                    );
                },
            },
            list: {
                title: "Session list",
                component({ model, parts }) {
                    return h(
                        "section",
                        { "data-section": model.section },
                        h(parts.tabs, {}),
                        h(
                            "h3",
                            {},
                            `${model.section === "all" ? "All" : "Pinned"} (${model.count})`,
                        ),
                        rows(model.section).map(({ id, pinned, title }) =>
                            h(
                                "div",
                                { key: id },
                                h(
                                    "button",
                                    { onClick: () => pocket.openConversation(id) },
                                    title || "New session",
                                ),
                                h(
                                    "button",
                                    { onClick: () => list.pin(id, !pinned) },
                                    pinned ? "Unpin" : "Pin",
                                ),
                            ),
                        ),
                    );
                },
            },
        },
    });

    /** @param {import("./saved.d.ts").Section} section */
    function rows(section) {
        return list.get().sessions.filter((row) => section === "all" || row.pinned);
    }

    definePage(pocket, {
        id: "sessions",
        title: "Saved sessions",
        codec: sections("all", "pinned"),
        component({ route }) {
            const [, refresh] = pocket.useState(0);

            pocket.useLayoutEffect(() => list.subscribe(() => refresh((count) => count + 1)), []);

            const section = route.value;

            return h(
                App,
                {
                    target: section,
                    model: { section, count: rows(section).length },
                    actions: {
                        go: route.go,
                        href: route.href,
                        replace: route.replace,
                        home: pocket.openHome,
                    },
                },
                h(views.list, {}),
            );
        },
    });
    pocket.launcher({ id: "list", label: "Saved sessions", page: "sessions" });
}
