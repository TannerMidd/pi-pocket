// The whole Browser presentation, including all its entry points. The protected browser tool and
// the transport that native clients also use stay on the server. No tool API is available here.
import { displayUrl, navigate } from "./navigation.js";
import { BrowserPanel, StartScreen } from "./panel.js";

export const pocketApi = 2;

export default function setup(pocket) {
    const { html, Icon, PlaceTile } = pocket;
    const id = "browser";
    const title = "Browser";
    const icon = "globe";
    const active = () => pocket.isPanelOpen(id);
    const session = () => pocket.use("core:sessions").get();
    const page = () => pocket.use("core:browser").get(session().id);
    const available = () => session().id !== null && !session().missing;

    const live = () => {
        const state = page();

        return Boolean(state?.open && state.url !== "" && state.url !== "about:blank");
    };

    function open(url) {
        // A retained reference from a previous generation must not open or navigate another page.
        if (pocket.use(pocket.module) !== service || !available()) {
            return;
        }

        const conversationId = session().id;

        pocket.openPanel(id);

        if (url) {
            return navigate(pocket, conversationId, url);
        }
    }

    const service = Object.freeze({ open });
    const toggle = () => (active() ? pocket.closePanel() : open());

    // Quiet with no page open: the menu has the browser. On a phone, a page open is a dot on the
    // places button instead, so the top bar keeps room.
    function Button({ open, close, active }) {
        const news = live();

        return html`<button
            class=${`icon-button badge-host ${active ? "on" : news ? "top-toggle" : "quiet"}`}
            aria-label=${title}
            aria-pressed=${active}
            title=${`Browser${pocket.keyHint(id)}`}
            onClick=${active ? close : open}
        >
            <${Icon} name=${icon} />
            ${news && html`<span class="browser-dot" aria-hidden="true"></span>`}
        </button>`;
    }

    function Place({ open, active }) {
        const place = { id, label: title, icon, on: active, dot: live(), run: open };

        return html`<${PlaceTile} place=${place} />`;
    }

    pocket.style("style.css");
    pocket.provide(service);
    pocket.definePoint("start", {
        mode: "slot",
        title: "Browser start page",
        default: StartScreen,
    });
    pocket.panel({
        id,
        title,
        icon,
        frame: "own",
        available,
        component: BrowserPanel,
        button: Button,
        place: Place,
        news: live,
    });
    // This module owns this tool. The app checks ownership and the live panel again at the tap.
    pocket.contribute("pocket-transcript.step-extra", {
        id: "watch",
        title: "Watch in the browser",
        key: "browser",
        data: { panel: id },
        component: ({ parts, actions }) =>
            html`<button class="artifact-link" data-part="watch-browser" onClick=${actions.open}>
                Watch in the browser${parts.Address && html` · <${parts.Address} />`} →
            </button>`,
    });
    pocket.launcher({
        id,
        label: "Open the browser",
        getLabel: () => (active() ? "Close the browser" : "Open the browser"),
        detail: "",
        icon,
        available,
        keys: "Alt+B",
        keyLabel: "Open or close the browser",
        overPage: true,
        keywords: ["pages", "web"],
        run: toggle,
        slash: {
            name: "browser",
            args: "[address]",
            description: "Open the browser Pi uses, or an address in it, such as localhost:5173",
            run: (arg) => (arg === "" ? toggle() : open(arg)),
        },
    });
    pocket.menu({
        id: "close",
        label: "Close the browser",
        icon,
        group: "session",
        available: () => available() && active(),
        getHint: () => {
            const state = page();

            return state?.open ? displayUrl(state.url) : "";
        },
        run: () => pocket.closePanel(),
    });
}
