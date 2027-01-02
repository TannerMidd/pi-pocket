// What the parts of the list share: the app's facts for it, the minute, and which tab shows.
const MINUTE = 60_000;

export const isStill = () => document.documentElement.dataset.motion === "reduced";

/** Whether `after` holds the same values as `before`, both with the same keys. */
export const sameValues = (before, after) =>
    Object.keys(after).every((key) => Object.is(before[key], after[key]));

/** The list's tabs, in their order: id, name, and icon. */
export const TABS = [
    ["priority", "Priority", "shield"],
    ["recent", "Recent", "clock"],
    ["folders", "Folders", "folder"],
    ["archived", "Archived", "archive"],
];

/** The tab that shows what Appearance's choice of grouping says, and the choice that a tab makes. */
export const tabOfGroup = (group) => (group === "folder" ? "folders" : group);
export const groupOfTab = (tab) => (tab === "folders" ? "folder" : tab);

/** The tabs there are, and which one shows. In a workspace the third has its folders, when there is more than one. */
export function tabsOf({ workspace, group }, chosen) {
    const tabs = TABS.filter(
        ([id]) => id !== "folders" || !workspace || workspace.folders.length > 1,
    );
    const wanted = chosen ?? tabOfGroup(group);

    return { tabs, tab: tabs.some(([id]) => id === wanted) ? wanted : "recent" };
}

/** The sessions that a list shows: a search looks everywhere, whichever workspace shows. */
export function sessionsOf({ sessions, workspace }, needle) {
    return workspace && needle === ""
        ? sessions.filter((session) => session.workspace === workspace.id)
        : sessions;
}

export const needleOf = (query) => query.trim().toLowerCase();

export function createKit(pocket) {
    const { html, Icon, useEffect, useLayoutEffect, useReducer, useState } = pocket;
    /** Asked for each time, as a service can change. */
    const app = () => pocket.use("core:session-list");

    /** The facts, drawn again when one changes. */
    function useFacts() {
        const [, draw] = useReducer((count) => count + 1, 0);
        const facts = app().get();

        useLayoutEffect(() => {
            let seen = facts;

            const look = () => {
                const now = app().get();

                if (now !== seen) {
                    seen = now;
                    draw();
                }
            };

            // One can have changed between the draw and now.
            look();

            return app().subscribe(look);
        }, []);

        return facts;
    }

    /** A number that changes as each minute turns, for ages and days. */
    function useMinute() {
        const [minute, setMinute] = useState(() => Math.floor(Date.now() / MINUTE));

        useEffect(() => {
            let timer;

            const wait = () => {
                setMinute(Math.floor(Date.now() / MINUTE));
                timer = setTimeout(wait, MINUTE - (Date.now() % MINUTE));
            };

            wait();

            return () => clearTimeout(timer);
        }, []);

        return minute;
    }

    /** A workspace's mark, in its color: its letter, or a folder for one that is only a folder. */
    const WorkspaceMark = ({ item }) =>
        html`<span class="workspace-mark" style=${`--folder:${item.color}`} aria-hidden="true"
            >${item.letter ?? html`<${Icon} name="folder" size=${11} />`}</span
        >`;

    return { app, useFacts, useMinute, WorkspaceMark };
}
