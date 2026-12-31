// The workspace menus: the switcher, and where a new session starts; and the sheet that makes or edits a workspace.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { sessionStarted } from "../extension-ui.js";
import { attempt } from "../notices.js";
import {
    listRow,
    screenRows,
    replaces,
    sectionsBody,
    sheetBody,
    useOpenSheet,
    useScreenIds,
} from "../screen-view.js";
import { needOf } from "../sessions.js";
import { actions, canSteer, closeSheet, navigate, openSheet, scoped, store } from "../store.js";
import {
    anchorStyle,
    html,
    Icon,
    popAnchor,
    ResetView,
    scrimPress,
    Sheet,
    shortPath,
    usePicker,
} from "../ui.js";
import { movedTo, rowCount, usedFolders } from "../workspaces-model.js";
import {
    countOf,
    currentWorkspace,
    deleteWorkspace,
    listWorkspaces,
    newId,
    saveWorkspace,
    showWorkspace,
    WorkspaceMark,
} from "../workspaces.js";
import { nameOf } from "./paths.js";

const FROM_TITLE = () => popAnchor(".workspace-title", 300);
/** From this many on, a list has a search. */
const MANY = 11;

export const WHAT = "A workspace is a name for one or more folders.";

const matches = (text, query) => text.toLowerCase().includes(query.trim().toLowerCase());

/** A folder's path on one line: a long one gives way before its last part does. */
function Path({ folder }) {
    const path = shortPath(folder, store.state.server?.home);
    const at = path.lastIndexOf("/");

    return html`<span class="workspace-path" title=${path}>
        ${at > 0 && html`<span>${path.slice(0, at + 1)}</span>`}<b>${path.slice(at + 1) || path}</b>
    </span>`;
}

/** A menu under what opened it. Arrows go through it, Enter picks; `search`: what its field finds. */
function Menu({ type, label, from, search, children, foot, describe }) {
    const open = useOpenSheet(type);
    const box = useRef(null);
    const list = useRef(null);
    const field = useRef(null);
    const anchor = usePicker(box, field, list, from);

    const onKeyDown = (event) => {
        const typing = event.target === field.current;
        const items = [...box.current.querySelectorAll(".workspace-item")];
        // Edit, beside a workspace, is a Tab away.
        const at = items.indexOf(
            document.activeElement.closest(".workspace-row")?.firstElementChild ??
                document.activeElement,
        );
        const to = {
            ArrowDown: (at + 1) % items.length,
            ArrowUp: at < 1 ? items.length - 1 : at - 1,
            ...(typing ? {} : { Home: 0, End: items.length - 1 }),
        }[event.key];

        if (to !== undefined) {
            event.preventDefault();
            items[to]?.focus();
        } else if (event.key === "Enter" && typing) {
            event.preventDefault();

            // The first match, once there is something to match.
            if (search.value.trim() !== "") {
                list.current.querySelector("[data-match]")?.click();
            }
        }
    };

    // Opens where the person is: a long list has the current one far down.
    useEffect(() => {
        list.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
    }, []);

    return html`<div class="overlay pop-overlay" onMouseDown=${scrimPress(closeSheet)}>
        <section
            class=${`pop-menu workspace-menu ${anchor ? (anchor.down ? "down" : "") : "free"}`}
            data-part="workspace-menu"
            style=${anchorStyle(anchor)}
            ref=${box}
            role="dialog"
            aria-modal="true"
            aria-label=${label}
            onKeyDown=${onKeyDown}
        >
            ${
                search &&
                html`<label class="workspace-search">
                    <${Icon} name="search" size=${14} />
                    <input
                        ref=${field}
                        value=${search.value}
                        placeholder=${search.label}
                        aria-label=${search.label}
                        autocomplete="off"
                        spellcheck="false"
                        onInput=${(event) => search.set(event.currentTarget.value)}
                    />
                </label>`
            }
            <div class="workspace-menu-list" ref=${list} tabindex="-1">
                ${sheetBody(open, label, closeSheet, children, describe)}
            </div>
            ${foot && html`<div class="workspace-menu-foot">${foot}</div>`}
            <${ResetView} type=${type} />
        </section>
    </div>`;
}

