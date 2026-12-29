// The Files tile: the session's folder as a tree beside a file viewer, and Changes, a review of its uncommitted
// changes. It docks beside the conversation where the Browser and People panels do (one of them at a time), and
// covers the screen on phones. Alt+E, the menu's Files tile, the launcher, or /files show it (and the top bar's folder
// button while it is open, or Alt+E, hides it); the top bar's count of changes opens it on Changes.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import {
    DiffReview,
    KIND_LETTERS,
    reloadChanges,
    treeLabel,
    useChanges,
    useWidth,
} from "./diff.js";
import { loadFiles, suggestFiles } from "./files.js";
import { keyHint } from "./keys.js";
import { FileView } from "./sheets/file.js";
import {
    actions,
    canSteer,
    closePeople,
    panelsBeside,
    store,
    worktreeReleasedOf,
} from "./store.js";
import {
    dragWidth,
    html,
    Icon,
    Loader,
    Marked,
    revealAsked,
    revealFile,
    shortPath,
    Slide,
    Spinner,
    usePresence,
    useSlide,
} from "./ui.js";

const WIDTH_KEY = "pocket.filesWidth";
/** Tree and viewer side by side from this width of the tile; one at a time below it. */
const SIDE_BY_SIDE = 600;
/** A workspace URI (`ssh://host/path`), as `workspaceScheme` in `src/server/paths.ts` reads it. */
const isWorkspaceUri = (cwd) => /^[a-z][a-z0-9+.-]+:\/\//i.test(cwd ?? "");

/** The tile is for people who can steer: the viewer reads local files as Pi would. */
export const filesAvailable = () =>
    canSteer() &&
    store.state.conversationId !== null &&
    !worktreeReleasedOf(store.state.conversationId) &&
    !isWorkspaceUri(store.state.view.agent?.cwd) &&
    !isWorkspaceUri(store.state.view.conversation?.cwd);

// Only Alt+E sends typing to Go to file. Do not repeat it when a session restores its dock.
let shortcutAsk = null;
const dockOpeners = new WeakMap();

export function toggleFilesByKey() {
    toggleFiles();

    const { filesOpen, filesTab, filesAsk, conversationId } = store.state;

    shortcutAsk = filesOpen && filesTab === "files" ? { filesAsk, conversationId } : null;
}

/** A dock can hide its own button. Follow keyboard focus only when its control actually goes away. */
function followDock(open) {
    const before = document.activeElement;
    const coarse = matchMedia("(pointer: coarse)").matches;
    const opener = open ? null : dockOpeners.get(document.querySelector(".files-tile"));
    // Choosing a match removes its row. Focus can already be on the body by the next Alt+E.
    const returning = opener && (before === document.body || before?.closest(".files-tile"));
    const following =
        before?.matches(":focus-visible") && before.closest(open ? ".files-toggle" : ".files-tile");

    // A resize can turn the dock into a dialog: Alt+E still returns to its opener.
    const resized = returning && !panelsBeside() && !coarse;

    if (panelsBeside() ? !(returning || following) : !resized) {
        return;
    }

    const id = store.state.conversationId;

    requestAnimationFrame(() => {
        // An inert dock can still have a rectangle and own focus until the next layout.
        const stayed = !resized && !before?.closest("[inert]") && before?.getClientRects().length;

        if (
            store.state.conversationId !== id ||
            store.state.filesOpen !== open ||
            (!panelsBeside() && !resized) ||
            (document.activeElement !== document.body &&
                (document.activeElement !== before || stayed))
        ) {
            return;
        }

        const keyboard = coarse && opener?.matches("input, textarea, [contenteditable]");
        const target =
            !keyboard && opener?.getClientRects().length
                ? opener
                : document.querySelector(
                      open ? '.files-tabs [aria-selected="true"]' : ".files-toggle",
                  );

        if (target?.getClientRects().length) {
            target.focus({ preventScroll: true });
        } else if (!open && !coarse) {
            document.querySelector(".composer textarea")?.focus({ preventScroll: true });
        }
    });
}

