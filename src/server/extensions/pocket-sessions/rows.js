// The list itself: the tab's groups or a search's matches, as rows that open, select, fold, and answer; and the pages of
// the index. `groups.js` says what goes where, and `row.js` draws one row.
import { breadcrumb, familiesOf, hasInlineChildren } from "./families.js";
import { foldPositions, slideFold } from "./fold.js";
import {
    firstItems,
    groupView,
    hitOf,
    indexList,
    isMatch,
    PAGE_SIZE,
    repeatedTitles,
    searchList,
    tabList,
    todayStart,
} from "./groups.js";
import { moveFocus } from "./keys.js";
import { isStill, needleOf, sameValues, sessionsOf, TABS, tabOfGroup, tabsOf } from "./kit.js";
import { createMarks } from "./marks.js";
import { createRow } from "./row.js";
import { useSelection } from "./selection.js";

const CLOSED_KEY = "pocket.closedGroups";
/** Groups that start folded: the person's first unfolding is kept as `!key` in the same stored set as the folds. */
const FOLDED_AT_FIRST = new Set(["priority:quiet"]);
/** How long the focus waits for the next call's Review to draw after an answer, before the list takes it. */
const FOCUS_WAIT_MS = 1000;
/** How long the row of an answered call glows where it went. */
const GLOW_MS = 2500;
/**
 * Rows are `ROW_FLOOR` px tall at least. As the list's rows change wholly (it opens, another tab, a search starts or
 * ends), a screenful of them draws at once (`firstRows`), and the rest follow, `ROWS_PER_FRAME` at each frame: hundreds
 * of rows held the first frame up. They draw down to where the list was scrolled at once.
 */
const ROW_FLOOR = 28;
const ROWS_PER_FRAME = 40;
const firstRows = () => Math.ceil(innerHeight / ROW_FLOOR);
/** A search's matches past the first screenful wait for a pause in the typing. */
const TYPING_PAUSE = 300;
/** The most buttons of modules that a row shows (`pocket.sessionAction` with `row`): the rest stay in its menu. */
const ROW_ACTIONS_MAX = 2;
const FIRST_SESSION = ".session-row[data-id] > button.session";

function readClosed() {
    try {
        return new Set(JSON.parse(localStorage.getItem(CLOSED_KEY) ?? "[]"));
    } catch {
        return new Set();
    }
}