const needing = (sessions) =>
    sessions.reduce((sum, session) => sum + (!session.archived && needOf(session) ? 1 : 0), 0);

export function WorkspaceSwitcher() {
    const current = currentWorkspace();
    const workspaces = listWorkspaces();
    const [query, setQuery] = useState("");
    const idOf = useScreenIds();
    const found = workspaces.filter((item) => matches(item.name, query));

    const pick = (id) => {
        showWorkspace(id);
        navigate(null);
        closeSheet();
    };

    const idOfRow = (id) => (id === null ? "all" : idOf(id));

    const row = (id, name, needs, mark) => {
        const on = id === (current?.id ?? null);
        const says = needs === 1 ? "1 needs you" : `${needs} need you`;

        return listRow(
            idOfRow(id),
            html`<div class="workspace-row" key=${id ?? "all"}>
        <button
            class="workspace-item"
            data-match=${id === null ? undefined : true}
            aria-current=${on ? "true" : undefined}
            aria-label=${needs > 0 ? `${name}, ${says}` : name}
            title=${name}
            onClick=${() => pick(id)}
        >
            ${mark}
            <span class="workspace-item-name">${name}</span>
            ${needs > 0 && html`<span class="workspace-needs" title=${says}>${needs}</span>`}
        </button>
        ${
            id !== null &&
            html`<button
                class="icon-button small workspace-edit"
                aria-label=${`Edit ${name}`}
                title=${`Edit ${name}`}
                onClick=${() => openSheet({ type: "workspace", id })}
            >
                <${Icon} name="sliders" size=${14} />
            </button>`
        }
        </div>`,
        );
    };

    const every = row(
        null,
        "All sessions",
        needing(store.state.sessions),
        html`<span class="workspace-mark all" aria-hidden="true">
            <${Icon} name="grid" size=${11} />
        </span>`,
    );
    const each = (item) =>
        row(item.id, item.name, needing(item.sessions), html`<${WorkspaceMark} item=${item} />`);

    // The names stay here: a person's own view gets how many sessions of each need them, and which one is open.
    const describe = () => {
        const whole = { id: null, sessions: store.state.sessions };
        const { list, parts, required, find, name } = screenRows(
            "workspace",
            query.trim() === "" ? [whole, ...found] : found,
            (item) => ({
                id: idOfRow(item.id),
                all: item === whole,
                current: item.id === (current?.id ?? null),
                needs: needing(item.sessions),
            }),
            (item) => (item === whole ? every : each(item)),
            (item) => [item === whole ? "All sessions" : item.name],
        );

        return {
            model: { workspaces: list },
            actions: {
                choose: (id) => {
                    const item = find(id);

                    if (item) {
                        pick(item.id);
                    }
                },
            },
            parts,
            required,
            name,
        };
    };

    return html`<${Menu}
        type="workspaces"
        describe=${describe}
        label="Change workspace"
        from=${FROM_TITLE}
        search=${
            workspaces.length >= MANY && { value: query, set: setQuery, label: "Find a workspace" }
        }
        foot=${html`
            <button class="workspace-item" onClick=${() => openSheet({ type: "workspace" })}>
                <${Icon} name="plus" size=${15} />
                <span class="workspace-item-name">New workspace</span>
            </button>
            ${
                current &&
                html`<button
                    class="workspace-item"
                    onClick=${() => openSheet({ type: "workspace", id: current.id })}
                >
                    <${Icon} name="sliders" size=${15} />
                    <span class="workspace-item-name">Edit ${current.name}</span>
                </button>`
            }
        `}
    >
        ${
            query.trim() === "" &&
            html`${every}
                <hr />`
        }
        ${found.map(each)}
        ${found.length === 0 && html`<p class="workspace-none">No workspace has that name.</p>`}
    <//>`;
}

