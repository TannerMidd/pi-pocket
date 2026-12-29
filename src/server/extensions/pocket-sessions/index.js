// The session list, in the sidebar, the drawer, and a phone's home; and the index of sessions, which opens over it.
// Another module can take the place of the whole list (`pocket.contribute("sessions", …)`), or of one part of it
// (`pocket-sessions.header`, `.search`, `.tabs`, `.rows`), which gets the list's `model` and `actions`; or add to each
// row (`pocket-sessions.row`), which gets its `session`.
import { createKit } from "./kit.js";
import { createParts } from "./parts.js";
import { createRows } from "./rows.js";

export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;
    const kit = createKit(pocket);
    const { Header, IndexHeader, Search, Tabs, FilterNote } = createParts(pocket, kit);
    const slot = (id, title, component) =>
        pocket.definePoint(id, { mode: "slot", title, default: component }).id;
    // A row is a button: a mark or a few words, and nothing to press.
    const row = pocket.definePoint("row", {
        mode: "list",
        title: "Session row",
        validate: ({ draws }) => draws || "a row needs a component",
    }).id;
    const Rows = createRows(pocket, kit, row);
    const parts = [
        slot("header", "Session list: name and New", Header),
        slot("search", "Session list: search", Search),
        slot("tabs", "Session list: tabs", Tabs),
        slot("rows", "Session list: rows", Rows),
    ];

    function List({ model, actions, BuiltIn }) {
        const [Top, Find, Views, All] = parts.map((part) => pocket.usePoint(part));

        // The app's own says that the sessions are on their way.
        if (!model.loaded) {
            return html`<${BuiltIn} />`;
        }

        const props = { model, actions };

        return html`<${Top} ...${props} /><${Find} ...${props} /><${Views} ...${props} /><${All}
                ...${props}
            />`;
    }

    /** Every session, whatever a person chose for the list: the way to one that their own leaves out. */
    function Index({ model, actions, BuiltIn }) {
        if (!model.loaded) {
            return html`<${BuiltIn} />`;
        }

        const props = { model, actions };

        return html`<${IndexHeader} ...${props} />
            <${Search} ...${props} />
            <${FilterNote} />
            <${Rows} ...${props} />`;
    }

    pocket.contribute("sessions", { id: "list", title: "Session list", component: List });
    pocket.contribute("core:session-index", {
        id: "index",
        title: "Session index",
        component: Index,
    });
}