/** Show or hide the tile. It takes the Browser and People panels' place. */
export function setFilesOpen(open, tab) {
    if (open && !filesAvailable()) {
        return;
    }

    followDock(open);

    if (open) {
        closePeople();
    } else if (document.documentElement.dataset.focus === "files-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({
        filesOpen: open,
        drawer: false,
        // Someone asked for the tile just now: Changes takes the keys (`DiffReview`).
        ...(open
            ? {
                  browserOpen: false,
                  extPanel: null,
                  sheet: null,
                  filesAsk: { tab: tab ?? store.state.filesTab, at: Date.now() },
              }
            : {}),
        ...(tab ? { filesTab: tab } : {}),
    });
}

/** Show the tile's tree with a folder of the session open in it: where the viewer sends a path that is not there. */
export function browseFolder(path) {
    setFilesOpen(true, "files");
    store.set((state) => ({
        filesTarget: { path, browse: true, n: (state.filesTarget?.n ?? 0) + 1 },
    }));
}

/** Show or hide the tile; with `tab`, show that tab, or hide the tile if it already shows it. */
export function toggleFiles(tab) {
    const { filesOpen, filesTab } = store.state;

    if (filesOpen && (tab === undefined || tab === filesTab)) {
        setFilesOpen(false);
    } else {
        setFilesOpen(true, tab);
    }
}

function setTab(tab) {
    store.set({ filesTab: tab });
}

// ─── The tree ──────────────────────────────────────────────────────────────────────

/** Folders' entries, per conversation and folder, kept while the tile is open again and again. */
const folders = new Map();
/** How many folders are kept: the oldest go first. */
const FOLDERS_KEPT = 300;
/** Folders the tree shows open, per conversation: kept for the tab, so a reload keeps the tree as it was. */
const expandedKey = (id) => `pocket.filesTree.${id}`;

/** The file open in the tile, per conversation: kept for the tab too, so a reload after a live edit shows it again. */
const openKey = (id) => `pocket.filesOpenFile.${id}`;

function readOpen(id) {
    try {
        return JSON.parse(sessionStorage.getItem(openKey(id)));
    } catch {
        return null;
    }
}

function readExpanded(id) {
    try {
        return new Set(JSON.parse(sessionStorage.getItem(expandedKey(id))) ?? []);
    } catch {
        return new Set();
    }
}

/** Folders the tree never shows: git's own. */
const HIDDEN = new Set([".git"]);

/** A folder's entries, `{ entries, truncated }` or `{ entries, error }`: the kept ones at once, then read again. */
function useFolder(id, path, version) {
    const key = `${id}\u0000${path}`;
    const [state, setState] = useState(() => folders.get(key) ?? null);

    useEffect(() => {
        let live = true;

        if (folders.has(key)) {
            setState(folders.get(key));
        }

        actions.view(path).then(
            (folder) => {
                const entries =
                    folder.kind === "folder"
                        ? folder.entries.filter((entry) => !HIDDEN.has(entry.name))
                        : [];
                const next = { entries, truncated: folder.truncated === true };

                // A later read may have answered first: only the latest is kept.
                if (live) {
                    folders.delete(key);

                    if (folders.size >= FOLDERS_KEPT) {
                        folders.delete(folders.keys().next().value);
                    }

                    folders.set(key, next);
                    setState(next);
                }
            },
            (failure) => live && setState({ entries: [], error: failure.message }),
        );

        return () => {
            live = false;
        };
    }, [key, version]);

    return state;
}

