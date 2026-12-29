// The switches for the tiles: Tools and its pin, the places, the top bar, Appearance, the launcher with its key, and
// `/peek`. The app keeps whether they are on (`core:peeks`).
export function addButtons(pocket) {
    const { html, Icon, Switch } = pocket;
    // Key hints are for people with a keyboard: a touch screen has none.
    const touch = matchMedia("(pointer: coarse)").matches;
    const peeks = () => pocket.use("core:peeks");
    const on = () => peeks().get().on;
    const toggle = () => peeks().toggle();
    const says = () =>
        `${on() ? "Hide peek tiles" : "Peek at other sessions"}${pocket.keyHint("peeks")}`;
    const button = {
        id: "peeks",
        icon: "tiles",
        available: () => peeks().get().available,
        run: toggle,
    };

    pocket.rail({
        ...button,
        title: "Peek tiles",
        label: "Peeks",
        getTitle: says,
        pressed: on,
    });
    pocket.place({ ...button, title: "Peeks", pressed: on });
    pocket.topbar({ ...button, title: "Peek tiles", button: TopButton });
    pocket.contribute("core:settings", {
        id: "setting",
        key: "window",
        title: "Peek tiles",
        component: () =>
            button.available() &&
            html`<div class="setting-row">
                <div class="setting-text">
                    <span>Peek tiles</span>
                    <span
                        >Active sessions beside this
                        one${touch ? "" : pocket.keyHint("peeks")}</span
                    >
                </div>
                <${Switch} on=${on()} label="Peek tiles" onChange=${toggle} />
            </div>`,
    });
    pocket.launcher({
        ...button,
        label: "Peek tiles",
        getLabel: () => (on() ? "Hide peek tiles" : "Show peek tiles"),
        detail: "other sessions beside this one",
        keywords: ["peeks", "live"],
        keys: "Alt+P",
        keyLabel: "Show or hide peek tiles",
        slash: {
            name: "peek",
            description: "Show or hide peek tiles: other sessions' live work beside this one",
            run: toggle,
        },
    });

    /** While the tiles are off, a dot says that another session waits for you. */
    function TopButton({ open }) {
        const { on: shown, waiting } = peeks().get();

        return html`<button
            class=${`icon-button badge-host top-toggle ${shown ? "on" : ""}`}
            aria-label="Peek tiles"
            aria-pressed=${shown}
            title=${says()}
            onClick=${open}
        >
            <${Icon} name="tiles" size=${18} />
            ${!shown && waiting && html`<span class="peek-dot" aria-hidden="true"></span>`}
        </button>`;
    }
}
