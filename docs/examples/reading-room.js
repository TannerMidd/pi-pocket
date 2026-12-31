// A preset is data, never a write. Home supplies the actual behavior. Only the app chooses which
// sessions this person can open. Keep the file names: they supply the module part of a public id.
export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;

    function home(review) {
        return function Start({ model, actions, BuiltIn }) {
            const sessions = model.sessions.filter((row) => !row.archived);
            const recent = sessions.sort((a, b) => b.updatedAt - a.updatedAt);
            const next = review ? (recent.find((row) => row.needsYou) ?? recent.at(-1)) : recent[0];

            if (!model.wide || !next) {
                return html`<${BuiltIn} />`;
            }

            return html`<section>
                <button class="button" onClick=${() => actions.open(next.id)}>
                    ${review ? "Review next" : "Resume latest"} · ${next.title ?? "New session"}
                </button>
                <button class="button ghost" onClick=${() => actions.launcher()}>
                    Find another
                </button>
            </section>`;
        };
    }

    pocket.contribute("home", { id: "resume", title: "Resume latest", component: home(false) });
    pocket.contribute("home", { id: "review", title: "Review next", component: home(true) });

    const focus = {
        look: "pocket",
        theme: "pocket-neutral",
        views: { home: "ext:reading-room:resume", workspace: null },
        layout: { topbar: { hidden: { "core:people": true } } },
        railPins: ["core:widgets"],
    };
    const review = {
        look: "lantern",
        theme: "gruvbox",
        views: { home: "ext:reading-room:review" },
        layout: { topbar: { order: ["core:people", "core:find"] } },
        railPins: ["core:extensions", "core:widgets"],
    };
    const split = {
        axis: "row",
        ratio: 0.6,
        first: { mode: "session" },
        second: { mode: "reader" },
    };

    pocket.contribute("core:layout", {
        id: "focus-layout",
        title: "Focus",
        data: { preset: { phone: focus, wide: { ...focus, sidebar: "rail", split: null } } },
    });
    pocket.contribute("core:layout", {
        id: "review-layout",
        title: "Review",
        data: {
            preset: {
                phone: review,
                wide: {
                    ...review,
                    views: { ...review.views, workspace: "ext:pocket-workspace:split" },
                    sidebar: "open",
                    split,
                },
            },
        },
    });
}