/** One folder's entries in the tree, and the open folders under it. */
function TreeFolder({ path, depth, ctx }) {
    const folder = useFolder(ctx.id, path, ctx.version);

    if (folder === null) {
        return html`<div class="ft-row ft-status muted small" role="status" style=${`--depth:${depth}`}>
            <${Spinner} hidden=${true} />
            Opening the folder…
        </div>`;
    }

    if (folder.error) {
        return html`<div class="ft-row ft-status muted small" role="alert" style=${`--depth:${depth}`}>
            ${folder.error}
        </div>`;
    }

    if (folder.entries.length === 0) {
        return html`<div class="ft-row muted small" style=${`--depth:${depth}`}>
            <em>(empty)</em>
        </div>`;
    }

    return html`${folder.entries.map((entry) => {
        const full = `${path}/${entry.name}`;
        const open = entry.dir && ctx.expanded.has(full);
        const change = ctx.changed.get(full);
        const inside = entry.dir && ctx.changedDirs.has(full);

        return html`<div key=${entry.name} role="none">
            <button
                type="button"
                role="treeitem"
                aria-level=${depth + 1}
                aria-selected=${entry.dir ? undefined : ctx.selected === full ? "true" : "false"}
                aria-expanded=${entry.dir ? (open ? "true" : "false") : undefined}
                class=${`ft-row ${entry.dir ? "dir" : "file"} ${ctx.selected === full ? "on" : ""} ${entry.name.startsWith(".") ? "dot" : ""} ${change ? `changed ${change}` : ""}`}
                style=${`--depth:${depth}`}
                data-path=${full}
                title=${entry.name}
                onClick=${(event) =>
                    revealAsked(event)
                        ? revealFile(full)
                        : entry.dir
                          ? ctx.toggle(full)
                          : ctx.pick(full)}
            >
                ${
                    entry.dir
                        ? html`<${Icon} name="chevron" size=${11} class=${`chev ${open ? "open" : ""}`} />`
                        : html`<span class="ft-spacer"></span>`
                }
                <span class="ft-name">${treeLabel(entry.name)}</span>
                ${inside && !open && html`<span class="ft-dot" title="Has changes"></span>`}
                ${change && html`<span class=${`ft-kind ${change}`}>${KIND_LETTERS[change]}</span>`}
            </button>
            ${open && html`<${TreeFolder} path=${full} depth=${depth + 1} ctx=${ctx} />`}
        </div>`;
    })}
    ${
        folder.truncated &&
        html`<div class="ft-row muted small" style=${`--depth:${depth}`}>
            Only the first ${folder.entries.length} are listed.
        </div>`
    }`;
}

/** Files across the whole folder that match what was typed, as the @ menu matches them. */
function Matches({ query, root, onPick }) {
    const found = suggestFiles(query);

    if (found.loading && found.items.length === 0) {
        return html`<p class="muted small ft-note" role="status">Listing the folder…</p>`;
    }

    if (found.items.length === 0) {
        return html`<p class="muted small ft-note" role="status">No matching files.</p>`;
    }

    return html`<div class="ft-matches" role="listbox">
        ${found.items.map(
            (entry) => html`<button
                type="button"
                class="ft-row match"
                role="option"
                title=${entry.path}
                data-path=${`${root}/${entry.path.replace(/\/$/, "")}`}
                onClick=${(event) =>
                    revealAsked(event)
                        ? revealFile(event.currentTarget.dataset.path)
                        : onPick(
                              event.currentTarget.dataset.path,
                              entry.dir,
                              event.detail === 0 && event.currentTarget === document.activeElement,
                          )}
            >
                <${Icon} name=${entry.dir ? "folder" : "file"} size=${14} />
                <span class="ft-name"><${Marked} text=${entry.name} hits=${entry.nameHits} /></span>
                ${
                    entry.parent &&
                    html`<span class="ft-parent">
                        <${Marked} text=${entry.parent} hits=${entry.parentHits} />
                    </span>`
                }
            </button>`,
        )}
    </div>`;
}

// ─── The tile ──────────────────────────────────────────────────────────────────────

/** Drag the tile's left edge to resize it on wide screens; double-click goes back to the usual width. */
function ResizeEdge() {
    const start = (event) => {
        if (event.button !== 0) {
            return;
        }

        event.preventDefault();
        const tile = event.currentTarget.parentElement;
        const width = tile.getBoundingClientRect().width;
        const startX = event.clientX;

        dragWidth(event, {
            element: tile,
            property: "flex-basis",
            widthAt: (each) => Math.max(0, Math.round(width + startX - each.clientX)),
            done: () => {
                // CSS can limit a drag: save only a visible change, not the overshoot.
                const actual = Math.round(tile.getBoundingClientRect().width);

                if (actual > 0 && actual !== Math.round(width) && panelsBeside()) {
                    document.documentElement.style.setProperty("--files-w", `${actual}px`);
                    localStorage.setItem(WIDTH_KEY, String(actual));
                }
            },
        });
    };

    const reset = () => {
        localStorage.removeItem(WIDTH_KEY);
        document.documentElement.style.removeProperty("--files-w");
    };

    return html`<div
        class="resize-handle files-resize"
        role="separator"
        aria-orientation="vertical"
        title="Drag to resize · double-click to reset"
        onPointerDown=${start}
        onDblClick=${reset}
    ></div>`;
}

