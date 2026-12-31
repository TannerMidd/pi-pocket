// The Files tab: the session's folder as a tree, a filter over every file in it, and the open file beside or over it.
import { KIND_LETTERS } from "./kit.js";
import { changedPaths, foldersTo, inFolder } from "./paths.js";

/** Tree and viewer side by side from this width of the panel; one at a time below it. */
const SIDE_BY_SIDE = 600;
/** Folders the tree never shows: git's own. */
const HIDDEN = new Set([".git"]);
/** How many folders are kept: the oldest go first. */
const FOLDERS_KEPT = 300;
/** Folders the tree shows open, and the open file, per session: kept for the tab, so a reload shows them again. */
const expandedKey = (id) => `pocket.filesTree.${id}`;
const openKey = (id) => `pocket.filesOpenFile.${id}`;

function readKept(key) {
    try {
        return JSON.parse(sessionStorage.getItem(key));
    } catch {
        return null;
    }
}

function keep(key, value) {
    try {
        if (value === null) {
            sessionStorage.removeItem(key);
        } else {
            sessionStorage.setItem(key, JSON.stringify(value));
        }
    } catch {
        // Storage is full or refused: a reload starts afresh.
    }
}

const rowOf = (path) => `.ft-row[data-path="${CSS.escape(path)}"]`;

