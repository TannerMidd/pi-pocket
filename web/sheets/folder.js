// The folder picker, as a desktop's file dialog: places on the left (home, the computer, recent folders), the folders
// where you are on the right, and Cancel and Open at the bottom. With a mouse, a click selects a folder and a double
// click goes into it; on a touch screen, a tap goes into it. Open takes the selected folder, or the one you are in.
// It opens in the folder of the session you are in, so New session here is a tap away without walking the tree;
// favorites, each person's own and on all their devices, sit first among the places; Ctrl/⌘+1…9 starts in one.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    api,
    attempt,
    canSteer,
    closeSheet,
    navigate,
    notify,
    openSheet,
    scoped,
    store,
    uid,
    worktreeReleasedOf,
} from "../store.js";
import { sessionStarted } from "../extension-ui.js";
import { listRow, replaces, sheetBody, useScreenIds } from "../screen-view.js";
import { rowNames } from "../screens.js";
import { APPLE, html, Icon, Sheet, shortPath } from "../ui.js";
import { useWorktreePreview, WorktreePreview } from "../worktree-preview.js";
import { crumbsOf, joined, nameOf, notThere, typedPath } from "./paths.js";
import { piSessionsAvailable } from "./pi-sessions.js";

/** Whether hidden folders show: kept for the next time the picker opens. */
const HIDDEN_KEY = "pocket.folderHidden";
/** Whether new sessions always open in the server's default folder: kept per browser. */
const ALWAYS_DEFAULT_KEY = "pocket.folderAlwaysDefault";
/** Touch screens go into a folder on a tap; a mouse selects on a click and goes in on a double click. */
const touch = matchMedia("(pointer: coarse)").matches;

/** Recent folders' labels: each one's name, with its parent's where two have the same name. */
export function recentLabels(paths, home) {
    const names = paths.map((path) => nameOf(path, home));

    return paths.map((path, index) =>
        names.indexOf(names[index]) === names.lastIndexOf(names[index])
            ? names[index]
            : shortPath(path, home).replace(/\\/g, "/").split("/").slice(-2).join("/"),
    );
}

/** Marks the path's field when its start is scrolled out of sight, so it fades there. */
const markCut = (crumbs) => crumbs.classList.toggle("cut", crumbs.scrollLeft > 0);

/** A line to type a name or a path into: Enter takes it, Esc lets it go. */
function LineInput({ value, placeholder, label, onSubmit, onCancel, class: className = "" }) {
    const [text, setText] = useState(value ?? "");
    const input = useRef(null);

    useEffect(() => {
        input.current?.focus();
        input.current?.setSelectionRange(text.length, text.length);
    }, []);

    return html`<form
        class=${`fp-line ${className}`}
        onSubmit=${(event) => {
            event.preventDefault();

            if (text.trim() !== "") {
                onSubmit(text.trim());
            }
        }}
    >
        <input
            ref=${input}
            class="mono"
            value=${text}
            placeholder=${placeholder}
            aria-label=${label}
            autocapitalize="off"
            autocomplete="off"
            spellcheck="false"
            enterkeyhint="go"
            onInput=${(event) => setText(event.currentTarget.value)}
            onKeyDown=${(event) => {
                // Esc lets go of the line, not the whole picker.
                if (event.key === "Escape") {
                    event.stopPropagation();
                    onCancel();
                }
            }}
        />
        <button class="button small primary" type="submit" disabled=${text.trim() === ""}>
            OK
        </button>
        <button class="icon-button" type="button" aria-label="Cancel" onClick=${onCancel}>
            <${Icon} name="close" size=${16} />
        </button>
    </form>`;
}