const savedWidth = Number(localStorage.getItem(WIDTH_KEY));

if (savedWidth > 0) {
    document.documentElement.style.setProperty("--files-w", `${savedWidth}px`);
}

/**
 * The Files tab: the tree, a filter over every file in the folder, and the open file. `covering`: the tile covers the
 * screen and is not on its way out, so back closes a file that hides the tree.
 */
function FilesTab({ changes, covering }) {
    const { conversationId: id, view, server, filesTarget, filesAsk } = store.state;
    const root = view.agent?.cwd ?? view.conversation?.cwd ?? "";
    const [expanded, setExpanded] = useState(() => readExpanded(id));
    const [selected, setSelectedState] = useState(() => readOpen(id));
    const [query, setQuery] = useState("");
    const treeScroll = useRef(0);
    const revealTimer = useRef(0);
    const [version, setVersion] = useState(0);
    // Another branch has other files: the tree and the open file are read again when it changes.
    const head = JSON.stringify(view.branch);
    const ref = useRef(null);
    const width = useWidth(ref);
    const side = width >= SIDE_BY_SIDE;
    // A folder to browse may have opened the tile: it is still to show. A file asked for before is not.
    const handled = useRef(filesTarget?.browse ? 0 : (filesTarget?.n ?? 0));
    const picks = useRef(0);
    const selectedNow = useRef(selected);

    selectedNow.current = selected;

    const setSelected = (next) => {
        if (next) {
            sessionStorage.setItem(openKey(id), JSON.stringify({ path: next.path }));
        } else {
            sessionStorage.removeItem(openKey(id));
        }

        setSelectedState(next);
    };

    /** Change which folders are open, and keep that for the tab. */
    const update = (change) =>
        setExpanded((before) => {
            const next = change(before);

            sessionStorage.setItem(expandedKey(id), JSON.stringify([...next]));

            return next;
        });

    // A short result must not erase the tree's position. A pick can then reveal its own row.
    useLayoutEffect(() => {
        const tree = ref.current?.querySelector(".ft-tree");

        if (tree) {
            tree.scrollTop = query ? 0 : treeScroll.current;
        }
    }, [query]);
    useEffect(() => () => clearTimeout(revealTimer.current), []);

    /** Scroll the tree to a path's row, once its folder has loaded, while the tile is open. */
    const scrollToRow = (path, tries = 12) => {
        clearTimeout(revealTimer.current);

        if (!ref.current || store.state.filesTab !== "files") {
            return;
        }

        const row = ref.current.querySelector(`[role="treeitem"][data-path="${CSS.escape(path)}"]`);

        if (row) {
            row.scrollIntoView({ block: "nearest" });
        } else if (tries > 0) {
            revealTimer.current = setTimeout(() => scrollToRow(path, tries - 1), 100);
        }
    };

    /** Open the folders down to a path, and with `self` the path itself, so the tree shows it. */
    const reveal = (path, self = false) => {
        if (!path.startsWith(`${root}/`)) {
            return;
        }

        const parts = path
            .slice(root.length + 1)
            .split("/")
            .filter(Boolean);

        update((before) => {
            const next = new Set(before);

            for (let index = 1; index <= parts.length - (self ? 0 : 1); index++) {
                next.add(`${root}/${parts.slice(0, index).join("/")}`);
            }

            return next;
        });
        scrollToRow(path);
    };

    /**
     * Open a file; `from`, the tab it was asked for from, for back to go back to. `asked`: the path as a message has
     * it, which the server may find elsewhere (`landed`).
     */
    const pick = (path, line, from, asked = path) => {
        // `n` differs for each pick, so picking the open file again reads it again.
        setSelected({ path, asked, line, from, n: ++picks.current });
        reveal(path);
    };

    /** The file that opened: the bar and the tree show its own path, not the one it was asked for by. */
    const landed = (file) => {
        const now = selectedNow.current;

        if (now && file.path && file.path !== now.path) {
            setSelected({ ...now, path: file.path });
            reveal(file.path);
        }
    };

    /** Show a folder in the tree, or in the viewer when it is outside the session's folder. */
    const browse = (path) => {
        if (path === root || path.startsWith(`${root}/`)) {
            setQuery("");
            setSelected(null);
            reveal(path, true);
        } else {
            pick(path);
        }
    };

    /** Close the file, as back does: where it covers the tree, back to the tab it came from. */
    const closeFile = () => {
        const from = selected?.from;

        setSelected(null);

        // After the rest of this back: when it closes the tile too (back to the list), the tile's tab stays as it is.
        if (!side && from && from !== "files") {
            queueMicrotask(() => store.state.filesOpen && setTab(from));
        }
    };

    // A path tapped in the conversation while the tile is open, once the folder it may be relative to is known.
    useEffect(() => {
        if (filesTarget && filesTarget.n !== handled.current && root !== "") {
            handled.current = filesTarget.n;

            if (filesTarget.browse) {
                // Once: the tile opened again later shows what it showed.
                store.set({ filesTarget: { ...filesTarget, browse: false } });
                browse(filesTarget.path);

                return;
            }

            const absolute = filesTarget.path.startsWith("/")
                ? filesTarget.path
                : filesTarget.path.startsWith("~/") && server?.home
                  ? `${server.home}${filesTarget.path.slice(1)}`
                  : `${root}/${filesTarget.path.replace(/^\.\//, "")}`;

            pick(absolute, filesTarget.line, filesTarget.from, filesTarget.path);
        }
    }, [filesTarget?.n, root]);

    useEffect(() => {
        if (query !== "") {
            loadFiles();
        }
    }, [query === ""]);

    const toggle = (path) =>
        update((before) => {
            const next = new Set(before);

            if (next.has(path)) {
                next.delete(path);
            } else {
                next.add(path);
            }

            return next;
        });

    /** Arrows move through the tree as in an editor's: up and down, right opens a folder, left closes it or goes up. */
    const onTreeKey = (event) => {
        const rows = [...event.currentTarget.querySelectorAll(".ft-row[data-path]")];
        const at = rows.indexOf(document.activeElement);
        const row = rows[at];

        // Alt with an arrow stays the app's: Alt+↑/↓ switches sessions.
        if (
            event.altKey ||
            !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
        ) {
            return;
        }

        event.preventDefault();

        if (event.key === "Home" || event.key === "End" || at < 0) {
            rows[event.key === "End" ? rows.length - 1 : 0]?.focus();

            return;
        }

        const path = row.dataset.path;
        const dir = row.classList.contains("dir");
        const open = expanded.has(path);

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            rows[
                Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))
            ]?.focus();
        } else if (event.key === "ArrowRight") {
            if (dir && !open) {
                toggle(path);
            } else if (dir) {
                rows[at + 1]?.focus();
            }
        } else if (dir && open) {
            toggle(path);
        } else {
            const parent = path.slice(0, path.lastIndexOf("/"));

            rows.find((each) => each.dataset.path === parent)?.focus();
        }
    };

    const treeActions = useRef({ toggle, pick });

    treeActions.current = { toggle, pick };

    const showTree = root !== "" && query === "";
    const tree = useMemo(() => {
        if (!showTree) {
            return null;
        }

        const changed = new Map();
        const changedDirs = new Set();

        if (changes?.repo) {
            for (const file of changes.files) {
                const full = `${changes.repo.root}/${file.path}`;

                changed.set(full, file.kind);

                for (let at = full.lastIndexOf("/"); at > 0; at = full.lastIndexOf("/", at - 1)) {
                    changedDirs.add(full.slice(0, at));
                }
            }
        }

        const ctx = {
            id,
            expanded,
            selected: selected?.path,
            changed,
            changedDirs,
            version: `${version}:${head}`,
            toggle: (path) => treeActions.current.toggle(path),
            pick: (path, line, from) => treeActions.current.pick(path, line, from),
        };

        return html`<${TreeFolder} path=${root} depth=${0} ctx=${ctx} />`;
    }, [showTree, id, root, expanded, selected?.path, changes, version, head]);

    // Where the file covers the tree, back goes back to the tree; the file slides away over it (kept a moment after).
    const active = store.state.filesTab === "files";

    useBack(active && covering && Boolean(selected) && width > 0 && !side, closeFile);
    const [kept] = usePresence(selected, 240);
    const shown = selected ?? (side ? null : kept);
    const covered = active && !side && Boolean(selected);
    const name = shown?.path.split("/").pop();
    const coveredNow = useRef(covered);

    coveredNow.current = covered;
    // Wait for the measured width: a restored file can hide the tree and make its field inert.
    useLayoutEffect(() => {
        if (!width || filesAsk !== shortcutAsk?.filesAsk || id !== shortcutAsk?.conversationId) {
            return;
        }

        shortcutAsk = null;

        const tree = ref.current;
        const tile = tree?.closest(".files-tile");
        const opener = document.activeElement;
        const { filesTab, launcher, sheet } = store.state;

        if (!tile || filesTab !== "files" || launcher || sheet) {
            return;
        }

        if (panelsBeside() && opener !== document.body) {
            dockOpeners.set(tile, opener);
        }

        // A covering PanelHost must record its opener first, even if it reopens mid-slide.
        queueMicrotask(() => {
            if (document.activeElement === opener || document.activeElement === tile) {
                tree.querySelector(covered ? ".ft-view-head button" : ".ft-filter")?.focus({
                    preventScroll: true,
                });
            }
        });
    }, [filesAsk, width]);
    // Focus follows the file: into its header when it covers the tree (whose row it was on goes inert), and back to
    // its row when it goes, unless something else took focus meanwhile.
    useEffect(() => {
        if (!covered) {
            return undefined;
        }

        const box = ref.current;
        const path = selected.path;
        // While a question opens, the body's focus is for its answer.
        const idle = () =>
            document.activeElement === document.body &&
            store.state.openingAsk?.approval.conversationId !== id;

        if (idle() || box?.contains(document.activeElement)) {
            box?.querySelector(".ft-view:not(.leaving) .ft-view-head button")?.focus({
                preventScroll: true,
            });
        }

        return () => {
            const left = document.activeElement;

            if (
                !coveredNow.current &&
                box?.isConnected &&
                (idle() || box.querySelector(".ft-view")?.contains(left))
            ) {
                box.querySelector(`.ft-row[data-path="${CSS.escape(path)}"]`)?.focus({
                    preventScroll: true,
                });
            }
        };
    }, [covered, selected?.path]);

    // The folder is known once the conversation's view arrives.
    if (root === "") {
        return html`<div class="ft" ref=${ref}><${Loader} label="Opening the folder" /></div>`;
    }

    // A keyboard pick removes the focused match: the focus must not fall to the body.
    const followKey = (selector) => {
        queueMicrotask(() => {
            if (document.activeElement === document.body && store.state.filesOpen) {
                const box = ref.current;
                const target = box?.querySelector(selector) ?? box?.querySelector(".ft-filter");

                target?.focus();
            }
        });
    };

    const bar = (display, details, controls) => {
        const parent = display?.slice(0, display.lastIndexOf("/") + 1);
        const dot = name.lastIndexOf(".");
        const label =
            dot > 0
                ? html`<span>${treeLabel(name.slice(0, dot))}</span><span>${name.slice(dot)}</span>`
                : name;

        // A header: `notices.js` keeps notices clear of it.
        return html`<header class="ft-view-head">
            ${
                !side &&
                html`<button
                    class="icon-button"
                    type="button"
                    aria-label=${shown.from === "changes" ? "Back to Changes" : "Back to the files"}
                    onClick=${closeFile}
                >
                    <${Icon} name="back" size=${22} />
                </button>`
            }
            <div class="ft-title" title=${shown.path}>
                <strong class="ft-view-name">${label}</strong>
                <div class="ft-info">
                    ${parent && html`<span class="ft-folder"><bdi>${parent}</bdi></span>`}
                    ${details && html`<span>${parent ? " · " : ""}${details}</span>`}
                </div>
            </div>
            ${
                side &&
                html`<button
                    class="icon-button ft-close"
                    type="button"
                    aria-label="Close the file"
                    title="Close the file"
                    onClick=${(event) => {
                        setSelected(null);

                        if (event.detail === 0 && event.currentTarget === document.activeElement) {
                            followKey(`.ft-row[data-path="${CSS.escape(shown.path)}"]`);
                        }
                    }}
                >
                    <${Icon} name="close" size=${16} />
                </button>`
            }
            <div class="file-tools">${controls}</div>
        </header>`;
    };

    return html`<div class=${`ft ${side ? "side" : ""}`} ref=${ref}>
        <div
            class="ft-pane"
            inert=${covered}
            aria-hidden=${covered ? "true" : undefined}
        >
            <div class="ft-tools">
                <input
                    type="search"
                    class="ft-filter"
                    aria-label="Go to file"
                    placeholder="Go to file"
                    value=${query}
                    onInput=${(event) => {
                        if (!query) {
                            clearTimeout(revealTimer.current);
                            treeScroll.current = ref.current.querySelector(".ft-tree").scrollTop;
                        }

                        setQuery(event.currentTarget.value);
                    }}
                    onKeyDown=${(event) => {
                        if (event.key === "Escape" && query !== "") {
                            event.stopPropagation();
                            setQuery("");
                        } else if (event.key === "ArrowDown" && !event.altKey) {
                            event.preventDefault();
                            ref.current?.querySelector(".ft-tree .ft-row[data-path]")?.focus();
                        }
                    }}
                    autocapitalize="off"
                    autocomplete="off"
                    spellcheck="false"
                />
                <button
                    class="icon-button"
                    type="button"
                    title="Collapse all folders"
                    aria-label="Collapse all folders"
                    disabled=${expanded.size === 0}
                    onClick=${() => update(() => new Set())}
                >
                    <${Icon} name="collapse" size=${15} />
                </button>
                <button
                    class="icon-button"
                    type="button"
                    title="Look again"
                    aria-label="Refresh"
                    onClick=${() => {
                        folders.clear();
                        setVersion(version + 1);
                        reloadChanges(id);
                    }}
                >
                    <${Icon} name="reload" size=${15} />
                </button>
            </div>
            <div class="ft-tree" role="tree" aria-label="Files" onKeyDown=${onTreeKey}>
                ${
                    query === ""
                        ? tree
                        : html`<${Matches}
                              query=${query}
                              root=${root}
                              onPick=${(path, dir, keyboard) => {
                                  setQuery("");

                                  if (dir) {
                                      reveal(path, true);
                                  } else {
                                      pick(path);
                                  }

                                  if (keyboard) {
                                      followKey(
                                          dir
                                              ? `.ft-row[data-path="${CSS.escape(path)}"]`
                                              : ".ft-view-head button",
                                      );
                                  }
                              }}
                          />`
                }
            </div>
        </div>
        ${
            shown
                ? html`<div
                      class=${`ft-view ${selected ? "" : "leaving"}`}
                      inert=${!selected}
                      tabindex="-1"
                      onKeyDown=${(event) => {
                          // Esc goes back to the tree, as back does, where the file covers it.
                          if (covered && event.key === "Escape" && !event.defaultPrevented) {
                              event.preventDefault();
                              closeFile();
                          }
                      }}
                  >
                      <${FileView}
                          key=${`${shown.asked ?? shown.path}:${shown.line ?? ""}:${head}`}
                          header=${bar}
                          path=${shown.asked ?? shown.path}
                          line=${shown.line}
                          refresh=${shown.n}
                          onOpen=${(path, line) => pick(path, line)}
                          onBrowse=${browse}
                          onLoad=${landed}
                          afterMention=${covering ? () => setFilesOpen(false) : undefined}
                      />
                  </div>`
                : side &&
                  html`<div class="ft-view ft-empty">
                      <button
                          type="button"
                          class="panel-prompt"
                          onClick=${() => ref.current?.querySelector(".ft-filter")?.focus()}
                      >
                          <${Icon} name="search" size=${20} />
                          <span><strong>Find a file</strong>Search by name or path</span>
                          <${Icon} name="chevron" size=${16} />
                      </button>
                  </div>`
        }
    </div>`;
}