export function createTree(pocket, kit, { state, changes, FileView }) {
    const {
        html,
        Icon,
        Loader,
        Marked,
        Spinner,
        useEffect,
        useLayoutEffect,
        useMemo,
        useReducer,
        useRef,
        useState,
    } = pocket;
    const { files, label, revealAsked, revealFile, useSession, useShown, useWidth } = kit;

    const { Component: Picker } = pocket.definePoint("picker", {
        mode: "slot",
        title: "File and folder picker",
        validate: ({ draws }) => draws || "The file picker needs a component",
    });
    const used = new WeakSet();

    // One list at a time: the root, an expanded folder, or Go to file's current results.
    // No caller-supplied path, event, or file contents. Only a press here opens anything.
    function choices({ id, entries, path, depth = 0, query = "", ctx, onPick }, fallback) {
        const person = pocket.me()?.id;
        const rows = new Map();
        const children = {};
        let press;
        const items = entries.map((entry, index) => {
            const name = ctx ? entry.name : entry.path.replace(/\/$/, "");
            const full = `${path}/${name}`;
            const open = Boolean(entry.dir && ctx?.expanded.has(full));
            const key = String(index + 1);

            rows.set(key, { full, dir: entry.dir });

            if (open) {
                children[`children:${key}`] = () =>
                    html`<${TreeFolder} path=${full} depth=${depth + 1} ctx=${ctx} />`;
            }

            return Object.freeze({
                id: key,
                name,
                folder: Boolean(entry.dir),
                open,
                current: ctx?.selected === full,
                changed: Boolean(ctx?.changed.has(full) || ctx?.changedFolders.has(full)),
            });
        });

        const choose = (key) => {
            const row = rows.get(key);

            if (
                !row ||
                !press?.isTrusted ||
                !press.eventPhase ||
                used.has(press) ||
                pocket.conversationId() !== id ||
                pocket.me()?.id !== person ||
                !pocket.isPanelOpen("files") ||
                state.get().tab !== "files" ||
                !kit.available()
            ) {
                return;
            }

            used.add(press);

            if (ctx) {
                (row.dir ? ctx.toggle : ctx.pick)(row.full);
            } else {
                onPick(row.full, row.dir, press.detail === 0);
            }
        };

        return html`<div
            style="display: contents"
            onClickCapture=${(event) => {
                press = event;
            }}
        >
            <${Picker}
                model=${Object.freeze({
                    conversationId: id,
                    query,
                    depth,
                    items: Object.freeze(items),
                })}
                actions=${Object.freeze({ choose })}
                parts=${Object.freeze(children)}
                fallback=${fallback}
            />
        </div>`;
    }

    /** Folders' entries, per session and folder, kept while the panel is open again and again. */
    const folders = new Map();

    /** A folder's entries, `{ entries, truncated }` or `{ entries, error }`: the kept ones at once, then read again. */
    function useFolder(id, path, version) {
        const key = `${id}\u0000${path}`;
        const [entries, setEntries] = useState(() => folders.get(key) ?? null);

        useEffect(() => {
            let live = true;

            if (folders.has(key)) {
                setEntries(folders.get(key));
            }

            files()
                .view(id, path)
                .then(
                    (folder) => {
                        const next = {
                            entries:
                                folder.kind === "folder"
                                    ? folder.entries.filter((entry) => !HIDDEN.has(entry.name))
                                    : [],
                            truncated: folder.truncated === true,
                        };

                        // A later read may have answered first: only the latest is kept.
                        if (live) {
                            folders.delete(key);

                            if (folders.size >= FOLDERS_KEPT) {
                                folders.delete(folders.keys().next().value);
                            }

                            folders.set(key, next);
                            setEntries(next);
                        }
                    },
                    (failure) => live && setEntries({ entries: [], error: failure.message }),
                );

            return () => {
                live = false;
            };
        }, [key, version]);

        return entries;
    }

    /** One folder's entries in the tree, and the open folders under it. */
    function TreeFolder({ path, depth, ctx }) {
        const folder = useFolder(ctx.id, path, ctx.version);

        if (folder === null) {
            return html`<div
                class="ft-row ft-status muted small"
                role="status"
                style=${`--depth:${depth}`}
            >
                <${Spinner} hidden=${true} />
                Opening the folder…
            </div>`;
        }

        if (folder.error) {
            return html`<div
                class="ft-row ft-status muted small"
                role="alert"
                style=${`--depth:${depth}`}
            >
                ${folder.error}
            </div>`;
        }

        if (folder.entries.length === 0) {
            return html`<div class="ft-row muted small" style=${`--depth:${depth}`}>
                <em>(empty)</em>
            </div>`;
        }

        const rows = html`${folder.entries.map((entry) => {
            const full = `${path}/${entry.name}`;
            const open = entry.dir && ctx.expanded.has(full);
            const change = ctx.changed.get(full);
            const inside = entry.dir && ctx.changedFolders.has(full);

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
                            ? html`<${Icon}
                                  name="chevron"
                                  size=${11}
                                  class=${`chev ${open ? "open" : ""}`}
                              />`
                            : html`<span class="ft-spacer"></span>`
                    }
                    <span class="ft-name">${label(entry.name)}</span>
                    ${inside && !open && html`<span class="ft-dot" title="Has changes"></span>`}
                    ${change && html`<span class=${`ft-kind ${change}`}>${KIND_LETTERS[change]}</span>`}
                </button>
                ${open && html`<${TreeFolder} path=${full} depth=${depth + 1} ctx=${ctx} />`}
            </div>`;
        })}`;

        return html`${choices({ id: ctx.id, entries: folder.entries, path, depth, ctx }, rows)}
        ${
            folder.truncated &&
            html`<div class="ft-row muted small" style=${`--depth:${depth}`}>
                Only the first ${folder.entries.length} are listed.
            </div>`
        }`;
    }

    /** Files across the whole folder that match what was typed, as the @ menu matches them. */
    function Matches({ query, root, onPick }) {
        const [, draw] = useReducer((count) => count + 1, 0);

        useEffect(() => files().onList(draw), []);
        const found = files().suggest(query);

        if (found.loading && found.items.length === 0) {
            return html`<p class="muted small ft-note" role="status">Listing the folder…</p>`;
        }

        if (found.items.length === 0) {
            return html`<p class="muted small ft-note" role="status">No matching files.</p>`;
        }

        const matches = html`<div class="ft-matches" role="listbox">
            ${found.items.map(
                (entry) =>
                    html`<button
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
                                      event.detail === 0 &&
                                          event.currentTarget === document.activeElement,
                                  )}
                    >
                        <${Icon} name=${entry.dir ? "folder" : "file"} size=${14} />
                        <span class="ft-name"
                            ><${Marked} text=${entry.name} hits=${entry.nameHits}
                        /></span>
                        ${
                            entry.parent &&
                            html`<span class="ft-parent">
                                <${Marked} text=${entry.parent} hits=${entry.parentHits} />
                            </span>`
                        }
                    </button>`,
            )}
        </div>`;

        return choices(
            { id: pocket.conversationId(), entries: found.items, path: root, query, onPick },
            matches,
        );
    }

    /**
     * The Files tab. `covering`: the panel covers the screen and is not on its way out, so back closes a file that hides
     * the tree. `changed`: what changed in the folder. `onShown`: the tab is laid out, and says whether the open file covers the tree (`panel.js` puts the keys
     * there after Alt+E). `leave` hides the panel.
     */
    return function FilesTab({ changed, covering, onShown, leave }) {
        const now = useSession();
        const { id } = now;
        const root = now.cwd ?? "";
        const { tab, target, ask } = useShown();
        const [expanded, setExpanded] = useState(() => new Set(readKept(expandedKey(id)) ?? []));
        const [selected, setSelectedState] = useState(() => readKept(openKey(id)));
        const [query, setQuery] = useState("");
        const treeScroll = useRef(0);
        const revealTimer = useRef(0);
        const [version, setVersion] = useState(0);
        // Another branch has other files: the tree and the open file are read again when it changes.
        const head = JSON.stringify(now.branch);
        const ref = useRef(null);
        const width = useWidth(ref);
        const side = width >= SIDE_BY_SIDE;
        // A folder to browse may have opened the panel: it is still to show. A file asked for before is not.
        const handled = useRef(target?.fresh ? 0 : (target?.n ?? 0));
        const picks = useRef(0);
        const selectedNow = useRef(selected);

        selectedNow.current = selected;

        const setSelected = (next) => {
            keep(openKey(id), next && { path: next.path });
            setSelectedState(next);
        };

        /** Change which folders are open, and keep that for the tab. */
        const update = (change) =>
            setExpanded((before) => {
                const next = change(before);

                keep(expandedKey(id), [...next]);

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

        /** Scroll the tree to a path's row, once its folder has loaded, while the tab shows. */
        const scrollToRow = (path, tries = 12) => {
            clearTimeout(revealTimer.current);

            if (!ref.current || state.get().tab !== "files") {
                return;
            }

            const row = ref.current.querySelector(
                `[role="treeitem"][data-path="${CSS.escape(path)}"]`,
            );

            if (row) {
                row.scrollIntoView({ block: "nearest" });
            } else if (tries > 0) {
                revealTimer.current = setTimeout(() => scrollToRow(path, tries - 1), 100);
            }
        };

        /** Open the folders down to a path, and with `self` the path itself, so the tree shows it. */
        const reveal = (path, self = false) => {
            if (path.startsWith(`${root}/`)) {
                update((before) => new Set([...before, ...foldersTo(path, root, self)]));
                scrollToRow(path);
            }
        };

        /**
         * Open a file; `from`, the tab it was asked for from, for back to go back to. `asked`: the path as a message has
         * it, which the server may find elsewhere (`landed`).
         */
        const pick = (path, line, from, asked = path, exact = false) => {
            // `n` differs for each pick, so picking the open file again reads it again.
            setSelected({ path, asked, line, from, exact, n: ++picks.current });
            reveal(path);
        };

        /** The file that opened: the bar and the tree show its own path, not the one it was asked for by. */
        const landed = (file) => {
            const current = selectedNow.current;

            if (current && file.path && file.path !== current.path) {
                setSelected({ ...current, path: file.path });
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

            // After the rest of this back: when it closes the panel too (back to the list), the tab stays as it is.
            if (!side && from && from !== "files") {
                queueMicrotask(() => pocket.isPanelOpen("files") && state.set({ tab: from }));
            }
        };

        // A path tapped in the conversation while the panel is open, once the folder it may be relative to is known.
        useEffect(() => {
            if (!target || target.n === handled.current || root === "") {
                return;
            }

            handled.current = target.n;

            if (target.browse) {
                // Once: the panel opened again later shows what it showed.
                state.set({ target: { ...target, fresh: false } });
                browse(target.path);
            } else {
                pick(
                    inFolder(target.path, root),
                    target.line,
                    target.from,
                    target.path,
                    target.exact,
                );
            }
        }, [target?.n, root]);

        useEffect(() => {
            if (query !== "") {
                files().list();
            }
        }, [query === ""]);

        const toggle = (path) =>
            update((before) => {
                const next = new Set(before);

                if (!next.delete(path)) {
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
                !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(
                    event.key,
                )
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
                const next = at + (event.key === "ArrowDown" ? 1 : -1);

                rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus();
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

            const marks = changedPaths(changed);
            const ctx = {
                id,
                expanded,
                selected: selected?.path,
                changed: marks.changed,
                changedFolders: marks.folders,
                version: `${version}:${head}`,
                toggle: (path) => treeActions.current.toggle(path),
                pick: (path) => treeActions.current.pick(path),
            };

            return html`<${TreeFolder} path=${root} depth=${0} ctx=${ctx} />`;
        }, [showTree, id, root, expanded, selected?.path, changed, version, head]);

        // Where the file covers the tree, back goes back to the tree; the file slides away over it (kept a moment after).
        const active = tab === "files";

        pocket.useBack(active && covering && Boolean(selected) && width > 0 && !side, closeFile);
        const [kept] = pocket.usePresence(selected, 240);
        const shown = selected ?? (side ? null : kept);
        const covered = active && !side && Boolean(selected);
        const coveredNow = useRef(covered);

        coveredNow.current = covered;
        // Wait for the measured width: a restored file can hide the tree and make its field inert.
        useLayoutEffect(() => {
            if (width > 0 && ask !== null) {
                onShown(ask, ref.current, covered);
            }
        }, [ask, width]);
        // Focus follows the file: into its header when it covers the tree (whose row it was on goes inert), and back to
        // its row when it goes, unless something else took focus meanwhile.
        useEffect(() => {
            if (!covered) {
                return undefined;
            }

            const box = ref.current;
            const path = selected.path;
            // While a question opens, the body's focus is for its answer.
            const idle = () => document.activeElement === document.body && files().keysFree();

            if (idle() || box?.contains(document.activeElement)) {
                box?.querySelector(".ft-view:not(.leaving) .ft-view-head button")?.focus({
                    preventScroll: true,
                });
            }

            return () => {
                if (
                    !coveredNow.current &&
                    box?.isConnected &&
                    (idle() || box.querySelector(".ft-view")?.contains(document.activeElement))
                ) {
                    box.querySelector(rowOf(path))?.focus({ preventScroll: true });
                }
            };
        }, [covered, selected?.path]);

        // The folder is known once the session's view arrives.
        if (root === "") {
            return html`<div class="ft" ref=${ref}><${Loader} label="Opening the folder" /></div>`;
        }

        // A keyboard pick removes the focused match: the focus must not fall to the body.
        const followKey = (selector) =>
            queueMicrotask(() => {
                if (document.activeElement === document.body && pocket.isPanelOpen("files")) {
                    const box = ref.current;

                    (box?.querySelector(selector) ?? box?.querySelector(".ft-filter"))?.focus();
                }
            });

        const bar = (display, details, controls) => {
            const name = shown.path.split("/").pop();
            const parent = display?.slice(0, display.lastIndexOf("/") + 1);
            const dot = name.lastIndexOf(".");

            // A header: the app keeps notices clear of it.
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
                    <strong class="ft-view-name">
                        ${
                            dot > 0
                                ? html`<span>${label(name.slice(0, dot))}</span
                                      ><span>${name.slice(dot)}</span>`
                                : name
                        }
                    </strong>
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

                            if (
                                event.detail === 0 &&
                                event.currentTarget === document.activeElement
                            ) {
                                followKey(rowOf(shown.path));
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
            <div class="ft-pane" inert=${covered} aria-hidden=${covered ? "true" : undefined}>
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
                                treeScroll.current =
                                    ref.current.querySelector(".ft-tree").scrollTop;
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
                            changes.reload(id);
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
                                          followKey(dir ? rowOf(path) : ".ft-view-head button");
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
                              key=${`${shown.asked ?? shown.path}:${shown.line ?? ""}:${head}:${shown.exact}`}
                              exact=${shown.exact}
                              header=${bar}
                              path=${shown.asked ?? shown.path}
                              line=${shown.line}
                              refresh=${shown.n}
                              onOpen=${(path, line) => pick(path, line)}
                              onBrowse=${browse}
                              onLoad=${landed}
                              leave=${() => covering && leave()}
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
    };
}
