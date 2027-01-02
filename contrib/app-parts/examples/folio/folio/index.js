import { defineApp, definePage } from "./app-parts.js";
import { fields, reader } from "./address.js";

export const pocketApi = 2;

// Only the two public document keys reserved by this example, never a prefix search.
const documents = [7, 8];

/** @typedef {import("./public.d.ts").Tab} Tab */
/** @typedef {import("./public.d.ts").DocumentTarget} DocumentTarget */
/** @typedef {import("pi-pocket").ArtifactFacts} Artifact */

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    if (typeof pocket.pageHref !== "function") {
        pocket.notify("warning", "Folio needs a newer Pi Pocket.");

        return;
    }

    const { h } = pocket;
    const artifacts = pocket.use("core:artifacts");
    let active = true;

    pocket.onDispose(() => {
        active = false;
    });

    /** @type {typeof defineApp<import("./public.d.ts").Tabs>} */
    const define = defineApp;
    const { App, views } = define(pocket, {
        title: "Folio",
        views: {
            "tabs-v1": {
                title: "Version tabs",
                component({ model, actions }) {
                    /** @param {Tab} tab @param {string} label */
                    const button = (tab, label) =>
                        h(
                            "button",
                            {
                                class: "button",
                                "aria-pressed": model.tab === tab,
                                onClick: (event) => {
                                    if (event.isTrusted) {
                                        actions.select(tab);
                                    }
                                },
                            },
                            label,
                        );

                    return [button("preview", "Preview"), button("facts", "Facts")];
                },
            },
        },
    });

    // Resolve against this session's current list, never against a path or a remembered row.
    /** @param {readonly Artifact[]} items @param {DocumentTarget} target */
    function resolve(items, { doc, detail }) {
        if (!documents.includes(doc)) {
            return undefined;
        }

        const item = items.find((row) => row.type === "html" && row.id === `folio-${doc}`);

        if (!item || (detail && !item.versions.some((v) => v.version === detail.version))) {
            return undefined;
        }

        return item;
    }

    /** @param {number} session @param {DocumentTarget} target */
    function current(session, target) {
        return (
            active &&
            Number.isSafeInteger(session) &&
            session > 0 &&
            pocket.conversationId() === session &&
            resolve(artifacts.get(session) ?? [], target)
        );
    }

    pocket.style("style.css");
    const links = definePage(pocket, {
        id: "read",
        title: "Folio",
        codec: reader,
        component({ route }) {
            const [, refresh] = pocket.useState(0);

            pocket.useLayoutEffect(() => artifacts.subscribe(() => refresh((n) => n + 1)), []);

            const rows = artifacts.get(pocket.conversationId());
            const target = route.value;
            const home = h("a", { href: route.href(null) }, "Documents");

            if (!rows) {
                return h("p", {}, "Open a session with numbered HTML documents.");
            }

            if (!target) {
                const available = documents.flatMap((doc) => {
                    const parent = { doc, detail: null };
                    const item = resolve(rows, parent);

                    return item ? [h("a", { key: doc, href: route.href(parent) }, item.title)] : [];
                });

                return h(
                    "section",
                    { class: "folio" },
                    h("h2", {}, "Documents"),
                    available.length ? available : "No Folio documents in this session.",
                );
            }

            const item = resolve(rows, target);

            if (!item) {
                return h("section", { class: "folio" }, home, "Document or version unavailable.");
            }

            const { doc, detail } = target;
            const { conversationId, id, title, versions } = item;

            if (!detail) {
                return h(
                    "section",
                    { class: "folio" },
                    home,
                    h("h2", {}, title),
                    versions.toReversed().map(({ version }) =>
                        h(
                            "a",
                            {
                                key: version,
                                href: route.href({ doc, detail: { version, tab: null } }),
                            },
                            `Version ${version}`,
                        ),
                    ),
                );
            }

            const { version, tab } = detail;
            const index = versions.findIndex((row) => row.version === version);
            const { createdAt, size } = versions[index];
            const previous = versions[index - 1];
            const date = new Date(createdAt).toLocaleString();
            const parent = route.href({ doc, detail: null });
            const summary = route.href({ doc, detail: { version, tab: null } });

            return h(
                "section",
                { class: "folio" },
                h("nav", { "aria-label": "Folio" }, home, h("a", { href: parent }, title)),
                h("h2", {}, h("a", { href: summary }, `Version ${version}`)),
                h(
                    App,
                    {
                        target: `${conversationId}:${reader.format(target)}`,
                        model: { tab },
                        actions: {
                            select(next) {
                                if (
                                    next !== tab &&
                                    (next === "preview" || next === "facts") &&
                                    current(conversationId, target)
                                ) {
                                    route.go({ doc, detail: { version, tab: next } });
                                }
                            },
                        },
                    },
                    h("nav", { "aria-label": "Version" }, h(views["tabs-v1"], {})),
                ),
                tab === "preview"
                    ? h(artifacts.Frame, {
                          conversationId,
                          id,
                          version,
                          title,
                          class: "folio-preview",
                      })
                    : tab === "facts"
                      ? h(
                            "p",
                            {},
                            `${size} bytes. `,
                            previous
                                ? `Change since version ${previous.version}: ${size - previous.size} bytes.`
                                : "First version.",
                        )
                      : h("p", {}, `Saved ${date}`),
            );
        },
    });

    /** @type {import("./peer.d.ts").PeerService<import("./public.d.ts").Folio>} */
    const service = {
        api: 1,
        open(choice) {
            let target;

            try {
                // Use a fresh, checked snapshot even if the peer changes its object afterwards.
                const [session, document] = fields(choice, "session", "document");

                target = reader.parse(reader.format(document));

                if (!target || !current(session, target)) {
                    return false;
                }
            } catch {
                return false;
            }

            links.go(target);

            return true;
        },
    };

    pocket.provide(Object.freeze(service));
    pocket.launcher({ id: "read", label: "Folio documents", page: "read" });
}