const startIn = (cwd, fromList) =>
    attempt(async () => {
        const { id } = await actions.createSession(cwd);

        navigate(id);

        // New in the session list: extensions' filters that are on can make it meet them.
        if (fromList) {
            sessionStarted(id);
        }
    });

export function WorkspaceStart({ id, from, fromList }) {
    const idOf = useScreenIds();
    const item = listWorkspaces().find((each) => each.id === id);

    if (!item) {
        return null;
    }

    const start = (folder) => {
        closeSheet();
        startIn(folder, fromList);
    };

    const row = (folder) =>
        listRow(
            idOf(folder),
            html`<button key=${folder} class="workspace-item" onClick=${() => start(folder)}>
                <${Icon} name="folder" size=${15} />
                <${Path} folder=${folder} />
            </button>`,
        );

    const describe = () => {
        const { list, parts, required, find, name } = screenRows(
            "folder",
            item.folders,
            (folder) => ({ id: idOf(folder) }),
            row,
            (folder) => [shortPath(folder, store.state.server?.home)],
        );

        return {
            model: { folders: list },
            actions: {
                choose: (one) => {
                    const folder = find(one);

                    if (folder && canSteer() && !scoped()) {
                        start(folder);
                    }
                },
            },
            parts,
            required,
            name,
        };
    };

    return html`<${Menu}
        type="workspace-start"
        describe=${describe}
        label=${`New session in ${item.name}`}
        from=${() => popAnchor(from, 300)}
        foot=${html`<button
            class="workspace-item"
            onClick=${() =>
                openSheet({ type: "cwd", mode: "new", start: item.folders[0], fromList })}
        >
            <${Icon} name="more" size=${15} />
            <span class="workspace-item-name">Another folder or a worktree…</span>
        </button>`}
    >
        <p class="workspace-menu-title">
            New session in <${WorkspaceMark} item=${item} /> <b>${item.name}</b>
        </p>
        ${item.folders.map(row)}
        ${item.folders.length === 0 && html`<p class="workspace-none">It has no folders yet.</p>`}
    <//>`;
}

/**
 * New and Edit: a name, its folders with check marks, and what comes of it before it is saved. The sheet keeps only what
 * the person changed (`draft`, which another sheet for a folder gives back), over the workspace as it is now: a change on
 * another device shows here, and stays.
 */
