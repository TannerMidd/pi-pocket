// Files and Changes: the panel, the file viewer, and the ways to them. Another module can add a viewer or a button
// (`viewer.js`), or call `pocket.use("pocket-files")`.
import { createChanges, totalsOf } from "./changes.js";
import { createKit } from "./kit.js";
import { createMentions } from "./mentions.js";
import { nameOf } from "./paths.js";
import { createFocus, createPanel } from "./panel.js";
import { createReview } from "./review.js";
import { createState } from "./state.js";
import { createTree } from "./tree.js";
import { createViewer } from "./viewer.js";

export const pocketApi = 2;

export default async function setup(pocket) {
    // The panel, the buttons, and the sheet come once their look is there, so none draws without it.
    await pocket.style("style.css");

    const { html, Icon, PlaceTile } = pocket;
    const files = () => pocket.use("core:files");
    const state = createState({
        session: () => sessionStorage,
        device: () => localStorage,
        person: () => pocket.me()?.id,
        older: (id) => files()?.olderTab(id),
    });
    const kit = createKit(pocket, state);
    const { available } = kit;
    const isShown = () => pocket.isPanelOpen("files");

    // Each session keeps its own tab.
    pocket.onConversation(state.follow);

    // ─── Showing it ──────────────────────────────────────────────────────────────────

    const focus = createFocus(pocket, state, () => files().keysFree());

    /** Show the panel, on `tab` or the one it was on. */
    function show(tab = state.get().tab, target = state.get().target) {
        if (!available()) {
            return;
        }

        focus.follow(true);
        // Someone asked for the panel just now: Changes takes the keys (`Review`).
        state.set({ tab, target, ask: Object.freeze({ tab, at: Date.now() }) });
        pocket.openPanel("files");
    }

    function hide() {
        focus.follow(false);
        pocket.closePanel();
    }

    /** Show or hide the panel; with `tab`, show that tab, or hide the panel if it already shows it. */
    function toggle(tab) {
        if (isShown() && (tab === undefined || tab === state.get().tab)) {
            hide();
        } else {
            show(tab);
        }
    }

    // `n` differs for each request, so asking again for the open file reads it again.
    let asked = 0;

    /**
     * Open a file or a folder of the session: in the panel while it shows, otherwise in a sheet. Who may not read it gets
     * the server's words there.
     */
    function open({ path, line, exact = false }) {
        if (typeof path !== "string" || path === "" || kit.session().id === null) {
            return;
        }

        asked++;

        if (isShown()) {
            // From Changes, back from the file goes back there.
            state.set({
                tab: "files",
                target: { path, line, exact, from: state.get().tab, n: asked },
            });

            return;
        }

        sheet.update({ title: nameOf(path) });
        pocket.openSheet("file", { path, line, exact, n: asked });
    }

    /** Show the tree with a folder of the session open in it: where the viewer sends a path that is not there. */
    function browse(path) {
        show("files", { path, browse: true, fresh: true, n: ++asked });
    }

    // ─── What shows ──────────────────────────────────────────────────────────────────

    const { FileView } = createViewer(pocket, kit);
    const changes = createChanges(pocket, kit);
    const Tree = createTree(pocket, kit, { state, changes, FileView });
    const FilesTab = (props) => html`<${Tree} ...${props} onShown=${focus.shown} />`;
    const Review = createReview(pocket, kit, { changes, openFile: open });
    const Panel = createPanel(pocket, kit, { state, changes, FilesTab, Review, hide });

    /** The viewer as a sheet: opened from a path in a reply, a tool card, or a mention. */
    function FileSheet({ path, line, exact, n }) {
        return html`<${FileView}
            key=${`${pocket.conversationId()}:${path}:${line ?? ""}:${exact}`}
            exact=${exact}
            path=${path}
            line=${line}
            refresh=${n}
            onOpen=${(path, line) => open({ path, line })}
            onBrowse=${browse}
            onLoad=${(file) => sheet.update({ title: nameOf(file.display ?? path) })}
        />`;
    }

    const sheet = pocket.sheet({
        id: "file",
        title: "File",
        component: FileSheet,
        wide: true,
        size: "wide",
    });

    // ─── The ways to it ──────────────────────────────────────────────────────────────

    /** The top bar's button while the panel is open: hides it. Closed, it opens from the menu's tiles and Alt+E. */
    function FilesButton() {
        return html`<button
            class=${`icon-button top-toggle files-toggle ${isShown() ? "on" : ""}`}
            aria-label="Files"
            aria-pressed=${isShown()}
            title=${`Files and changes${pocket.keyHint("files")}`}
            onClick=${() => toggle()}
        >
            <${Icon} name="folder" size=${18} />
        </button>`;
    }

    function FilesPlace() {
        const { tab } = kit.useShown();
        const place = {
            id: "files",
            label: "Files",
            icon: "folder",
            on: isShown() && tab === "files",
            run: () => show("files"),
        };

        return html`<${PlaceTile} place=${place} />`;
    }

    /** What changed in the session's folder: lines added and removed, and how many files. It opens Changes. */
    function ChangesButton() {
        const { count, added, removed } = totalsOf(changes.useChanges().changes);

        if (count === 0) {
            return null;
        }

        // Git counts the lines of changed files, not of new or binary ones: each side shows when it has some.
        const lines = added > 0 || removed > 0;
        const counted = `${count} ${count === 1 ? "file" : "files"}`;

        return html`<button
            class="changes-button"
            title=${`Uncommitted changes in this session's folder: ${counted}`}
            aria-label=${`Changes: ${counted}${lines ? `, ${added} lines added and ${removed} removed` : ""}`}
            onClick=${() => show("changes")}
        >
            ${added > 0 && html`<span class="added">+${added}</span>`}
            ${removed > 0 && html`<span class="removed">−${removed}</span>`}
            ${!lines && html`<span>${counted}</span>`}
        </button>`;
    }

    function ChangesPlace() {
        const { tab } = kit.useShown();
        const { count } = totalsOf(changes.useChanges().changes);
        const place = {
            id: "changes",
            label: "Changes",
            icon: "diff",
            count,
            counted: count === 1 ? "changed file" : "changed files",
            on: isShown() && tab === "changes",
            run: () => show("changes"),
        };

        return html`<${PlaceTile} place=${place} />`;
    }

    pocket.panel({
        id: "files",
        title: "Files",
        icon: "folder",
        frame: "own",
        available: () => available(),
        component: Panel,
        button: FilesButton,
        place: FilesPlace,
    });
    pocket.topbar({
        id: "changes",
        title: "Changes",
        icon: "diff",
        available: () => available(),
        button: ChangesButton,
        place: ChangesPlace,
        run: () => show("changes"),
    });
    pocket.launcher({
        id: "files",
        label: "Files",
        getLabel: () => (isShown() && state.get().tab === "files" ? "Close the files" : "Files"),
        keyLabel: "Toggle Files & Changes panel",
        keywords: ["browse", "folder"],
        icon: "folder",
        keys: "Alt+E",
        available: () => available(),
        run: () => toggle("files"),
        runKey() {
            toggle();
            focus.byKey();
        },
        slash: {
            name: "files",
            description: "Show or hide the Files tile: the folder's files, and what changed",
            run: () => toggle("files"),
        },
    });
    pocket.launcher({
        id: "changes",
        label: "Changes",
        keywords: ["diff", "review"],
        icon: "fork",
        available: () => available(),
        run: () => toggle("changes"),
        slash: {
            name: "changes",
            description: "Review the folder's uncommitted changes, file by file",
            run: () => toggle("changes"),
        },
    });

    pocket.contribute("core:open-file", { id: "open", title: "Files", run: open });
    pocket.contribute("core:suggest-mentions", {
        id: "mentions",
        title: "Files",
        run: createMentions(files),
    });
    pocket.provide(
        Object.freeze({ available: () => available(), open, show, hide, toggle, browse }),
    );
}