/** `rowPoint`: the point whose contributions each row shows. */
export function createRows(pocket, kit, rowPoint) {
    const { html, Icon, useEffect, useLayoutEffect, useMemo, useRef, useState } = pocket;
    const { app, useFacts, useMinute, WorkspaceMark } = kit;
    const { SessionRow, LeadRow, MoreRow } = createRow(pocket, kit);
    const mark = createMarks(pocket);
    const short = (path) => pocket.use("core:sessions").short(path);

    /** What modules put on each row: the same array until one comes or goes, so that no row draws again for it. */
    function useExtras() {
        const now = pocket.usePoint(rowPoint) ?? [];
        const kept = useRef(now);

        if (
            now.length !== kept.current.length ||
            now.some((each, at) => each !== kept.current[at])
        ) {
            kept.current = now;
        }

        return kept.current;
    }

    /** `~/Development/pi-pocket` with its last part bold, for a folder group's name. */
    function FolderName({ path }) {
        const at = path.lastIndexOf("/");

        // A long path gives way before its last part does.
        return at <= 0
            ? html`<b class="last">${path}</b>`
            : html`<span class="first">${path.slice(0, at + 1)}</span>
                  <b class="last">${path.slice(at + 1)}</b>`;
    }

    /** What a workspace hides must still show: a line for the sessions elsewhere that need the person. */
    function NeedsElsewhere({ facts, onOpen }) {
        const at = facts.workspace.id;
        const waiting = facts.sessions.filter(
            ({ needsYou, workspace }) => needsYou !== null && workspace !== at,
        );
        const places = [...new Set(waiting.map(({ workspace }) => workspace))];
        const only = facts.workspaces.find(({ id }) => id === places[0]);

        if (waiting.length === 0) {
            return null;
        }

        const go = () =>
            waiting.length === 1
                ? onOpen(waiting[0].id)
                : places.length === 1
                  ? app().showWorkspace(places[0])
                  : app().chooseWorkspace();

        return html`<button
            class="workspace-elsewhere"
            data-part="workspace-elsewhere"
            onClick=${go}
        >
            <span class="workspace-elsewhere-dot" aria-hidden="true"></span>
            <span>
                ${waiting.length === 1 ? "1 session needs you" : `${waiting.length} sessions need you`}${` in ${(places.length === 1 && only?.name) || "other workspaces"}`}
            </span>
            <${Icon} name="chevron" size=${13} />
        </button>`;
    }

    /** The ways to the index, over the rows: by a search's words, what needs the person, and what is at work. */
    function Routes({ query, searching, counts }) {
        const route = (scope, label, icon) =>
            html`<button
                class="family-index-link"
                data-family-open=${scope}
                onClick=${(event) =>
                    app().index(scope, {
                        query: searching ? query : "",
                        from: event.currentTarget,
                    })}
            >
                <${Icon} name=${icon} size=${15} />
                <span>${label}</span>
                <${Icon} name="chevron" size=${14} />
            </button>`;
        const words = html`Filter sessions by these words
            <small class="muted"> Titles, folders and more · Not messages </small>`;

        return html`<div class=${`family-routes ${searching ? "" : "index-shortcuts"}`}>
            ${route("all", searching ? words : "All sessions", "search")}
            ${!searching && counts.needs > 0 && route("attention", `Needs you · ${counts.needs}`, "shield")}
            ${!searching && counts.work > 0 && route("work", `Pinned & working · ${counts.work}`, "pin")}
        </div>`;
    }

    function Empty({ index, searching, filtered, archived, first, indexOpen, actions }) {
        const words = index
            ? `No sessions match this view.${searching ? " Message text isn’t searched." : ""}`
            : searching
              ? "No matching sessions. Try a title or folder."
              : filtered
                ? "No sessions match the filters."
                : archived
                  ? "No archived sessions."
                  : first
                    ? "Choose a folder, then tell Pi what you want to do."
                    : "No sessions yet.";

        return html`<div class=${`sessions-empty ${first ? "first-session" : ""}`}>
            ${first && html`<strong>No sessions yet</strong>`}
            <p>${words}</p>
            ${
                searching &&
                (index || !indexOpen) &&
                html`<p>Use a session’s Menu → Find for messages or pins.</p>`
            }
            ${
                searching &&
                actions.find &&
                html`<button
                    class="button"
                    title="Search the open session’s messages for these words"
                    onClick=${() => actions.find()}
                >
                    Find in this session
                </button>`
            }
            ${
                !index &&
                !filtered &&
                !archived &&
                !searching &&
                actions.newSession &&
                html`<button
                    type="button"
                    class="button primary"
                    onClick=${() => actions.newSession()}
                >
                    <${Icon} name="plus" size=${15} /> New session
                </button>`
            }
        </div>`;
    }

    /** What the index shows, in which order, and how many of them this page has. */
    function IndexFilters({ scope, filter, sort, total, at, onFilter, onSort }) {
        const until = Math.min(total, (at + 1) * PAGE_SIZE);

        return html`<div class="family-filters">
                <select
                    aria-label="Filter sessions"
                    value=${filter}
                    onChange=${(event) => onFilter(event.currentTarget.value)}
                >
                    ${[
                        ["all", "Not archived"],
                        ["attention", "Needs attention"],
                        ["working", "Working"],
                        ["pinned", "Pinned"],
                        ["archived", "Archived"],
                    ].map(([value, label]) => html`<option value=${value}>${label}</option>`)}
                </select>
                <select
                    aria-label="Order sessions"
                    value=${sort}
                    onChange=${(event) => onSort(event.currentTarget.value)}
                >
                    ${scope === "attention" && html`<option value="priority">Priority order</option>`}
                    <option value="new">Newest first</option>
                    <option value="old">Oldest first</option>
                </select>
            </div>
            <div class="family-range" role="status">
                ${total > 0 ? `${at * PAGE_SIZE + 1}–${until} of ${total.toLocaleString()}` : "0 results"}
            </div>`;
    }

    const Pager = ({ at, last, onTurn }) =>
        html`<footer class="family-pager">
            <span>Page ${at + 1} of ${last + 1}</span>
            <button
                class="button"
                aria-label="Previous page"
                aria-disabled=${at === 0}
                onClick=${() => onTurn(at - 1)}
            >
                <${Icon} name="back" size=${16} />
            </button>
            <button
                class="button"
                aria-label="Next page"
                aria-disabled=${at === last}
                onClick=${() => onTurn(at + 1)}
            >
                <${Icon} name="chevron" size=${16} />
            </button>
        </footer>`;

    /** What to do with the selected sessions. */
    function SelectBar({ facts, chosen, onClear }) {
        const picked = facts.sessions.filter(({ id }) => chosen.includes(id));
        const archived = picked.every((session) => session.archived);
        const pinned = picked.every((session) => session.pinned);
        const unread = picked.filter((session) => !session.archived && session.unread);

        const done = (run) => () => {
            onClear();
            run();
        };

        return html`<div class="select-bar" role="group" aria-label="Selected sessions">
            <span class="select-count">
                <b>${chosen.length}</b>
                <span class="select-word"> selected</span>
            </span>
            ${
                facts.canSteer &&
                html`<button class="button" onClick=${done(() => app().archive(chosen, !archived))}>
                    ${archived ? "Unarchive" : "Archive"}
                </button>`
            }
            ${
                picked.every((session) => !session.archived) &&
                html`<button class="button" onClick=${done(() => app().pin(chosen, !pinned))}>
                    ${pinned ? "Unpin" : "Pin"}
                </button>`
            }
            ${
                unread.length > 0 &&
                html`<button
                    class="button"
                    onClick=${done(() => app().markRead(unread.map(({ id }) => id)))}
                >
                    Mark read
                </button>`
            }
            ${app()
                .actions()
                .map(
                    (action) =>
                        html`<button
                            key=${action.key}
                            class="button"
                            title=${`${action.title} (${action.module})`}
                            onClick=${done(() => action.run(chosen))}
                        >
                            ${action.label}
                        </button>`,
                )}
            <button
                class="select-clear"
                title="Clear the selection (Esc)"
                aria-label="Clear the selection"
                onClick=${onClear}
            >
                <${Icon} name="close" size=${14} />
            </button>
        </div>`;
    }

    function GroupHead({ group, folded, foldable, count, canSteer, detail, onToggle }) {
        const needs = group.slot === "needs";
        // A folded group hides its rows' marks: say when one waits for the person or its run failed.
        const trouble =
            folded &&
            group.hidden
                .map((session) => session.mark.shape)
                .find((shape) => shape === "waiting" || shape === "failed");
        const waits = trouble === "waiting";
        const name = group.workspace
            ? html`<${WorkspaceMark} item=${group.workspace} /><b
                      title=${group.workspace.folders.map(short).join("\n")}
                      >${group.workspace.name}</b
                  >`
            : group.path !== undefined
              ? html`<${FolderName} path=${short(group.path)} />`
              : html`<b>${needs && !canSteer ? "Needs attention" : group.label}</b>`;

        return html`<${foldable ? "button" : "div"}
            class=${`group-head ${needs ? "attn" : ""}`}
            data-part="session-group-head"
            onClick=${foldable ? onToggle : undefined}
            aria-expanded=${foldable ? !folded : undefined}
        >
            <span class="group-name" data-part="session-group-name">${name}</span>
            ${
                trouble &&
                html`<span
                    class=${`group-trouble ${trouble}`}
                    role="img"
                    aria-label=${waits ? "A session is waiting" : "A session failed"}
                    title=${waits ? "A session here is waiting" : "A session here failed"}
                ></span>`
            }
            ${
                // The same number as the list's head tells nothing, unless it stands for folded rows.
                !group.workspace &&
                (folded || group.hidden.length !== count) &&
                html`<span class="group-count" data-part="session-group-count">
                    ${group.hidden.length}
                </span>`
            }
            ${detail && html`<span class="priority-detail">${detail}</span>`}
            ${foldable && html`<${Icon} name="down" size=${11} />`}
        <//>`;
    }

    /** What a group's head offers to do with all of it. */
    function actionOf(group, searching) {
        if (group.slot === "needs") {
            const failed = group.sessions.filter(({ dismissible }) => dismissible);

            return failed.length > 1
                ? {
                      label: `Dismiss ${failed.length} failed`,
                      run: () => app().dismiss(failed.map(({ id }) => id)),
                  }
                : undefined;
        }

        if (group.slot === "ready") {
            return {
                label: "Mark all read",
                run: () => app().markRead(group.sessions.map(({ id }) => id)),
            };
        }

        return group.workspace && !searching
            ? {
                  label: html`<${Icon} name="chevron" size=${13} />`,
                  title: `Show only ${group.workspace.name}`,
                  run: () => app().showWorkspace(group.workspace.id),
              }
            : undefined;
    }

    /**
     * `model` and `actions` are those of the app's `sessions` view, or of its index, which has a `scope`: all sessions,
     * those pinned or at work, those that need the person, or a lead's family, a page at a time.
     */
    return function Rows({ model, actions }) {
        const facts = useFacts();
        const extras = useExtras();
        const minute = useMinute();
        const { scope, query } = model;
        const index = scope !== undefined;
        const needle = needleOf(query);
        const searching = needle !== "";
        const { openId, grouped, workspace, canSteer } = facts;
        const tab = index ? "index" : tabsOf(facts, model.tab).tab;
        const sessions = useMemo(
            () => (index ? facts.sessions : sessionsOf(facts, needle)),
            [facts.sessions, workspace?.id, searching],
        );
        const nodes = familiesOf(sessions);
        const today = useMemo(todayStart, [minute]);
        const box = useRef(null);

        // ─── What the list keeps for the next one to draw it ───
        const kept = useRef(null);

        kept.current ??= { scroll: {}, ...model.kept };

        const note = (patch) => {
            Object.assign(kept.current, patch);
            actions.keep(patch);
        };

        const scroll = kept.current.scroll;
        const scrollKey = searching ? "matches" : tab;
        const [filter, setFilter] = useState(model.kept?.filter ?? "all");
        const [sort, setSort] = useState(model.kept?.sort ?? "new");
        // Another search starts at its first page.
        const [turned, turn] = useState({ query, page: model.kept?.page ?? 0 });
        const page = turned.query === query ? turned.page : 0;
        const [expanded, setExpanded] = useState(() => new Set(model.kept?.folds ?? []));
        const typed = useRef({ query, at: 0 });

        if (typed.current.query !== query) {
            typed.current = { query, at: performance.now() };

            if (!index) {
                scroll.matches = 0;
            }
        }

        // ─── What shows ───
        const [closed, setClosed] = useState(readClosed);
        const [asking, setAsking] = useState(null);
        const [allNeeds, setAllNeeds] = useState(false);
        const [moved, setMoved] = useState(null);
        const [focusReview, setFocusReview] = useState(null);
        const held = useRef({ id: null, slot: null, asked: false });
        const slots = useRef(new Map());
        const archived = index ? filter === "archived" : tab === "archived";
        const byWorkspace = grouped && !workspace;
        const folderOf = byWorkspace ? (session) => session.workspace : undefined;

        const listFor = (words) => {
            const keeps = app().filter();
            const matches = (session, text) =>
                isMatch(session, text, app().words(session.id), short);

            if (index) {
                return indexList(sessions, {
                    ...{ scope, filter, sort, page, keeps, matches },
                    needle: words,
                });
            }

            if (words) {
                return searchList(sessions, { archived, needle: words, keeps, matches });
            }

            if (tab === "priority") {
                if (held.current.id !== openId) {
                    held.current = {
                        id: openId,
                        slot: slots.current.get(openId) ?? null,
                        asked: false,
                    };
                }

                held.current.asked ||= sessions.some(
                    ({ id, needsYou }) => id === openId && needsYou === "ask",
                );
            }

            const list = tabList(sessions, {
                ...{ tab, keeps, today, expanded, folderOf },
                pinned: facts.pinned,
                open: openId,
                held: held.current,
                workspaces: byWorkspace ? facts.workspaces : null,
            });

            if (tab === "priority") {
                slots.current = new Map(
                    list.groups.flatMap((group) =>
                        group.sessions.map(({ id }) => [id, group.slot]),
                    ),
                );
            }

            return list;
        };

        const from = [facts, sessions, tab, today, expanded, filter, sort, page];
        // The list as it is with no search (`base`), and a search's matches (`found`): a search keeps the list, hidden.
        const base = useMemo(
            () => (index && searching ? null : listFor("")),
            [...from, index && searching],
        );
        const found = useMemo(() => (searching ? listFor(needle) : null), [...from, needle]);
        const { shown, groups, at = 0, last = 0 } = found ?? base;
        const shownIds = useMemo(() => new Set(shown.map(({ id }) => id)), [shown]);
        const expand = useMemo(() => {
            const sameFolder = tab === "folders";

            return !index && !searching && (sameFolder || tab === "recent")
                ? {
                      ...{ expanded, shownIds, sameFolder, folderOf },
                      exclude: sameFolder ? new Set(facts.pinned) : null,
                  }
                : null;
        }, [searching, tab, expanded, shownIds, facts.pinned, byWorkspace]);
        const onlyQuiet =
            tab === "priority" && base.groups.length === 1 && base.groups[0].slot === "quiet";

        const isClosed = (key) =>
            key !== "flat" &&
            (closed.has(key) ||
                (FOLDED_AT_FIRST.has(key) &&
                    !(key === "priority:quiet" && onlyQuiet) &&
                    !closed.has(`!${key}`)));

        const viewOf = (group, all = allNeeds) =>
            groupView(group, { nodes, shownIds, asking, all, expand });

        // Expand and sort a family once, not again for each frame that draws another batch of its rows.
        const views = useMemo(
            () => new Map(groups.map((group) => [group, viewOf(group)])),
            [groups, asking, allNeeds, expand],
        );
        const total = groups.reduce((sum, group) => sum + views.get(group).sessions.length, 0);
        // The list's own groups, and their sections as last drawn: a search hides them, and they stay as they were until
        // it ends.
        const under = useRef({ searching: false, list: null, sections: null }).current;

        if (!searching) {
            under.list = { groups, views, expand };
        } else if (base && under.list === null) {
            // It opened with a search in place.
            const baseIds = new Set(base.shown.map(({ id }) => id));

            under.list = {
                groups: base.groups,
                views: new Map(
                    base.groups.map((group) => [
                        group,
                        groupView(group, { nodes, shownIds: baseIds, asking, all: allNeeds }),
                    ]),
                ),
                expand: null,
            };
        }

        const visible = useRef([]);

        visible.current = useMemo(
            () =>
                groups.flatMap((group) =>
                    isClosed(group.key) ? [] : views.get(group).sessions.map(({ id }) => id),
                ),
            [groups, closed, views, onlyQuiet],
        );

        // ─── What a tap, a click, or a key does ───
        const selection = useSelection(pocket, {
            ...{ app, box, visible, openId },
            rows() {
                const rows = new Set(
                    groups.flatMap((group) => views.get(group).sessions.map(({ id }) => id)),
                );

                return shown.map(({ id }) => id).filter((id) => rows.has(id));
            },
            hasMenu: (id) => canSteer || nodes.get(id)?.session.archived === false,
            open(id) {
                if (index) {
                    note({ focus: id, scroll: box.current.scrollTop });
                }

                actions.open(id);
            },
        });
        const { selected, chosen, tapping, clear } = selection;
        const stopFold = useRef(null);
        const foldAnchor = useRef(null);

        const toggleFamily = (id, button) => {
            const before = !isStill() && foldPositions(button, box.current);

            stopFold.current?.();
            foldAnchor.current = { button, id, top: button.getBoundingClientRect().top, before };

            const next = new Set(expanded);

            if (!next.delete(id)) {
                next.add(id);
            }

            setExpanded(next);
            note({ folds: [...next] });
        };

        const answered = (id, more) => {
            const waiting = base.groups
                .filter((group) => group.slot === "needs")
                .flatMap((group) => group.sessions)
                .find((session) => session.id !== id && session.waits?.calls > 0);
            const next = more ? id : (waiting?.id ?? null);

            setMoved(id);
            setTimeout(() => setMoved((now) => (now === id ? null : now)), GLOW_MS);
            setAsking(next);
            setFocusReview(next ?? "list");
        };

        // Rows' handlers stay the same from draw to draw, so that a row draws again only when what it shows changes.
        // They call this draw's.
        const latest = useRef(null);

        latest.current = {
            ...{ pick: selection.pick, select: selection.select, menu: selection.menu },
            ...{ answered, toggleFamily },
            review: (id) => setAsking((now) => (now === id ? null : id)),
            lead(id) {
                clear();
                actions.open(id);
            },
        };
        const [on] = useState(() =>
            Object.freeze(
                Object.fromEntries(
                    Object.keys(latest.current).map((name) => [
                        name,
                        (...args) => latest.current[name](...args),
                    ]),
                ),
            ),
        );

        const toggleGroup = (key) => {
            const next = new Set(closed);

            if (isClosed(key)) {
                next.delete(key);
                next.add(`!${key}`);
            } else {
                next.add(key);
                next.delete(`!${key}`);
            }

            localStorage.setItem(CLOSED_KEY, JSON.stringify([...next]));
            setClosed(next);
        };

        const slideIn = (direction) => {
            if (box.current && !isStill()) {
                box.current.dataset.switch = direction;
            }
        };

        const turnTo = (next) => {
            if (next < 0 || next > last) {
                return;
            }

            slideIn(next === page ? "filter" : next < page ? "left" : "right");
            note({ page: next, focus: null, scroll: 0 });
            box.current.scrollTop = 0;
            turn({ query, page: next });
        };

        // ─── Where the list stands ───
        useLayoutEffect(() => {
            if (!index) {
                box.current.scrollTop = scroll[scrollKey] ?? 0;
            }
        }, [tab, query]);

        // The index comes back as it was: its page, its place, and the session the person went to.
        useLayoutEffect(() => {
            if (!index) {
                return;
            }

            const { focus, seek } = kept.current;
            const target =
                focus !== null && box.current.querySelector(`[data-id="${focus}"] > .session`);
            const place = seek ? shown.findIndex(({ id }) => id === focus) : -1;

            box.current.scrollTop = scroll;
            (target || box.current.closest(".sessions").querySelector(".family-heading"))?.focus({
                preventScroll: true,
            });
            note({ seek: false });

            if (place >= PAGE_SIZE) {
                turn({ query, page: Math.floor(place / PAGE_SIZE) });
            }
        }, []);
        useLayoutEffect(() => {
            if (index) {
                note({ page });
            }
        }, [page]);
        useEffect(() => {
            if (index && kept.current.focus !== null) {
                box.current.querySelector(`[data-id="${kept.current.focus}"] > .session`)?.focus();
            }
        }, [page]);

        const before = useRef({ tab, workspace: workspace?.id, grouped });

        // Another tab or workspace is another list, with nothing selected.
        useLayoutEffect(() => {
            const was = before.current;

            before.current = { tab, workspace: workspace?.id, grouped };

            // Appearance's choice opens the tab that shows it.
            if (was.grouped !== grouped && !index) {
                actions.show(tabOfGroup(facts.group));
            }

            if (was.workspace !== workspace?.id) {
                clear();
                slideIn("filter");

                if (!index) {
                    Object.assign(scroll, { recent: 0, priority: 0, folders: 0, archived: 0 });
                    note({ scroll });
                    box.current.scrollTop = 0;
                }
            } else if (was.tab !== tab) {
                const place = (id) => TABS.findIndex(([name]) => name === id);

                clear();
                scroll.matches = 0;
                slideIn(place(tab) < place(was.tab) ? "left" : "right");
            }
        }, [tab, workspace?.id, grouped]);

        // An opened family stays under the finger, and its neighbors slide.
        useLayoutEffect(() => {
            const anchor = foldAnchor.current;

            foldAnchor.current = null;

            if (!anchor) {
                return undefined;
            }

            const button = anchor.button.isConnected
                ? anchor.button
                : [...box.current.querySelectorAll(`[data-family-toggle="${anchor.id}"]`)].find(
                      (each) => !each.closest('[data-key="linked-shortcuts"]'),
                  );

            if (!button) {
                return undefined;
            }

            box.current.scrollTop += button.getBoundingClientRect().top - anchor.top;

            if (anchor.before && !isStill()) {
                stopFold.current = slideFold(button, box.current, anchor.before);
            }

            return () => stopFold.current?.();
        }, [expanded, tab, query]);

        // ─── Calls that wait ───
        useEffect(() => {
            if (
                asking !== null &&
                !facts.sessions.some(({ id, waits }) => id === asking && waits?.calls > 0)
            ) {
                setAsking(null);
            }
        }, [facts.sessions]);
        useEffect(() => {
            if (focusReview === null) {
                return undefined;
            }

            const target = box.current.querySelector(
                focusReview === "list" ? FIRST_SESSION : `[data-review="${focusReview}"]`,
            );

            if (target) {
                target.focus();
                setFocusReview(null);

                return undefined;
            }

            // Not drawn yet (the list has not heard of the answer): each draw looks again, and later the list takes the
            // focus, so it never stays on a button that went away.
            const timer = setTimeout(() => {
                (box.current?.querySelector(FIRST_SESSION) ?? box.current)?.focus();
                setFocusReview(null);
            }, FOCUS_WAIT_MS);

            return () => clearTimeout(timer);
        }, [focusReview, groups]);

        // ─── A screenful at once, and the rest a frame's worth at a time ───
        const fills = useRef(null);
        const [, grow] = useState(0);
        const startFill = (key) => ({
            rows: firstRows() + Math.ceil(((index ? scroll : scroll[key]) || 0) / ROW_FLOOR),
        });

        if (fills.current?.tab !== tab) {
            fills.current = { tab, base: startFill(tab), matches: null };
        }

        fills.current.matches = searching ? (fills.current.matches ?? startFill("matches")) : null;

        useLayoutEffect(() => {
            const fill = searching ? fills.current.matches : fills.current.base;

            if (fill.rows >= total) {
                fill.rows = Math.max(firstRows(), total);

                return undefined;
            }

            let frame = 0;

            const more = () => {
                frame = requestAnimationFrame(() => {
                    fill.rows += ROWS_PER_FRAME;
                    grow((count) => count + 1);
                });
            };

            const typing = searching ? typed.current.at + TYPING_PAUSE - performance.now() : 0;
            const timer = typing > 0 ? setTimeout(more, typing) : more();

            return () => {
                clearTimeout(timer);
                cancelAnimationFrame(frame);
            };
        });

        // What the search matched, marked again after each draw, as rows come and go.
        const marks = useRef([]);

        useLayoutEffect(() => mark?.(box.current, needle, marks.current));
        useEffect(() => () => mark?.(null, "", marks.current), []);

        // ─── Drawing ───
        const rowActions = useMemo(
            () =>
                app()
                    .actions()
                    .filter((action) => action.row)
                    .slice(0, ROW_ACTIONS_MAX),
            [app().actions()],
        );
        const numbers = new Map(
            app()
                .order()
                .slice(0, 9)
                .map((id, place) => [id, place]),
        );
        const repeated = useMemo(
            () => (searching ? repeatedTitles(sessions, archived) : new Set()),
            [sessions, archived, searching],
        );
        const count = useMemo(
            () => sessions.filter((session) => !session.archived).length,
            [sessions],
        );
        // Rows as each view last drew them, with what each was drawn from. One whose props are as they were is the same
        // node again, which Preact passes over: a key in the search, or the next frame's rows, then costs nothing for
        // the hundreds of rows that stay.
        const drawnRows = useRef({ base: new Map(), matches: new Map() }).current;

        /** A view's rows of this draw: `node(key, component, props)`. A row's place counts only as it comes. */
        const rowsOf = (view) => {
            const was = drawnRows[view];
            const now = new Map();

            drawnRows[view] = now;

            return (key, component, props) => {
                const old = was.get(key);
                const same = old && sameValues({ ...old.props, index: props.index }, props);

                now.set(
                    key,
                    same ? old : { props, node: html`<${component} key=${key} ...${props} />` },
                );

                return now.get(key).node;
            };
        };

        const rowProps = (item, place, group, words) => {
            const { session, depth, branches, crumb } = item;
            const { id } = session;
            const node = nodes.get(id);
            const shortcut = group.key === "linked-shortcuts";
            const kids = index || words ? null : session.kids;
            const canExpand =
                !words &&
                Boolean(under.list?.expand) &&
                !shortcut &&
                kids > 0 &&
                hasInlineChildren(node, under.list.expand);
            const trail = (index || words || shortcut) && breadcrumb(node);
            const hit = words ? hitOf(session, words, app().words(id), short) : undefined;
            const details = [
                index && session.archived && "Archived",
                (index || shortcut) && session.pinned && "Pinned",
                index && session.needsYou === "ask" && "Waiting",
                trail ||
                    (index && short(session.cwd)) ||
                    // Two matches of one title in two folders: which is which.
                    (words && !hit && repeated.has(session.title) && session.folder),
            ]
                .filter(Boolean)
                .join(" · ");

            return {
                session,
                index: place,
                on,
                slot: group.slot,
                depth,
                // The same array for the same lines.
                branches: branches.length === 0 ? branches : linesOf(branches),
                crumb,
                details,
                hit,
                needle: mark ? undefined : words,
                number: numbers.get(id),
                ago: app().ago(session.at),
                limit: session.limitedUntil === null ? undefined : app().when(session.limitedUntil),
                chips: app().chips(id),
                showTags: facts.details || index,
                rowDetails: facts.details,
                folders: tab === "folders" && !words,
                acts: rowActions,
                extras,
                kids,
                canExpand,
                familyExpanded: canExpand && expanded.has(id),
                selected: selected.has(id),
                open: id === openId,
                glow: moved === id && group.slot !== "needs",
                asking: asking === id && group.slot === "needs",
            };
        };

        /** The groups of one view, with the rows its fill has drawn so far. */
        const sectionsOf = (view, words) => {
            const list = view === "base" ? under.list : { groups, views };
            const node = rowsOf(view);
            let place = 0;

            return list.groups.map((group) => {
                const { items, sessions: rows, hidden } = list.views.get(group);
                const first = place;
                const folded = isClosed(group.key);
                const needs = group.slot === "needs";
                const action = actionOf(group, Boolean(words));

                place += rows.length;

                const head =
                    (group.key !== "flat" || (!index && (words || archived))) &&
                    html`<${GroupHead}
                        group=${group}
                        folded=${folded}
                        foldable=${
                            // Needs you does not fold: what waits there must show.
                            group.key !== "flat" && !needs
                        }
                        count=${count}
                        canSteer=${canSteer}
                        detail=${action ? null : group.detail}
                        onToggle=${() => toggleGroup(group.key)}
                    />`;
                const more = hidden > 0 || (needs && allNeeds && viewOf(group, false).hidden > 0);

                return html`<section
                    class=${`session-group ${folded ? "closed" : ""} ${view === "base" && searching ? "kept" : ""}`}
                    data-part="session-group"
                    data-group=${group.slot}
                    data-key=${group.key}
                    key=${`${view}:${tab}:${group.key}`}
                >
                    ${
                        action
                            ? html`<div class="group-bar" data-part="session-group-bar">
                                  ${head}
                                  <button
                                      class="group-action"
                                      data-part="session-group-action"
                                      title=${action.title}
                                      aria-label=${action.title}
                                      onClick=${action.run}
                                  >
                                      ${action.label}
                                  </button>
                              </div>`
                            : head
                    }
                    <div class="group-body" inert=${folded}>
                        <div>
                            ${firstItems(items, Math.max(0, fills.current[view].rows - first)).map(
                                (item, row) =>
                                    item.kind === "row"
                                        ? node(
                                              `${group.key}:${item.session.id}`,
                                              SessionRow,
                                              rowProps(item, first + row, group, words),
                                          )
                                        : item.kind === "lead"
                                          ? node(`lead:${item.session.id}`, LeadRow, {
                                                session: item.session,
                                                on,
                                            })
                                          : html`<${MoreRow}
                                                key=${`more:${item.opener ?? item.lead.id}`}
                                                item=${item}
                                            />`,
                            )}
                            ${
                                more &&
                                html`<button
                                    class="more-needs"
                                    data-part="session-more"
                                    onClick=${() => setAllNeeds(hidden > 0)}
                                >
                                    ${hidden > 0 ? `Show ${hidden} more` : "Show fewer"}
                                </button>`
                            }
                        </div>
                    </div>
                </section>`;
            });
        };

        if (base && !(searching && under.searching)) {
            under.sections = sectionsOf("base", "");
        }

        under.searching = searching;

        const filtered = app()
            .filters()
            .some((each) => each.on);
        const linked = !searching && sessions.some(({ parentId }) => parentId !== null);

        return html`
            ${
                index &&
                html`<${IndexFilters}
                    scope=${scope}
                    filter=${filter}
                    sort=${sort}
                    total=${shown.length}
                    at=${at}
                    onFilter=${(next) => {
                        note({ filter: next });
                        setFilter(next);
                        turnTo(0);
                    }}
                    onSort=${(next) => {
                        note({ sort: next });
                        setSort(next);
                        turnTo(0);
                    }}
                />`
            }
            <div
                class=${`session-items ${tapping ? "tap-selecting" : ""}`}
                ref=${box}
                tabindex="-1"
                onAnimationEnd=${(event) => {
                    if (event.currentTarget === event.target) {
                        delete event.currentTarget.dataset.switch;
                    }
                }}
                onKeyDown=${moveFocus}
                onScroll=${(event) => {
                    const { scrollTop } = event.currentTarget;

                    if (index) {
                        note({ scroll: scrollTop });
                    } else {
                        scroll[scrollKey] = scrollTop;
                        note({ scroll });
                    }
                }}
                onFocusIn=${(event) => {
                    const row = index && event.target.closest(".session-row[data-id]");

                    if (row) {
                        note({ focus: Number(row.dataset.id) });
                    }
                }}
            >
                ${
                    !index &&
                    workspace &&
                    !searching &&
                    !archived &&
                    html`<${NeedsElsewhere} facts=${facts} onOpen=${actions.open} />`
                }
                ${
                    !index &&
                    (searching || (tab === "recent" && !grouped && linked)) &&
                    html`<${Routes}
                        key=${searching ? "filter" : "shortcuts"}
                        query=${query}
                        searching=${searching}
                        counts=${base}
                    />`
                }
                ${
                    shown.length === 0 &&
                    html`<${Empty}
                        index=${index}
                        searching=${searching}
                        filtered=${filtered}
                        archived=${archived}
                        first=${
                            !index &&
                            !searching &&
                            !archived &&
                            !filtered &&
                            !workspace &&
                            sessions.length === 0 &&
                            Boolean(actions.newSession)
                        }
                        indexOpen=${facts.indexOpen}
                        actions=${actions}
                    />`
                }
                ${
                    tab === "priority" &&
                    !searching &&
                    shown.length > 0 &&
                    !groups.some((group) => group.slot === "needs") &&
                    html`<div class="priority-clear" data-part="session-clear">
                        <${Icon} name="check" size=${13} />
                        <span>${canSteer ? "Nothing needs you" : "Nothing needs attention"}</span>
                    </div>`
                }
                ${found && shown.length > 0 && sectionsOf("matches", needle)}
                ${base && under.sections}
            </div>
            ${index && last > 0 && html`<${Pager} at=${at} last=${last} onTurn=${turnTo} />`}
            ${chosen.length > 0 && html`<${SelectBar} facts=${facts} chosen=${chosen} onClear=${clear} />`}
        `;
    };
}

/** The lines beside a row, one array for each shape: a row that got the same one does not draw again for it. */
const lines = new Map();

function linesOf(branches) {
    const key = branches.map(Number).join("");

    if (!lines.has(key)) {
        lines.set(key, branches);
    }

    return lines.get(key);
}