export function WorkspaceSheet({ id, draft }) {
    const open = useOpenSheet("workspace");
    const { sessions, server } = store.state;
    const list = listWorkspaces();
    const live = list.find((each) => each.id === id);
    // As it was at first: one that is gone meanwhile stays what the person edits, and the server refuses it.
    const [opened] = useState(
        draft?.opened ??
            (live && { id, name: live.name, folders: live.folders, named: live.named }),
    );
    const item = live ?? opened;
    const [made] = useState(draft?.made ?? newId);
    const home = server?.home;
    // `typed`: the name in the field, and the one it had when the person began to type.
    const [typed, setTyped] = useState(draft?.typed ?? null);
    const [add, setAdd] = useState(draft?.add ?? []);
    const [remove, setRemove] = useState(draft?.remove ?? []);
    const name = typed?.now ?? item?.name ?? "";
    const own = item?.folders ?? [];
    const folders = [...new Set([...own.filter((each) => !remove.includes(each)), ...add])];
    const [query, setQuery] = useState("");
    // How many places the person moved it.
    const [moved, setMoved] = useState(draft?.moved ?? 0);
    const [busy, setBusy] = useState(false);
    const field = useRef(null);

    // Its own first, then every folder in use, the newest first, in an order that stays while the person picks.
    const first = useMemo(
        () => [
            ...new Set([
                ...(draft?.add ?? []),
                ...(item?.folders ?? []),
                ...list.flatMap((each) => each.folders),
                ...usedFolders(sessions),
            ]),
        ],
        [],
    );
    const owner = useMemo(
        () =>
            new Map(
                list
                    .filter((each) => each.named && each.id !== id)
                    .flatMap((each) => each.folders.map((folder) => [folder, each])),
            ),
        [list],
    );
    const usual = folders.length > 0 ? nameOf(folders[0], home) : "";
    const count = useMemo(() => rowCount(sessions, folders), [sessions, folders.join("\n")]);
    const called = name.trim() || usual;
    const taken = list.some(
        (each) => each.named && each !== item && each.name.toLowerCase() === called.toLowerCase(),
    );
    const ready = folders.length > 0 && !taken && !busy;
    const emptied = [...new Set(folders.map((folder) => owner.get(folder)).filter(Boolean))].filter(
        (each) => each.folders.every((folder) => folders.includes(folder)),
    );
    const at = list.indexOf(item);
    const spot = Math.max(0, Math.min(list.length - 1, at + moved));
    // The list without this one: who is above it at `spot`.
    const above = list.filter((each) => each !== item)[spot - 1];
    // One that another device added meanwhile comes last.
    const rows = [...new Set([...first, ...folders])];
    const shown = rows.filter((folder) => matches(shortPath(folder, home), query));

    useEffect(() => {
        if (!matchMedia("(pointer: coarse)").matches) {
            field.current?.focus();
            field.current?.select();
        }
    }, []);

    const toggle = (folder) => {
        const on = folders.includes(folder);
        const rest = (paths) => paths.filter((each) => each !== folder);

        setAdd(on || own.includes(folder) ? rest(add) : [...add, folder]);
        setRemove(on && own.includes(folder) ? [...remove, folder] : rest(remove));
    };

    const addFolder = () => {
        const workspace = { id, draft: { opened, made, typed, add, remove, moved } };

        // Back from the picker shows this sheet as it was opened last: open it with what the person did.
        openSheet({ type: "workspace", ...workspace });
        openSheet({ type: "cwd", mode: "pick", workspace });
    };

    const save = async (event) => {
        event.preventDefault();

        if (!ready) {
            return;
        }

        setBusy(true);
        const ids = list.map((each) => (each === item ? "" : each.id));
        const done = await attempt(async () => {
            const named = item?.named === true;

            await saveWorkspace(item, {
                id: made,
                name: named && (!typed || called === typed.was) ? undefined : called,
                add: named ? add.filter((each) => !own.includes(each)) : folders,
                remove: remove.filter((each) => own.includes(each)),
                order: at !== -1 && spot !== at ? movedTo(ids, at, spot) : undefined,
            });

            return true;
        });

        if (!done) {
            setBusy(false);

            return;
        }

        if (!item) {
            navigate(null);
        }

        closeSheet();
    };

    const discard = () => {
        setBusy(true);
        closeSheet();
        void attempt(() => deleteWorkspace(item));
    };

    const idOf = useScreenIds();

    const replace = () => {
        const choices = screenRows("folder", rows, (folder) => ({
            id: idOf(folder),
            label: shortPath(folder, home),
            selected: folders.includes(folder),
            other: owner.get(folder)?.name ?? null,
        }));

        return {
            model: { name, ready, folders: choices.list },
            actions: {
                input(value) {
                    if (!busy && value.length <= 60) {
                        setTyped({ now: value, was: typed?.was ?? name });
                    }
                },
                toggle(key) {
                    const folder = choices.find(key);

                    if (folder && !busy) {
                        toggle(folder);
                    }
                },
                browse: () => !busy && canSteer() && addFolder(),
                move(step) {
                    if (
                        !busy &&
                        item &&
                        (step === 1 || step === -1) &&
                        spot + step >= 0 &&
                        spot + step < list.length
                    ) {
                        setMoved(spot + step - at);
                    }
                },
            },
        };
    };

    const sections = [
        [
            "About",
            !item &&
                html`<p class="workspace-what">
                ${WHAT} Each folder starts as its own workspace.
            </p>`,
        ],
        [
            "Name",
            html`<label class="workspace-field">
                <span>Name</span>
                <input
                    ref=${field}
                    value=${name}
                    placeholder=${usual || "Webshop"}
                    maxlength="60"
                    autocomplete="off"
                    onInput=${(event) =>
                        setTyped({ now: event.currentTarget.value, was: typed?.was ?? name })}
                />
            </label>`,
        ],
        [
            "Folders",
            html`<div class="workspace-field" role="group" aria-label="Folders">
                <span>Folders</span>
                ${
                    rows.length >= MANY &&
                    html`<input
                        type="search"
                        value=${query}
                        placeholder="Find a folder"
                        aria-label="Find a folder"
                        autocomplete="off"
                        onInput=${(event) => setQuery(event.currentTarget.value)}
                        onKeyDown=${(event) => event.key === "Enter" && event.preventDefault()}
                    />`
                }
                <div class="workspace-folders">
                    ${shown.map((folder) => {
                        const on = folders.includes(folder);
                        const other = owner.get(folder);

                        return html`<label class="check workspace-folder" key=${folder}>
                            <input type="checkbox" checked=${on} onChange=${() => toggle(folder)} />
                            <${Path} folder=${folder} />
                            ${
                                other &&
                                html`<span class=${`workspace-other ${on ? "moves" : ""}`}>
                                    ${on ? "Moves from" : "In"} ${other.name}
                                </span>`
                            }
                        </label>`;
                    })}
                    ${shown.length === 0 && html`<p class="workspace-none">No folder matches.</p>`}
                </div>
                ${
                    canSteer() &&
                    html`<button type="button" class="workspace-add" onClick=${addFolder}>
                        <${Icon} name="plus" size=${14} /> Another folder…
                    </button>`
                }
            </div>`,
        ],
        [
            "Place",
            item &&
                list.length > 1 &&
                html`<div class="workspace-place">
                    <span>Place in the workspace list</span>
                    <span class="workspace-place-at" aria-live="polite">
                        ${above ? `After ${above.name}` : "First"}
                    </span>
                    ${[
                        [-1, "M12 19V5M5 12l7-7 7 7", "Move up"],
                        [1, "M12 5v14M5 12l7 7 7-7", "Move down"],
                    ].map(
                        ([step, path, label]) => html`<button
                            type="button"
                            class="icon-button small"
                            aria-label=${label}
                            title=${label}
                            disabled=${spot + step < 0 || spot + step >= list.length}
                            onClick=${() => setMoved(spot + step - at)}
                        >
                            <${Icon} path=${path} size=${15} />
                        </button>`,
                    )}
                </div>`,
        ],
        [
            "Save",
            html`<div class="workspace-foot">
                <p class="workspace-result" role="status">
                    ${
                        folders.length === 0
                            ? "Choose at least one folder."
                            : taken
                              ? `You already have a workspace named ${called}.`
                              : `${countOf(count)}${emptied.length > 0 ? `. ${emptied.map((each) => each.name).join(", ")} will be empty.` : ""}`
                    }
                </p>
                <button class="button primary" disabled=${!ready}>
                    ${item ? "Save" : "Create"}
                </button>
            </div>`,
        ],
        [
            "Delete",
            item?.named &&
                html`<div class="workspace-delete">
                    <span>
                        Your sessions and folders stay. ${item.folders.length > 1 ? "Each folder is its own workspace again." : ""}
                    </span>
                    <button type="button" class="button ghost" disabled=${busy} onClick=${discard}>
                        Delete workspace
                    </button>
                </div>`,
        ],
    ];

    return html`<${Sheet}
        title=${item ? "Edit workspace" : "New workspace"}
        onClose=${closeSheet}
        size="small"
        className="workspace-sheet"
    >
        ${
            replaces("workspace")
                ? html`${sectionsBody(open, "Workspace", closeSheet, sections.slice(0, -2), replace)}
                <form onSubmit=${save}>${sections.slice(-2).map(([, node]) => node)}</form>`
                : html`<form onSubmit=${save}>
                ${sectionsBody(open, "Workspace", closeSheet, sections)}
            </form>`
        }
    <//>`;
}