export function FilesPanel(props) {
    return filesAvailable() ? html`<${FilesPanelContent} ...${props} />` : null;
}

function FilesPanelContent({ leaving = false }) {
    const { filesTab, view, server } = store.state;
    const root = view.agent?.cwd ?? view.conversation?.cwd ?? "";
    const { changes } = useChanges(true);
    // Pi's edits git does not list count too: outside a repository, they are all there is.
    const count = changes ? changes.files.length + changes.piOnly.length : 0;
    const tabs = useRef(null);
    const marker = useSlide(tabs, "button.on", "x", `${filesTab}:${count}`);
    const path = shortPath(root, server?.home);
    const start = Math.max(0, path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const beside = panelsBeside();

    // Over the conversation, back closes the tile.
    useBack(!beside && !leaving, () => setFilesOpen(false));

    return html`<section
        class=${`files-tile window ${leaving ? "leaving" : ""}`}
        data-part="files-panel"
        data-state=${leaving ? "closing" : undefined}
        role=${beside ? undefined : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label="Files"
        tabindex="-1"
        inert=${leaving}
    >
        <${ResizeEdge} />
        <header class="files-bar">
            ${
                !beside &&
                html`<button
                    class="icon-button files-back"
                    type="button"
                    aria-label="Back to the conversation"
                    title=${`Back${keyHint("core:files")}`}
                    onClick=${() => setFilesOpen(false)}
                >
                    <${Icon} name="back" size=${22} />
                </button>`
            }
            <div class="files-tabs" role="tablist" aria-label="Files and changes" ref=${tabs}>
                <${Slide} box=${marker} axis="x" />
                <button
                    type="button"
                    role="tab"
                    aria-selected=${filesTab === "files" ? "true" : "false"}
                    class=${filesTab === "files" ? "on" : ""}
                    onClick=${() => setTab("files")}
                >
                    Files
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected=${filesTab === "changes" ? "true" : "false"}
                    class=${filesTab === "changes" ? "on" : ""}
                    onClick=${() => setTab("changes")}
                >
                    Changes
                    ${count > 0 && html`<span class="files-count">${count}</span>`}
                </button>
            </div>
            <span class="files-root" title=${root}>
                <span>${path.slice(0, start)}</span><bdi>${path.slice(start)}</bdi>
            </span>
            ${
                beside &&
                html`<button
                    class="icon-button"
                    type="button"
                    aria-label="Close the files"
                    title=${`Close${keyHint("core:files")}`}
                    onClick=${() => setFilesOpen(false)}
                >
                    <${Icon} name="close" size=${17} />
                </button>`
            }
        </header>
        <div class="files-body" role="tabpanel" aria-label="Files" hidden=${filesTab !== "files"}>
            <${FilesTab} changes=${changes} covering=${!beside && !leaving} />
        </div>
        <div
            class="files-body"
            role="tabpanel"
            aria-label="Changes"
            hidden=${filesTab !== "changes"}
        >
            <${DiffReview} active=${filesTab === "changes"} covering=${!beside && !leaving} />
        </div>
    </section>`;
}

/** The top bar's button while the tile is open: hides it. Closed, the tile opens from the menu's tiles and Alt+E. */
export function FilesButton() {
    const { filesOpen } = store.state;

    if (!filesAvailable()) {
        return null;
    }

    // Out of the top bar where its pane is narrow (a phone's): the menu's tiles, Alt+E, and a swipe left open it.
    return html`<button
        class=${`icon-button top-toggle files-toggle ${filesOpen ? "on" : ""}`}
        aria-label="Files"
        aria-pressed=${filesOpen}
        title=${`Files and changes${keyHint("core:files")}`}
        onClick=${() => toggleFiles()}
    >
        <${Icon} name="folder" size=${18} />
    </button>`;
}