export function CwdSheet({ mode, fromList = false, workspace, start }) {
    const { view, server, me, folderFavorites: favorites, conversationId } = store.state;
    const changing = mode === "change";
    // A folder for a workspace: Add gives it back to the sheet it came from.
    const picking = mode === "pick";
    /** The workspace again, with what the person did there. */
    const backToWorkspace = (more = {}) =>
        openSheet({
            type: "workspace",
            id: workspace.id,
            draft: { ...workspace.draft, ...more },
        });
    const close = picking ? () => backToWorkspace() : closeSheet;
    const owner = me?.role === "owner";
    const worktreesEnabled = server?.worktreesEnabled !== false;
    const [alwaysDefault, setAlwaysDefault] = useState(
        () => localStorage.getItem(ALWAYS_DEFAULT_KEY) === "1",
    );
    // Where it opens: default folder if pinned (or if the open session's worktree was released), else the folder of
    // the session you are in (Issue #96).
    const initial =
        start ??
        (worktreeReleasedOf(conversationId) || (!changing && alwaysDefault && server?.defaultCwd)
            ? (server?.defaultCwd ?? "~")
            : (view.agent?.cwd ?? server?.defaultCwd ?? "~"));
    const [opening] = useState(() => store.state.sheet);
    const keys = useRef(null);
    const placeId = useScreenIds();
    const [loading, setLoading] = useState(true);
    const [listing, setListing] = useState(null);
    const [failed, setFailed] = useState(null);
    // The folder a click selected (mouse only): Open takes it over the one you are in.
    const [selected, setSelected] = useState(null);
    const [hidden, setHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === "1");
    const [worktree, setWorktree] = useState(false);
    // Typing a new folder's name, or a path to go to; and a path typed that is not there yet.
    const [naming, setNaming] = useState(false);
    const [editing, setEditing] = useState(null);
    const [missing, setMissing] = useState(null);
    // Why a favorite in `missing` does not open, when it is there but is no folder to open (a link to nothing, a file).
    const [missingWhy, setMissingWhy] = useState(null);
    const [busy, setBusy] = useState(false);
    // Set at once, unlike busy: a second shortcut in the same moment does not start a second session.
    const starting = useRef(false);
    // The key of a worktree start while it can be cancelled: a slow disk can take minutes. Closing the picker does not.
    const [making, setMaking] = useState(null);
    const [saving, setSaving] = useState(false);
    const list = useRef(null);
    const previousList = useRef(null);
    const crumbsBox = useRef(null);
    // Only the latest read shows: a slow one answering after a later click is dropped.
    const asked = useRef(0);
    // Letters typed in the list jump to the folder they start; they add up for a moment.
    const typed = useRef({ text: "", at: 0 });
    // Event-time snapshot so keyboard shortcuts and Open never read stale opt-in or target state.
    const live = useRef(null);
    const home = listing?.home ?? server?.home;
    const folder = listing?.path ?? null;
    const dirs = listing?.dirs ?? [];
    const target = selected ?? folder;
    const here = changing && target !== null && target === view.agent?.cwd;
    const previewEndpoint =
        !changing && worktree && target !== null
            ? `worktree-preview?cwd=${encodeURIComponent(target)}`
            : null;
    const worktreePreview = useWorktreePreview({
        enabled: !changing && worktree,
        endpoint: previewEndpoint,
        worktreesEnabled,
        debounceMs: 120,
    });
    const worktreeBlocked = !changing && worktree && !worktreePreview.ready;

    /** Show a folder; `select`, a folder in it to select (the one stepped up from, with a mouse). */
    const load = (path, { showHidden = hidden, select = null } = {}) => {
        const ask = ++asked.current;

        setLoading(true);

        return api(`fs?path=${encodeURIComponent(path)}${showHidden ? "&hidden=1" : ""}`).then(
            (result) => {
                if (ask !== asked.current) {
                    return;
                }

                const nextSelected = touch ? null : select;
                const nextTarget = nextSelected ?? result.path;

                if (live.current && nextTarget !== live.current.target) {
                    live.current.target = nextTarget;
                    live.current.ready = false;
                }

                setLoading(false);
                setListing(result);
                setFailed(null);
                setSelected(nextSelected);
                setMissing(null);
                setEditing(null);
                setNaming(false);
            },
            (error) => {
                if (ask !== asked.current) {
                    return;
                }

                setLoading(false);

                // A favorite that does not open, however, gets the banner, which can remove it.
                if (notThere(error, path) || store.state.folderFavorites.includes(path)) {
                    setMissing(path);
                    setMissingWhy(notThere(error, path) ? null : error.message);
                    setEditing(null);
                } else if (listing) {
                    notify("error", error.message);
                } else {
                    setFailed(error.message);
                }
            },
        );
    };

    useEffect(() => {
        load(initial);
    }, []);

    // A new folder shows from its top, or with the selected one in view; its path shows to its end. Keys go to the
    // list, with a mouse and keyboard.
    useLayoutEffect(() => {
        if (crumbsBox.current) {
            crumbsBox.current.scrollLeft = crumbsBox.current.scrollWidth;
            markCut(crumbsBox.current);
        }

        const row =
            selected && list.current?.querySelector(`.fp-row[data-path="${CSS.escape(selected)}"]`);

        if (row) {
            row.scrollIntoView({ block: "nearest" });
        } else if (list.current) {
            list.current.scrollTop = 0;
        }

        if (!touch && !naming && editing === null) {
            list.current?.focus({ preventScroll: true });
        }
    }, [folder]);

    // Selecting a screen or taking it back can remount Entries without changing the folder.
    // Restore its keys only when that move dropped focus, never over a field or another sheet.
    useLayoutEffect(() => {
        if (
            previousList.current &&
            previousList.current !== list.current &&
            document.activeElement === document.body &&
            store.state.sheet === opening &&
            !touch &&
            !naming &&
            editing === null
        ) {
            list.current?.focus({ preventScroll: true });
        }

        previousList.current = list.current;
    });

    useEffect(() => {
        if (selected) {
            list.current
                ?.querySelector(`.fp-row[data-path="${CSS.escape(selected)}"]`)
                ?.scrollIntoView({ block: "nearest" });
        }
    }, [selected]);

    const up = () => listing?.parent && load(listing.parent, { select: listing.path });

    /** Make a folder and go into it: Open starts there. */
    const make = async (path) => {
        try {
            const made = await api("fs", { path });

            await load(made.path);
        } catch (error) {
            notify("error", error.message);
        }
    };

    const selectFolder = (next) => {
        const nextTarget = next ?? folder;

        if (live.current && nextTarget !== live.current.target) {
            live.current.target = nextTarget;
            live.current.ready = false;
        }

        setSelected(next);
    };

    const toggleWorktree = (checked) => {
        if (live.current) {
            live.current.worktree = checked;

            if (checked) {
                live.current.ready = false;
            }
        }

        setWorktree(checked);
    };

    /** Start the session in the folder Open names (or a favorite's), or move this one there. */
    const use = async (path) => {
        const current = live.current;
        const chosen = path === undefined ? current.target : path;

        if (
            chosen === null ||
            starting.current ||
            (changing && chosen === store.state.view.agent?.cwd) ||
            (!changing && current.worktree && (!current.ready || chosen !== current.target))
        ) {
            return;
        }

        if (picking) {
            const { add, remove } = workspace.draft;

            backToWorkspace({
                add: [...new Set([...add, chosen])],
                remove: remove.filter((each) => each !== chosen),
            });

            return;
        }

        starting.current = true;
        setBusy(true);

        try {
            if (changing) {
                await actions.configure({ cwd: chosen });
                closeSheet();
            } else {
                const start = current.worktree ? uid() : undefined;

                setMaking(start ?? null);
                const created = await actions.createSession(chosen, {
                    worktree: current.worktree,
                    start,
                });

                navigate(created.id);

                // New in the session list: extensions' filters that are on can make it meet them.
                if (fromList) {
                    sessionStarted(created.id);
                }
            }
        } catch (error) {
            // 499: cancelled, with nothing left of it.
            if (error.status !== 499) {
                notify("error", error.message);
            }
        } finally {
            starting.current = false;
            setBusy(false);
            setMaking(null);
        }
    };

    /** Cancel closes the picker, or first stops the worktree that is being made. */
    const cancel = () => (making === null ? close() : attempt(() => actions.cancelStart(making)));

    live.current = {
        favorites,
        worktree,
        target,
        ready: worktreePreview.ready,
        load,
        use,
    };

    const mayStar = canSteer() && !scoped();
    const starred = target !== null && favorites.includes(target);

    /** Star or unstar a folder. The list changes when the server says it did, on every device. */
    const setFavorite = (path, on) =>
        attempt(async () => {
            setSaving(true);

            try {
                await api("folder-favorites", { path, starred: on });

                return true;
            } finally {
                setSaving(false);
            }
        });

    const toggleFavorite = () => {
        setFavorite(target, !starred);
        // The list keeps the keys: the star, off while it saves, would drop the focus to the page.
        list.current?.focus({ preventScroll: true });
    };

    // Ctrl/⌘+1…9 starts a session in a favorite, while this is the New session picker on top. Caught before the
    // app's own keys; Alt+1…9 (sessions) has Alt, so it never gets here.
    useLayoutEffect(() => {
        if (changing) {
            return;
        }

        const shortcut = (event) => {
            const current = live.current;
            const sheet = store.state.sheet;
            const mod = APPLE ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
            const digit = /^Digit([1-9])$/.exec(event.code);
            const favorite = digit && current.favorites[Number(digit[1]) - 1];

            if (
                !mod ||
                !favorite ||
                event.altKey ||
                event.shiftKey ||
                event.isComposing ||
                sheet?.type !== "cwd" ||
                sheet.mode !== "new" ||
                store.state.launcher
            ) {
                return;
            }

            event.preventDefault();
            event.stopImmediatePropagation();

            if (!event.repeat) {
                if (current.worktree) {
                    if (favorite !== current.target) {
                        current.load(favorite);
                    } else if (current.ready) {
                        current.use(favorite);
                    }
                } else {
                    current.use(favorite);
                }
            }
        };

        addEventListener("keydown", shortcut, true);

        return () => removeEventListener("keydown", shortcut, true);
    }, [changing]);

    const toggleHidden = () => {
        const next = !hidden;

        localStorage.setItem(HIDDEN_KEY, next ? "1" : "0");
        setHidden(next);

        if (folder !== null) {
            load(folder, { showHidden: next, select: selected });
        }
    };

    const toggleAlwaysDefault = () => {
        const next = !alwaysDefault;

        localStorage.setItem(ALWAYS_DEFAULT_KEY, next ? "1" : "0");
        setAlwaysDefault(next);
    };

    /** A path typed: whole (root, home, drive, or share), or a name in the folder you are in. */
    const goTo = (text) => load(typedPath(text, folder));

    // The list's keys, as a file dialog's: arrows select, Enter goes into the selected folder (or opens the one you are
    // in), Ctrl+Enter opens, Backspace goes up, letters jump to a folder, and / or ~ starts a path.
    const onKeyDown = (event) => {
        if (event.target !== list.current || event.isComposing) {
            return;
        }

        const at = dirs.findIndex((dir) => dir.path === selected);

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();

            if (event.altKey && event.key === "ArrowUp") {
                up();

                return;
            }

            const next =
                at < 0
                    ? event.key === "ArrowDown"
                        ? 0
                        : dirs.length - 1
                    : Math.max(
                          0,
                          Math.min(dirs.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)),
                      );

            selectFolder(dirs[next]?.path ?? null);
        } else if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            selectFolder(dirs[event.key === "Home" ? 0 : dirs.length - 1]?.path ?? null);
        } else if (event.key === "Enter") {
            event.preventDefault();

            if (event.ctrlKey || event.metaKey || at < 0) {
                use();
            } else {
                load(selected);
            }
        } else if (event.key === "Backspace") {
            event.preventDefault();
            up();
        } else if ((event.ctrlKey || event.metaKey) && event.key === "l") {
            event.preventDefault();
            setEditing(folder ?? "");
        } else if (event.key === "/" || event.key === "~") {
            event.preventDefault();
            setEditing(event.key);
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const now = Date.now();
            const text =
                (now - typed.current.at < 800 ? typed.current.text : "") + event.key.toLowerCase();
            const found = dirs.find((dir) => dir.name.toLowerCase().startsWith(text));

            typed.current = { text, at: now };

            if (found) {
                selectFolder(found.path);
            }
        }
    };

    const crumbs = folder === null ? [] : crumbsOf(folder, home);
    const liveCwds = new Set();
    const releasedCwds = new Set();

    for (const session of store.state.sessions) {
        (worktreeReleasedOf(session) ? releasedCwds : liveCwds).add(session.cwd);
    }

    const recent = (listing?.recent ?? []).filter(
        (path) => !favorites.includes(path) && (!releasedCwds.has(path) || liveCwds.has(path)),
    );
    const favoriteLabels = recentLabels(favorites, home);
    const labels = recentLabels(recent, home);
    const drives = listing?.drives ?? [];
    const places = [
        ...(server?.defaultCwd && server.defaultCwd !== home && server.defaultCwd !== "/"
            ? [
                  {
                      path: server.defaultCwd,
                      name: "Default folder",
                      icon: "folder",
                      pin: !changing,
                  },
              ]
            : []),
        ...(home ? [{ path: home, name: "Home", icon: "home" }] : []),
        ...(drives.length > 0
            ? drives.map((drive) => ({
                  path: drive,
                  name: drive.replace(/[\\/]+$/, ""),
                  icon: "monitor",
              }))
            : [{ path: "/", name: "Computer", icon: "monitor" }]),
    ];

    const place = (path, name, icon, key = null, pin = false) => {
        const button = html`<button
            key=${pin ? undefined : path}
            type="button"
            class=${`fp-place ${path === folder ? "on" : ""}`}
            title=${shortPath(path, home)}
            aria-current=${path === folder ? "location" : undefined}
            onClick=${() => load(path)}
        >
            <${Icon} name=${icon} size=${15} />
            <span>${name}</span>
            ${key && html`<span class="fp-key">${key}</span>`}
        </button>`;

        if (!pin) {
            return button;
        }

        return html`<div key=${path} class="fp-place-row">
            ${button}
            <button
                type="button"
                class=${`fp-pin ${alwaysDefault ? "on" : ""}`}
                aria-pressed=${alwaysDefault ? "true" : "false"}
                title=${alwaysDefault ? "Always open new sessions here" : "Open new sessions here by default"}
                aria-label=${alwaysDefault ? "Always open new sessions here" : "Open new sessions here by default"}
                onClick=${toggleAlwaysDefault}
            >
                <${Icon} name="pin" size=${13} />
            </button>
        </div>`;
    };

    const title = picking
        ? "Add a folder"
        : changing
          ? "Move this session: pick a folder"
          : "New session: pick a folder";
    const toolbar = html`
        <div class="fp-bar">
            <button
                type="button"
                class="icon-button"
                aria-label="Up one folder"
                title="Up one folder (Backspace)"
                disabled=${!listing?.parent}
                onClick=${up}
            >
                <${Icon} name="up" size=${18} />
            </button>
            ${
                editing !== null
                    ? html`<${LineInput}
                          class="fp-path-input"
                          value=${editing}
                          placeholder="A path: ~/code, /srv or D:"
                          label="Go to a path"
                          onSubmit=${goTo}
                          onCancel=${() => {
                              setEditing(null);
                              list.current?.focus({ preventScroll: true });
                          }}
                      />`
                    : html`<nav
                          class="fp-crumbs"
                          ref=${crumbsBox}
                          onScroll=${(event) => markCut(event.currentTarget)}
                          aria-label="Folder"
                          title="Click the path's end to type one (Ctrl+L)"
                      >
                          ${crumbs.map((crumb, index) =>
                              index === crumbs.length - 1
                                  ? html`<button
                                        key=${crumb.path}
                                        type="button"
                                        class="fp-crumb here"
                                        aria-current="location"
                                        aria-label=${`${crumb.name}: type a path`}
                                        onClick=${() => setEditing(folder)}
                                    >
                                        ${crumb.name}
                                    </button>`
                                  : html`<button
                                            key=${crumb.path}
                                            type="button"
                                            class="fp-crumb"
                                            onClick=${() => load(crumb.path)}
                                        >
                                            ${crumb.name}
                                        </button>
                                        <${Icon}
                                            key=${`${crumb.path}/`}
                                            name="chevron"
                                            size=${11}
                                            class="fp-sep"
                                        />`,
                          )}
                      </nav>`
            }
            <button
                type="button"
                class="button small fp-new"
                disabled=${folder === null}
                onClick=${() => {
                    setEditing(null);
                    setNaming(true);
                }}
            >
                <${Icon} name="plus" size=${14} /> New folder
            </button>
        </div>
        ${
            missing !== null &&
            html`<div class="folder-missing">
                <span>
                    ${missingWhy ?? html`<span class="mono">${shortPath(missing, home)}</span> isn't there.`}
                </span>
                <span class="fp-missing-actions">
                    ${
                        missingWhy === null &&
                        html`<button class="button small" onClick=${() => make(missing)}>
                            Create it
                        </button>`
                    }
                    ${
                        // A favorite that is gone is unstarred here: the star acts only on a folder that opens.
                        mayStar &&
                        favorites.includes(missing) &&
                        html`<button
                            class="button small"
                            disabled=${saving}
                            onClick=${() =>
                                setFavorite(missing, false).then(
                                    (done) => done && setMissing(null),
                                )}
                        >
                            Remove from favorites
                        </button>`
                    }
                    <button
                        class="icon-button"
                        aria-label="Never mind"
                        onClick=${() => setMissing(null)}
                    >
                        <${Icon} name="close" size=${15} />
                    </button>
                </span>
            </div>`
        }
    `;
    const placesPane = html`
        <nav class="fp-places" aria-label="Places">
            ${places.map((each) => place(each.path, each.name, each.icon, null, each.pin))}
            ${favorites.length > 0 && html`<div class="fp-places-title">Favorites</div>`}
            ${favorites.map((path, index) =>
                place(
                    path,
                    favoriteLabels[index],
                    "star",
                    !changing && !touch && index < 9
                        ? `${APPLE ? "⌘" : "Ctrl+"}${index + 1}`
                        : null,
                ),
            )}
            ${recent.length > 0 && html`<div class="fp-places-title">Recent</div>`}
            ${recent.map((path, index) => place(path, labels[index], "folder"))}
            ${
                !changing &&
                !picking &&
                piSessionsAvailable() &&
                html`<button
                    type="button"
                    class="link small fp-pi"
                    onClick=${() => openSheet({ type: "pi-sessions" })}
                >
                    Continue a Pi session…
                </button>`
            }
        </nav>
    `;

    // A directory id belongs only to this listing. The current folder is separate from its entries.
    if (keys.current?.listing !== listing) {
        keys.current = { listing, prefix: uid() };
    }

    const idOfDir = (index) => `${keys.current.prefix}:${index + 1}`;

    const entriesPane = html`
        <div
            class="fp-list"
            ref=${list}
            role="listbox"
            aria-label="Folders"
            tabindex="0"
            onKeyDown=${onKeyDown}
        >
            ${
                naming &&
                html`<${LineInput}
                    class="fp-naming"
                    placeholder="Folder name"
                    label="The new folder's name"
                    onSubmit=${(name) => make(joined(folder, name))}
                    onCancel=${() => {
                        setNaming(false);
                        list.current?.focus({ preventScroll: true });
                    }}
                />`
            }
            ${failed && html`<p class="fp-note">${failed}</p>`}
            ${!listing && !failed && html`<p class="fp-note">Opening…</p>`}
            ${dirs.map((dir, index) =>
                listRow(
                    idOfDir(index),
                    html`<button
                        key=${dir.path}
                        type="button"
                        tabindex="-1"
                        class=${`fp-row ${dir.path === selected ? "on" : ""}`}
                        role="option"
                        aria-selected=${dir.path === selected ? "true" : "false"}
                        data-path=${dir.path}
                        title=${touch ? undefined : "Double-click to open"}
                        onClick=${() => {
                            if (touch) {
                                load(dir.path);

                                return;
                            }

                            // The list keeps the keys: a click gives the row the focus, which the list's keys ignore.
                            selectFolder(dir.path);
                            list.current?.focus({ preventScroll: true });
                        }}
                        onDblClick=${() => !touch && load(dir.path)}
                    >
                        <${Icon} name="folder" size=${16} />
                        <span class="fp-name">${dir.name}</span>
                        ${touch && html`<${Icon} name="chevron" size=${14} class="fp-chev" />`}
                    </button>`,
                ),
            )}
            ${listing && dirs.length === 0 && html`<p class="fp-note">No folders in here.</p>`}
        </div>
    `;
    const footer = html`
        <div class="fp-foot">
            <div class="fp-target" title=${target ? shortPath(target, home) : ""}>
                <span class="muted">Folder:</span>
                <span class="mono"><bdi>${target ? shortPath(target, home) : "…"}</bdi></span>
                ${
                    mayStar &&
                    target !== null &&
                    html`<button
                        type="button"
                        class=${`icon-button fp-star ${starred ? "on" : ""}`}
                        aria-pressed=${starred ? "true" : "false"}
                        aria-label=${starred ? "Remove from favorites" : "Add to favorites"}
                        title=${starred ? "Remove from favorites" : "Add to favorites"}
                        disabled=${saving}
                        onClick=${toggleFavorite}
                    >
                        <${Icon} name="star" size=${15} />
                    </button>`
                }
            </div>
            ${
                !changing &&
                html`<${WorktreePreview}
                    active=${worktree}
                    state=${worktreePreview}
                    owner=${owner}
                    compact=${true}
                />`
            }
            <div class="fp-options">
                ${
                    !changing &&
                    !picking &&
                    html`<label
                        class=${`check${!worktreesEnabled && !worktree ? " disabled" : ""}`}
                        title=${
                            !worktreesEnabled && !worktree
                                ? "New worktrees are turned off by the owner"
                                : "The session gets a branch of its own, apart from this folder"
                        }
                    >
                        <input
                            type="checkbox"
                            checked=${worktree}
                            disabled=${!worktreesEnabled && !worktree}
                            onChange=${(event) => toggleWorktree(event.currentTarget.checked)}
                        />
                        Own git worktree${
                            !worktreesEnabled && !worktree
                                ? html` <span class="muted small">(turned off)</span>`
                                : ""
                        }
                    </label>`
                }
                <label class="check">
                    <input type="checkbox" checked=${hidden} onChange=${toggleHidden} /> Show hidden
                </label>
            </div>
            <div class="fp-buttons">
                <button type="button" class="button" onClick=${cancel}>Cancel</button>
                <button
                    type="button"
                    class="button primary"
                    title=${touch ? undefined : "Ctrl+Enter"}
                    disabled=${target === null || busy || here || worktreeBlocked}
                    onClick=${() => use()}
                >
                    ${
                        here
                            ? "Already here"
                            : picking
                              ? "Add"
                              : changing
                                ? "Move here"
                                : making
                                  ? "Starting…"
                                  : "Open"
                    }
                </button>
            </div>
        </div>
    `;
    const replacement = replaces("cwd");
    const original = html`<div class="fp-main">${placesPane}${entriesPane}</div>${!replacement && footer}`;

    // No action accepts a path. Even a body that draws its own directory tree cannot
    // take over the host target, worktree warning, name entry or cancellation.
    const describe = () => {
        const { prefix } = keys.current;
        const byId = new Map();
        let targetId = folder !== null && target === folder ? prefix : null;
        const entries = dirs.map((dir, index) => {
            const id = idOfDir(index);

            byId.set(id, dir.path);

            if (dir.path === target) {
                targetId = id;
            }

            return Object.freeze({ id, position: index + 1 });
        });

        const available = () => {
            const now = store.state;
            const { turns, conversation } = now.view;

            return (
                !!me &&
                now.me?.role === me.role &&
                canSteer() &&
                !scoped() &&
                !loading &&
                !busy &&
                !starting.current &&
                !naming &&
                editing === null &&
                missing === null &&
                !failed &&
                listing !== null &&
                now.sheet === opening &&
                (!changing ||
                    (!now.missing &&
                        conversation?.id === conversationId &&
                        (!turns?.on || turns.driver === now.me.id) &&
                        !worktreeReleasedOf(conversationId) &&
                        now.view.workspaceUnavailable == null))
            );
        };

        const canOpen = () =>
            available() &&
            targetId !== null &&
            !here &&
            !worktreeBlocked &&
            (!worktree || store.state.server?.worktreesEnabled !== false);
        const canFavorite = () =>
            available() &&
            targetId !== null &&
            !saving &&
            store.state.folderFavorites === favorites;

        return {
            model: {
                entries: Object.freeze(entries),
                targetId,
                canOpen: canOpen(),
                canGoUp: available() && !!listing?.parent,
                canFavorite: canFavorite(),
                starred,
            },
            parts: {
                Places: () => placesPane,
                Entries: () => entriesPane,
                ...(!replacement && { Footer: () => footer }),
            },
            replace: () => {
                const rows = [
                    ...places.map(({ path, name }) => [path, name, "place"]),
                    ...favorites.map((path, index) => [path, favoriteLabels[index], "favorite"]),
                    ...recent.map((path, index) => [path, labels[index], "recent"]),
                ];
                const byPlace = new Map();
                const shortcuts = rows.map(([path, label, group], index) => {
                    const id = placeId(`${group}:${path}`);

                    byPlace.set(id, path);

                    return Object.freeze({ id, label, group, position: index + 1 });
                });

                return {
                    model: {
                        mode: changing ? "change" : picking ? "pick" : "new",
                        location: folder ? shortPath(folder, home) : "",
                        loading,
                        hidden,
                        places: Object.freeze(shortcuts),
                    },
                    actions: {
                        select(id) {
                            if (available() && (id === null || byId.has(id))) {
                                selectFolder(id === null ? null : byId.get(id));
                            }
                        },
                        visit(id) {
                            if (
                                available() &&
                                byPlace.has(id) &&
                                store.state.folderFavorites === favorites
                            ) {
                                load(byPlace.get(id));
                            }
                        },
                        toggleHidden: () => available() && toggleHidden(),
                    },
                };
            },
            name: rowNames(dirs.map((dir, index) => [idOfDir(index), dir.name])),
            actions: {
                enter(id) {
                    if (available() && byId.has(id)) {
                        load(byId.get(id));
                    }
                },
                up() {
                    if (available()) {
                        up();
                    }
                },
                open(id) {
                    if (id === targetId && canOpen() && live.current.target === target) {
                        use();
                    }
                },
                toggleFavorite(id) {
                    if (id === targetId && canFavorite() && live.current.target === target) {
                        toggleFavorite();
                    }
                },
            },
        };
    };

    return html`<${Sheet}
        title=${title}
        onClose=${close}
        wide=${true}
        size="wide"
        className="folder-sheet"
    >
        ${toolbar}
        ${
            replacement && (naming || failed)
                ? original
                : sheetBody(opening, title, close, original, describe)
        }
        ${replacement && footer}
    <//>`;
}
