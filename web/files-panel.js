// The Files tile: the session's folder as a tree beside a file viewer, and Changes, a review of its uncommitted
// changes. It docks beside the conversation where the Browser and People panels do (one of them at a time), and
// covers the screen on phones. Alt+E, the menu's Files tile, the launcher, or /files show it (and the top bar's folder
// button while it is open, or Alt+E, hides it); the top bar's count of changes opens it on Changes.

import { useEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { DiffReview, KIND_LETTERS, reloadChanges, useChanges, useWidth } from "./diff.js";
import { loadFiles, suggestFiles } from "./files.js";
import { FileView } from "./sheets/file.js";
import {
    actions,
    canSteer,
    canUploadRemoteFile,
    closePeople,
    isRemoteWorkspace,
    notify,
    panelsBeside,
    remoteRelativePath,
    remoteWorkspaceGeneration,
    remoteWorkspaceMachine,
    remoteWorkspacePath,
    store,
} from "./store.js";
import {
    dragWidth,
    formatBytes,
    html,
    Icon,
    Loader,
    Marked,
    revealAsked,
    revealFile,
    shortPath,
    usePresence,
} from "./ui.js";

const WIDTH_KEY = "pocket.filesWidth";
/** Tree and viewer side by side from this width of the tile; one at a time below it. */
const SIDE_BY_SIDE = 600;
/** Hard client-side display ceiling matching server's 10 MiB explicit remote upload limit. */
const MAX_REMOTE_UPLOAD_BYTES = 10 * 1024 * 1024;

function isUnknownUploadOutcome(error) {
    const status = error?.status;

    return status === undefined || status === 0 || status >= 502;
}

function sanitizeDisplayFilename(raw) {
    const base = String(raw ?? "")
        .split(/[\\/]/)
        .pop();
    const cleaned = (base ?? "")
        .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
        .replace(/\s+/g, " ")
        .trim();

    if (cleaned === "" || cleaned === "." || cleaned === "..") {
        return "upload";
    }

    return cleaned.slice(0, 80);
}

/**
 * The tile is for people who can steer in a local workspace, or an eligible live owner in a remote
 * workspace whose view advertises `workspaceRead.files`.
 */
export const filesAvailable = () => {
    const state = store.state;

    if (state.conversationId === null) {
        return false;
    }

    if (isRemoteWorkspace(state)) {
        return Boolean(state.view.workspaceRead?.files);
    }

    return canSteer();
};

/** Show or hide the tile. It takes the Browser and People panels' place. */
export function setFilesOpen(open, tab) {
    if (open && !filesAvailable()) {
        return;
    }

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

/** Folders' entries, per scope and folder, kept while the tile is open again and again. */
const folders = new Map();
/** How many folders are kept: the oldest go first. */
const FOLDERS_KEPT = 300;

function folderScopeKey(state = store.state) {
    const id = state.conversationId;
    const cwd = state.view.agent?.cwd ?? state.view.conversation?.cwd ?? "";
    const read = isRemoteWorkspace(state) ? Boolean(state.view.workspaceRead?.files) : "local";
    const gen = remoteWorkspaceGeneration(state);
    const branch = isRemoteWorkspace(state) ? JSON.stringify(state.view.branch ?? null) : "";

    return `${id}\u0000${cwd}\u0000${state.me?.id ?? ""}\u0000${state.me?.role ?? ""}\u0000${read}\u0000${gen}\u0000${branch}`;
}

function clearFoldersFor(conversationId = null) {
    if (conversationId === null || conversationId === undefined) {
        folders.clear();

        return;
    }

    const prefix = `${conversationId}\u0000`;

    for (const key of folders.keys()) {
        if (key.startsWith(prefix)) {
            folders.delete(key);
        }
    }
}

if (typeof addEventListener === "function") {
    addEventListener("pocket:workspaceClear", (event) => {
        clearFoldersFor(event.detail?.conversationId ?? null);
    });
    addEventListener("pocket:signedOut", () => {
        folders.clear();
    });
}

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
function useFolder(id, path, version, scopeKey) {
    const key = `${scopeKey}\u0000${path}`;
    const [state, setState] = useState(() => folders.get(key) ?? null);

    useEffect(() => {
        let live = true;

        if (folders.has(key)) {
            setState(folders.get(key));
        } else {
            setState(null);
        }

        actions.view(path).then(
            (folder) => {
                if (!live || store.state.conversationId !== id || folderScopeKey() !== scopeKey) {
                    return;
                }

                const entries =
                    folder.kind === "folder"
                        ? folder.entries.filter((entry) => !HIDDEN.has(entry.name))
                        : [];
                const next = { entries, truncated: folder.truncated === true };

                folders.delete(key);

                if (folders.size >= FOLDERS_KEPT) {
                    folders.delete(folders.keys().next().value);
                }

                folders.set(key, next);
                setState(next);
            },
            (failure) => {
                if (live && store.state.conversationId === id && folderScopeKey() === scopeKey) {
                    setState({ entries: [], error: failure.message });
                }
            },
        );

        return () => {
            live = false;
        };
    }, [key, version]);

    return state;
}

/** One folder's entries in the tree, and the open folders under it. */
function TreeFolder({ path, depth, ctx }) {
    const folder = useFolder(ctx.id, path, ctx.version, ctx.scopeKey);

    if (folder === null) {
        return html`<div class="ft-row muted" style=${`--depth:${depth}`}>…</div>`;
    }

    if (folder.error) {
        return html`<div class="ft-row muted small" style=${`--depth:${depth}`}>${folder.error}</div>`;
    }

    if (folder.entries.length === 0) {
        return html`<div class="ft-row muted small" style=${`--depth:${depth}`}>
            <em>(empty)</em>
        </div>`;
    }

    return html`${folder.entries.map((entry) => {
        const full = path === "." ? entry.name : `${path}/${entry.name}`;
        const open = entry.dir && ctx.expanded.has(full);
        const change = ctx.changed.get(full);
        const inside = entry.dir && ctx.changedDirs.has(full);

        return html`<div key=${entry.name} role="none">
            <button
                type="button"
                role="treeitem"
                aria-expanded=${entry.dir ? (open ? "true" : "false") : undefined}
                class=${`ft-row ${entry.dir ? "dir" : "file"} ${ctx.selected === full ? "on" : ""} ${entry.name.startsWith(".") ? "dot" : ""} ${change ? `changed ${change}` : ""}`}
                style=${`--depth:${depth}`}
                data-path=${full}
                title=${entry.name}
                onClick=${(event) =>
                    !ctx.remote && revealAsked(event)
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
                <span class="ft-name">${entry.name}</span>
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
function Matches({ query, root, remote, onPick }) {
    const found = suggestFiles(query);

    if (found.loading && found.items.length === 0) {
        return html`<p class="muted small ft-note">Listing the folder…</p>`;
    }

    if (found.items.length === 0) {
        return html`<p class="muted small ft-note">No file matches “${query}”.</p>`;
    }

    return html`<div class="ft-matches" role="listbox">
        ${found.items.map((entry) => {
            const clean = entry.path.replace(/\/$/, "");
            const target = remote ? clean : `${root}/${clean}`;

            return html`<button
                type="button"
                class="ft-row match"
                role="option"
                data-path=${target}
                onClick=${(event) =>
                    !remote && revealAsked(event)
                        ? revealFile(event.currentTarget.dataset.path)
                        : onPick(event.currentTarget.dataset.path, entry.dir)}
            >
                <${Icon} name=${entry.dir ? "folder" : "file"} size=${14} />
                <span class="ft-name"><${Marked} text=${entry.name} hits=${entry.nameHits} /></span>
                <span class="ft-parent"><${Marked} text=${entry.parent} hits=${entry.parentHits} /></span>
            </button>`;
        })}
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
        const right = tile.getBoundingClientRect().right;

        dragWidth(event, {
            element: tile,
            property: "flex-basis",
            widthAt: (each) =>
                Math.round(Math.min(innerWidth - 420, Math.max(320, right - each.clientX))),
            done: (width) => {
                document.documentElement.style.setProperty("--files-w", `${width}px`);
                localStorage.setItem(WIDTH_KEY, String(width));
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
    const { conversationId: id, view, server, filesTarget } = store.state;
    const root = view.agent?.cwd ?? view.conversation?.cwd ?? "";
    const remote = isRemoteWorkspace();
    const treeRoot = remote ? "." : root;
    const scopeKey = folderScopeKey();
    const uploadAllowed = remote && canUploadRemoteFile();
    const machine = remote ? remoteWorkspaceMachine(root) : "";
    const sessionRemotePath = remote ? remoteWorkspacePath(root).replace(/\/+$/, "") : "";
    const targetFolderRel = `.pi-pocket-uploads/session-${id}`;
    const targetFolderDisplay =
        sessionRemotePath !== ""
            ? `${sessionRemotePath}/${targetFolderRel}/`
            : `${targetFolderRel}/`;
    const [expanded, setExpanded] = useState(() => (remote ? new Set() : readExpanded(id)));
    const [selected, setSelectedState] = useState(() => (remote ? null : readOpen(id)));
    const [query, setQuery] = useState("");
    const [version, setVersion] = useState(0);
    const [pendingUpload, setPendingUpload] = useState(null);
    const [uploadingRemote, setUploadingRemote] = useState(false);
    const [uploadResult, setUploadResult] = useState(null);
    const [uploadNotice, setUploadNotice] = useState(null);
    const uploadInputRef = useRef(null);
    const uploadAbortRef = useRef(null);
    // Another branch has other files: the tree and the open file are read again when it changes.
    const head = JSON.stringify(view.branch);
    const ref = useRef(null);
    const width = useWidth(ref);
    const side = width >= SIDE_BY_SIDE;
    const handled = useRef(filesTarget?.n ?? 0);
    const picks = useRef(0);

    // Abort and clear pending remote upload UI when conversation, folder, generation, account, or capabilities change.
    useEffect(() => {
        uploadAbortRef.current?.abort();
        uploadAbortRef.current = null;
        setPendingUpload(null);
        setUploadingRemote(false);
        setUploadResult(null);
        setUploadNotice(null);
    }, [scopeKey, uploadAllowed]);

    useEffect(() => {
        return () => {
            uploadAbortRef.current?.abort();
            uploadAbortRef.current = null;
        };
    }, []);

    const refreshTree = () => {
        folders.clear();
        setVersion((current) => current + 1);
        reloadChanges(id);
    };

    const handlePickRemoteUpload = (event) => {
        const file = event.currentTarget.files?.[0] ?? null;

        event.currentTarget.value = "";

        if (!file || !uploadAllowed) {
            return;
        }

        setUploadResult(null);
        setUploadNotice(null);

        if (file.size > MAX_REMOTE_UPLOAD_BYTES) {
            setPendingUpload(null);
            setUploadNotice({
                kind: "error",
                message: `Files uploaded to a remote session can be up to ${formatBytes(MAX_REMOTE_UPLOAD_BYTES)}.`,
            });

            return;
        }

        setPendingUpload({
            file,
            label: sanitizeDisplayFilename(file.name),
            size: file.size,
            cwd: root,
            generation: remoteWorkspaceGeneration(),
        });
    };

    const handleConfirmRemoteUpload = async () => {
        if (!pendingUpload || uploadingRemote || !uploadAllowed) {
            return;
        }

        const currentGeneration = remoteWorkspaceGeneration();

        if (!currentGeneration || pendingUpload.cwd !== root) {
            setPendingUpload(null);
            setUploadNotice({
                kind: "error",
                message:
                    "This session or remote machine changed before upload started. Choose the file again.",
            });

            return;
        }

        const controller = new AbortController();

        uploadAbortRef.current = controller;
        setUploadingRemote(true);
        setUploadNotice(null);
        setUploadResult(null);

        try {
            const result = await actions.remoteUpload(
                pendingUpload.file,
                { cwd: pendingUpload.cwd, generation: pendingUpload.generation },
                { signal: controller.signal, id },
            );

            if (store.state.conversationId !== id) {
                return;
            }

            setPendingUpload(null);
            setUploadResult(result);
            refreshTree();
            notify("info", `Uploaded to ${result.relativePath}`);
        } catch (failure) {
            if (store.state.conversationId !== id) {
                return;
            }

            if (failure?.name === "AbortError") {
                setUploadNotice({
                    kind: "cancelled",
                    message:
                        "Upload cancelled. Refresh Files to check whether anything appeared in the session upload folder.",
                });

                return;
            }

            setPendingUpload(null);

            if (isUnknownUploadOutcome(failure)) {
                const message = `Connection dropped while uploading to ${machine || "the remote machine"}. Outcome is unknown: do not retry automatically; refresh Files to check ${targetFolderRel}/ first.`;

                setUploadNotice({ kind: "unknown", message });
                notify("error", message);
            } else {
                const message =
                    failure?.message || "Could not upload that file to the remote machine.";

                setUploadNotice({ kind: "error", message });
                notify("error", message);
            }
        } finally {
            if (uploadAbortRef.current === controller) {
                uploadAbortRef.current = null;
            }

            setUploadingRemote(false);
        }
    };

    const handleCancelRemoteUpload = () => {
        if (uploadingRemote) {
            uploadAbortRef.current?.abort();
        } else {
            setPendingUpload(null);
        }
    };

    const setSelected = (next) => {
        if (!remote) {
            if (next) {
                sessionStorage.setItem(openKey(id), JSON.stringify({ path: next.path }));
            } else {
                sessionStorage.removeItem(openKey(id));
            }
        }

        setSelectedState(next);
    };

    /** Change which folders are open, and keep that for the tab (local sessions only). */
    const update = (change) =>
        setExpanded((before) => {
            const next = change(before);

            if (!remote) {
                sessionStorage.setItem(expandedKey(id), JSON.stringify([...next]));
            }

            return next;
        });

    /** Scroll the tree to a path's row, once its folder has loaded, while the tile is open. */
    const scrollToRow = (path, tries = 12) => {
        if (!ref.current) {
            return;
        }

        const row = ref.current.querySelector(`.ft-row[data-path="${CSS.escape(path)}"]`);

        if (row) {
            row.scrollIntoView({ block: "nearest" });
        } else if (tries > 0) {
            setTimeout(() => scrollToRow(path, tries - 1), 100);
        }
    };

    /** Open the folders down to a path, and with `self` the path itself, so the tree shows it. */
    const reveal = (path, self = false) => {
        if (remote) {
            const clean = path.replace(/^\.\//, "").replace(/^\/+/, "");

            if (clean === "" || clean === ".") {
                return;
            }

            const parts = clean.split("/").filter(Boolean);

            update((before) => {
                const next = new Set(before);

                for (let index = 1; index <= parts.length - (self ? 0 : 1); index++) {
                    next.add(parts.slice(0, index).join("/"));
                }

                return next;
            });
            scrollToRow(clean);

            return;
        }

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

    /** Open a file; `from`, the tab it was asked for from, for back to go back to. */
    const pick = (path, line, from) => {
        // `n` differs for each pick, so picking the open file again reads it again.
        setSelected({ path, line, from, n: ++picks.current });
        reveal(path);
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

            if (remote) {
                const sessionPath = remoteWorkspacePath(root).replace(/\/+$/, "");
                const raw = filesTarget.path.replace(/^\.\//, "");
                const target =
                    sessionPath && raw.startsWith(`${sessionPath}/`)
                        ? raw.slice(sessionPath.length + 1)
                        : raw;

                pick(target, filesTarget.line, filesTarget.from);

                return;
            }

            const absolute = filesTarget.path.startsWith("/")
                ? filesTarget.path
                : filesTarget.path.startsWith("~/") && server?.home
                  ? `${server.home}${filesTarget.path.slice(1)}`
                  : `${root}/${filesTarget.path.replace(/^\.\//, "")}`;

            pick(absolute, filesTarget.line, filesTarget.from);
        }
    }, [filesTarget?.n, root, remote]);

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

    const changed = new Map();
    const changedDirs = new Set();

    if (changes?.repo) {
        for (const file of changes.files) {
            const full = remote
                ? remoteRelativePath(changes.repo.root, root, file.path)
                : `${changes.repo.root}/${file.path}`;

            changed.set(full, file.kind);

            for (let at = full.lastIndexOf("/"); at > 0; at = full.lastIndexOf("/", at - 1)) {
                changedDirs.add(full.slice(0, at));
            }
        }
    }

    const ctx = {
        id,
        remote,
        scopeKey,
        expanded,
        selected: selected?.path,
        changed,
        changedDirs,
        version: `${version}:${head}`,
        toggle,
        pick,
    };

    // Where the file covers the tree, back goes back to the tree; the file slides away over it (kept a moment after).
    useBack(covering && Boolean(selected) && width > 0 && !side, closeFile);
    const [kept] = usePresence(selected, 240);
    const shown = selected ?? (side ? null : kept);
    const covered = !side && Boolean(selected);
    const name = shown?.path.split("/").pop();
    const coveredNow = useRef(covered);

    coveredNow.current = covered;
    // Focus follows the file: into its header when it covers the tree (whose row it was on goes inert), and back to
    // its row when it goes, unless something else took focus meanwhile.
    useEffect(() => {
        if (!covered) {
            return undefined;
        }

        const box = ref.current;
        const path = selected.path;

        if (document.activeElement === document.body || box?.contains(document.activeElement)) {
            box?.querySelector(".ft-view:not(.leaving) .ft-view-head button")?.focus({
                preventScroll: true,
            });
        }

        return () => {
            const left = document.activeElement;

            if (
                !coveredNow.current &&
                box?.isConnected &&
                (left === document.body || box.querySelector(".ft-view")?.contains(left))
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
                    onInput=${(event) => setQuery(event.currentTarget.value)}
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
                ${
                    uploadAllowed &&
                    html`<input
                            ref=${uploadInputRef}
                            type="file"
                            data-part="remote-upload-input"
                            hidden
                            onChange=${handlePickRemoteUpload}
                        />
                        <button
                            class="icon-button"
                            type="button"
                            data-part="remote-upload-trigger"
                            title="Upload file to this remote session folder"
                            aria-label="Upload file to remote"
                            disabled=${uploadingRemote}
                            onClick=${() => uploadInputRef.current?.click()}
                        >
                            <${Icon} name="upload" size=${15} />
                        </button>`
                }
                <button
                    class="icon-button"
                    type="button"
                    title="Look again"
                    aria-label="Refresh"
                    onClick=${refreshTree}
                >
                    <${Icon} name="reload" size=${15} />
                </button>
            </div>
            ${
                uploadAllowed &&
                pendingUpload &&
                html`<div
                    class="remote-confirm remote-upload-card"
                    data-part="remote-upload-confirm-card"
                    role="region"
                    aria-label="Confirm remote file upload"
                >
                    <p class="small">
                        <strong>Upload to remote machine <code>${machine || "ssh"}</code>?</strong>
                    </p>
                    <p class="small">
                        File: <code>${pendingUpload.label}</code> (${formatBytes(pendingUpload.size)})
                    </p>
                    <p class="small muted">
                        Destination folder: <code>${targetFolderDisplay}</code>
                    </p>
                    <p class="small muted">
                        Saved with a server-generated filename (0700 folder, 0600 file, never overwrites). Not sent to the model automatically and never opened or run.
                    </p>
                    ${
                        view.live.busy &&
                        html`<p class="err small">
                            Pi is working here: wait for it, or stop it, before uploading a file to the remote machine.
                        </p>`
                    }
                    <div class="remote-confirm-actions">
                        <button
                            type="button"
                            class="chip"
                            data-part="remote-upload-confirm"
                            disabled=${uploadingRemote || view.live.busy}
                            onClick=${handleConfirmRemoteUpload}
                        >
                            ${uploadingRemote ? "Uploading…" : "Upload to remote"}
                        </button>
                        <button
                            type="button"
                            class="chip"
                            data-part="remote-upload-cancel"
                            onClick=${handleCancelRemoteUpload}
                        >
                            Cancel
                        </button>
                    </div>
                </div>`
            }
            ${
                uploadAllowed &&
                uploadResult &&
                html`<div
                    class="remote-confirm remote-confirm-notice"
                    data-part="remote-upload-result"
                    role="status"
                >
                    <p class="small">
                        Uploaded <code>${uploadResult.originalLabel}</code> (${formatBytes(uploadResult.size)}) to <code>${uploadResult.relativePath}</code>.
                    </p>
                    <p class="small muted">
                        Stored privately on <code>${machine || "ssh"}</code>; not sent to the model, opened, or run.
                    </p>
                    <div class="remote-confirm-actions">
                        <button
                            type="button"
                            class="chip"
                            onClick=${() => setUploadResult(null)}
                        >
                            Dismiss
                        </button>
                    </div>
                </div>`
            }
            ${
                uploadAllowed &&
                uploadNotice &&
                html`<div
                    class="remote-confirm remote-confirm-notice"
                    data-part="remote-upload-notice"
                    data-kind=${uploadNotice.kind}
                    role="status"
                >
                    <p class="err small">${uploadNotice.message}</p>
                    <div class="remote-confirm-actions">
                        ${
                            (uploadNotice.kind === "unknown" ||
                                uploadNotice.kind === "cancelled") &&
                            html`<button
                                type="button"
                                class="chip"
                                data-part="remote-upload-refresh"
                                onClick=${() => {
                                    setUploadNotice(null);
                                    refreshTree();
                                }}
                            >
                                Refresh Files
                            </button>`
                        }
                        <button
                            type="button"
                            class="chip"
                            onClick=${() => setUploadNotice(null)}
                        >
                            Dismiss
                        </button>
                    </div>
                </div>`
            }
            <div class="ft-tree" role="tree" aria-label="Files" onKeyDown=${onTreeKey}>
                ${
                    query === ""
                        ? html`<${TreeFolder} path=${treeRoot} depth=${0} ctx=${ctx} />`
                        : html`<${Matches}
                              query=${query}
                              root=${treeRoot}
                              remote=${remote}
                              onPick=${(path, dir) => {
                                  setQuery("");

                                  if (dir) {
                                      reveal(path, true);
                                  } else {
                                      pick(path);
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
                      <div class="ft-view-head">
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
                          <strong class="ft-view-name" title=${shown.path}>${name}</strong>
                          ${
                              side &&
                              html`<button
                                  class="icon-button"
                                  type="button"
                                  aria-label="Close the file"
                                  title="Close the file"
                                  onClick=${() => setSelected(null)}
                              >
                                  <${Icon} name="close" size=${16} />
                              </button>`
                          }
                      </div>
                      <${FileView}
                          key=${`${shown.path}:${shown.line ?? ""}:${head}`}
                          path=${shown.path}
                          line=${shown.line}
                          refresh=${shown.n}
                          onOpen=${(path) => pick(path)}
                      />
                  </div>`
                : side &&
                  html`<div class="ft-view ft-empty">
                      <${Icon} name="file" size=${26} />
                      <p class="muted small">Pick a file to read it here.</p>
                  </div>`
        }
    </div>`;
}

export function FilesPanel(props) {
    return filesAvailable() ? html`<${FilesPanelContent} ...${props} />` : null;
}

function FilesPanelContent({ leaving = false }) {
    const { conversationId: id, filesTab, view, server } = store.state;
    const root = view.agent?.cwd ?? view.conversation?.cwd ?? "";
    const remote = isRemoteWorkspace();
    const rootLabel = remote
        ? shortPath(remoteWorkspacePath(root) || root)
        : shortPath(root, server?.home);
    const panelKey = `${id}:${root}:${remote ? Boolean(view.workspaceRead?.files) : "local"}`;
    const { changes } = useChanges(true);
    // Pi's edits git does not list count too: outside a repository, they are all there is.
    const count = changes ? changes.files.length + changes.piOnly.length : 0;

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
                    title="Back (Alt+E)"
                    onClick=${() => setFilesOpen(false)}
                >
                    <${Icon} name="back" size=${22} />
                </button>`
            }
            <div class="files-tabs" role="tablist">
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
            <span class="files-root" title=${remote ? rootLabel : root}>${rootLabel}</span>
            ${
                beside &&
                html`<button
                    class="icon-button"
                    type="button"
                    aria-label="Close the files"
                    title="Close (Alt+E)"
                    onClick=${() => setFilesOpen(false)}
                >
                    <${Icon} name="close" size=${17} />
                </button>`
            }
        </header>
        <div class="files-body" role="tabpanel" aria-label="Files" hidden=${filesTab !== "files"}>
            <${FilesTab} key=${panelKey} changes=${changes} covering=${!beside && !leaving} />
        </div>
        <div
            class="files-body"
            role="tabpanel"
            aria-label="Changes"
            hidden=${filesTab !== "changes"}
        >
            <${DiffReview}
                key=${panelKey}
                active=${filesTab === "changes"}
                covering=${!beside && !leaving}
            />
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
        class=${`icon-button top-toggle ${filesOpen ? "on" : ""}`}
        aria-label="Files"
        aria-pressed=${filesOpen}
        title="Files and changes (Alt+E)"
        onClick=${() => toggleFiles()}
    >
        <${Icon} name="folder" size=${18} />
    </button>`;
}
