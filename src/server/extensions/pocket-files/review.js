// Changes: every uncommitted change in the session's folder, as a tree of files beside their diffs. The app draws each
// diff (`core:diff`), as in the conversation; the list, the marks, the keys, and the place someone reads are the module's.
import { KIND_LETTERS } from "./kit.js";
import { restoreLine, reviewLine, treeOf, treeOrder } from "./review-model.js";

/** Diffs fetched for each session and file, until the file changes (its version, from the server). */
const diffs = new Map();
/** How many diffs are kept: the oldest go first. */
const DIFFS_KEPT = 200;
/** Refreshes for each session: each one makes every diff's key new, so diffs on screen are read again too. */
const refreshes = new Map();

/**
 * What a diff depends on: the file (its version, and its counts), the commit it is against, and the last Refresh. Any
 * of them changing reads the diff again.
 */
const diffKey = (id, file, base) =>
    [
        id,
        file.path,
        file.kind,
        file.version ?? "",
        `${file.added}:${file.removed}`,
        base ?? "",
        refreshes.get(id) ?? 0,
    ].join("\u0000");

function keepDiff(key, made) {
    if (diffs.size >= DIFFS_KEPT) {
        diffs.delete(diffs.keys().next().value);
    }

    diffs.set(key, made);
}

/** Fetches of diffs at once: a folder of 300 changed files asks for them a few at a time. */
const DIFF_FETCHES = 4;
/** Shared empty gap-expansion map so unchanged files keep stable memo inputs. */
const EMPTY_SHOWN = Object.freeze({});

const LAYOUTS = [
    ["auto", "Auto"],
    ["unified", "Unified"],
    ["split", "Split"],
];

/** The layout after `layout`, as `s` steps through them. */
const nextLayout = (layout) => ({ auto: "split", split: "unified", unified: "auto" })[layout];

export function createReview(pocket, kit, { changes: { reload, useChanges }, openFile }) {
    const {
        html,
        Icon,
        Loader,
        useEffect,
        useLayoutEffect,
        useMemo,
        useReducer,
        useRef,
        useState,
    } = pocket;
    const { files: host, label, session, useSession, useShown, useWidth } = kit;
    const diff = () => pocket.use("core:diff");
    const short = (path) => kit.sessions().short(path);

    /** Forget a session's diffs and files, so Refresh reads every one again, those on screen included. */
    function forgetDiffs(id) {
        refreshes.set(id, (refreshes.get(id) ?? 0) + 1);

        for (const key of diffs.keys()) {
            if (key.startsWith(`${id}\u0000`)) {
                diffs.delete(key);
            }
        }

        diff().forget(id);
    }

    let fetching = 0;
    const waiting = [];

    async function fetchDiff(id, path) {
        if (fetching >= DIFF_FETCHES) {
            await new Promise((resolve) => waiting.push(resolve));
        }

        fetching++;

        try {
            return await host().diff(id, path);
        } finally {
            fetching--;
            waiting.shift()?.();
        }
    }

    /** Scroll the conversation to the step that wrote a file. */
    const show = async (entryId) => {
        if (!(await pocket.reveal(entryId))) {
            pocket.notify("info", "That message is no longer in this conversation.");
        }
    };

    /** Lines added and removed, as +12 −3. */
    function ChangeCounts({ added, removed }) {
        return html`<span class="dv-counts">
            ${added > 0 && html`<span class="ok">+${added}</span>`}
            ${removed > 0 && html`<span class="err">−${removed}</span>`}
        </span>`;
    }

    /** Auto, unified, or split: the same on every diff of this device (`s` steps through them). */
    function LayoutSwitch({ layout, onPick }) {
        return html`<div class="dr-layout" role="group" aria-label="Diff layout" title="Layout (s)">
            ${LAYOUTS.map(
                ([each, name]) =>
                    html`<button
                        type="button"
                        class=${layout === each ? "on" : ""}
                        aria-pressed=${layout === each ? "true" : "false"}
                        onClick=${() => onPick({ layout: each })}
                    >
                        ${name}
                    </button>`,
            )}
        </div>`;
    }

    /** Wrapping long lines instead of scrolling them, the same on every diff of this device (`w`). */
    function WrapToggle({ wrap, onPick }) {
        return html`<button
            type="button"
            class=${`chip toggle ${wrap ? "on" : ""}`}
            title="Wrap long lines (w)"
            aria-pressed=${wrap ? "true" : "false"}
            onClick=${() => onPick({ wrap: !wrap })}
        >
            Wrap
        </button>`;
    }

    /** A folder of the review's tree, which folds on its own. */
    function TreeDir({ dir, depth, current, viewed, onPick }) {
        const [open, setOpen] = useState(true);

        return html`<div class="dr-dir">
            <button
                type="button"
                class="dr-row dir"
                style=${`--depth:${depth}`}
                aria-expanded=${open ? "true" : "false"}
                onClick=${() => setOpen(!open)}
            >
                <${Icon} name="chevron" size=${11} class=${`chev ${open ? "open" : ""}`} />
                <span class="dr-name">${label(dir.name)}</span>
            </button>
            ${
                open &&
                html`<${TreeNode}
                    node=${dir}
                    depth=${depth + 1}
                    current=${current}
                    viewed=${viewed}
                    onPick=${onPick}
                />`
            }
        </div>`;
    }

    function TreeNode({ node, depth, current, viewed, onPick }) {
        return html`${[...node.dirs.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(
                (dir) =>
                    html`<${TreeDir}
                        key=${dir.name}
                        dir=${dir}
                        depth=${depth}
                        current=${current}
                        viewed=${viewed}
                        onPick=${onPick}
                    />`,
            )}
        ${node.files.map(
            (file) =>
                html`<button
                    type="button"
                    key=${file.path}
                    class=${`dr-row file ${current === file.path ? "on" : ""} ${viewed(file) ? "seen" : ""}`}
                    aria-current=${current === file.path ? "true" : undefined}
                    style=${`--depth:${depth}`}
                    title=${file.path}
                    onClick=${() => onPick(file.path)}
                >
                    <span class=${`change-kind ${file.kind}`}>${KIND_LETTERS[file.kind]}</span>
                    <span class="dr-name">${label(file.path.split("/").pop())}</span>
                    ${file.byPi && html`<span class="dr-pi" title="Pi edited it">π</span>`}
                    <span class="dr-tail"
                        >${viewed(file) ? html`<${Icon} name="check" size=${13} />` : html`<${ChangeCounts} added=${file.added ?? 0} removed=${file.removed ?? 0} />`}</span
                    >
                </button>`,
        )}`;
    }

    /** One file of the review: fetches its diff once it nears the screen, then draws it. */
    function ReviewFile({
        id,
        file,
        root,
        base,
        width,
        open,
        current,
        viewedAs,
        expanded = null,
        onExpand = null,
        onToggle,
        onViewed,
        onLoaded,
        onReflow,
        onChanged,
    }) {
        const ref = useRef(null);
        const key = diffKey(id, file, base);
        const [entry, setEntry] = useState(() => diffs.get(key) ?? null);
        const [error, setError] = useState(null);
        const [near, setNear] = useState(false);
        const [undoing, setUndoing] = useState(false);

        useEffect(() => {
            const element = ref.current;

            if (!element || near) {
                return;
            }

            const observer = new IntersectionObserver(
                (seen) => seen.some((each) => each.isIntersecting) && setNear(true),
                { rootMargin: "900px 0px" },
            );

            observer.observe(element);

            return () => observer.disconnect();
        }, [near]);

        useEffect(() => {
            const cached = diffs.get(key);

            setError(null);

            if (cached) {
                setEntry(cached);
                onLoaded(file.path, cached.print);

                return;
            }

            if (!near) {
                return;
            }

            let live = true;

            setEntry(null);
            fetchDiff(id, file.path).then(
                (text) => {
                    const { parse, fingerprint } = diff();
                    const made = {
                        parsed: parse(text, file.path).files[0] ?? null,
                        print: fingerprint(text),
                    };

                    keepDiff(key, made);

                    if (live) {
                        setEntry(made);
                        onLoaded(file.path, made.print);
                    }
                },
                (failure) => live && setError(failure.message),
            );

            return () => {
                live = false;
            };
        }, [key, near]);

        // The same object while nothing changed: the diff's colors and rows are worked out once per version.
        const shown = useMemo(
            () =>
                entry?.parsed
                    ? { ...entry.parsed, kind: file.kind, path: file.path }
                    : { ...file, hunks: [], added: file.added ?? 0, removed: file.removed ?? 0 },
            [entry, key],
        );
        const fullPath = `${root}/${file.path}`;
        // Restore prior gaps across a filter remount only while their cached text can still draw them
        // synchronously; evicted files wait for an explicit tap instead of evicting mounted ones.
        const restorable = useRef(
            expanded?.key === key &&
                diff().kept(id, fullPath, file.version || `${shown.added}:${shown.removed}`),
        );
        const viewed = viewedAs !== undefined && (!entry || viewedAs === entry.print);
        const stale = viewedAs !== undefined && entry && viewedAs !== entry.print;

        // Undoing a file that is new since the last commit deletes it: the buttons say so.
        const fresh = file.kind === "new" || file.kind === "added";

        // The first tap asks; a second within a few seconds undoes.
        useEffect(() => {
            if (!undoing) {
                return;
            }

            const timer = setTimeout(() => setUndoing(false), 4000);

            return () => clearTimeout(timer);
        }, [undoing]);

        const undo = async () => {
            if (!undoing) {
                setUndoing(true);

                return;
            }

            try {
                await host().revert(id, file.path);
                pocket.notify(
                    "info",
                    fresh ? `Deleted ${file.path}.` : `${file.path} is as the last commit has it.`,
                );
                onChanged();
            } catch (error) {
                kit.failed(error);
            }
        };

        const tools = html`${
            file.kind !== "deleted" &&
            html`<button
                class="icon-button dv-tool"
                type="button"
                title="Open the file"
                aria-label="Open the file"
                onClick=${() => openFile({ path: `${root}/${file.path}` })}
            >
                <${Icon} name="file" size=${16} />
            </button>`
        }
        ${
            session().canSteer &&
            file.kind !== "renamed" &&
            html`<button
                class=${`icon-button dv-tool ${undoing ? "danger" : ""}`}
                type="button"
                title=${undoing ? (fresh ? "Tap again to delete this new file" : "Tap again to throw these changes away") : fresh ? "Delete this new file" : "Undo the changes to this file"}
                aria-label=${undoing ? (fresh ? "Confirm deletion" : "Confirm undo") : "Undo changes"}
                onClick=${undo}
            >
                ${undoing ? (fresh ? "Delete?" : "Undo?") : html`<${Icon} name="undo" size=${16} />`}
            </button>`
        }`;

        return html`<div
            class="dr-file"
            ref=${ref}
            data-path=${file.path}
            aria-current=${current ? "true" : undefined}
        >
            <${diff().File}
                file=${shown}
                path=${fullPath}
                version=${file.version ?? ""}
                width=${width}
                shown=${restorable.current && expanded?.key === key ? expanded.shown : EMPTY_SHOWN}
                onShown=${
                    onExpand
                        ? (update) => {
                              const fresh = !restorable.current;

                              restorable.current = true;
                              onExpand(
                                  file.path,
                                  key,
                                  fresh && typeof update === "function"
                                      ? () => update(EMPTY_SHOWN)
                                      : update,
                              );
                          }
                        : null
                }
                onReflow=${() => onReflow(file.path, ref.current)}
                loading=${!entry}
                error=${error}
                expand=${true}
                tools=${tools}
                viewed=${viewed}
                onViewed=${(on) => onViewed(file.path, on ? (entry?.print ?? "?") : undefined)}
                open=${open && !viewed}
                onToggle=${onToggle}
                note=${html`${file.byPi && html`<span class="chip dv-chip">Pi</span>`}${stale && html`<span class="chip dv-chip warn" title="It changed after you marked it viewed">changed</span>`}`}
            />
        </div>`;
    }

    /** The review's stacked file cards, measuring their shared width once rather than per file. */
    function ReviewFiles({
        id,
        files,
        root,
        base,
        more,
        folded,
        current,
        viewed,
        expandedGaps,
        onExpand,
        onReflow,
        onToggle,
        onViewed,
        onLoaded,
        onChanged,
    }) {
        const ref = useRef(null);
        const width = useWidth(ref);

        return html`<div class="dr-files" ref=${ref}>
            ${files.map(
                (file) =>
                    html`<${ReviewFile}
                        key=${file.path}
                        id=${id}
                        file=${file}
                        root=${root}
                        base=${base}
                        width=${width}
                        open=${!folded[file.path]}
                        current=${current === file.path}
                        viewedAs=${viewed[file.path]}
                        expanded=${expandedGaps[file.path]}
                        onExpand=${onExpand}
                        onReflow=${onReflow}
                        onToggle=${() => onToggle(file)}
                        onViewed=${onViewed}
                        onLoaded=${onLoaded}
                        onChanged=${onChanged}
                    />`,
            )}
            ${
                more > 0 &&
                html`<p class="muted small">
                    And ${more} more changed ${more === 1 ? "file" : "files"}, not listed here.
                </p>`
            }
        </div>`;
    }

    /**
     * Review: every uncommitted change in the session's folder, as a tree of files beside their diffs (or above them, when
     * narrow). Files fold, mark as viewed (kept per device until the file's diff changes), and fetch their diffs as they
     * near the screen. Keys: j and k go to the next and previous file, n and p to the next and previous hunk, v marks the
     * file at the top as viewed, s switches the layout, w wrapping.
     */
    function Review({ active, covering }) {
        const now = useSession();
        const { id } = now;
        const { ask } = useShown();
        const { changes, error } = useChanges(active);
        const [, draw] = useReducer((count) => count + 1, 0);
        const load = () => reload(id);

        const refresh = () => {
            forgetDiffs(id);
            setExpandedGaps({});
            // An answer equal to the one shown draws nothing, yet the diffs on screen have a new key to read again.
            load().finally(draw);
        };

        const { prefs, setPrefs } = diff();

        /** How diffs show on this device: the ones in the conversation too. */
        const setLook = (patch) => {
            setPrefs(patch);
            draw();
        };

        const { layout, wrap } = prefs();
        const [viewed, setViewedState] = useState(() => host().viewed(id));
        const [viewedTick, setViewedTick] = useState(0);
        const [folded, setFolded] = useState({});
        const [expandedGaps, setExpandedGaps] = useState({});
        const [filter, setFilter] = useState("");
        const [onlyPi, setOnlyPi] = useState(false);
        const [current, setCurrent] = useState(null);
        const [treeOpen, setTreeOpen] = useState(false);
        const prints = useRef({});
        const viewedRef = useRef(viewed);
        const ref = useRef(null);
        const width = useWidth(ref);
        const wide = width >= 720;

        viewedRef.current = viewed;

        const wasActive = useRef(active);
        const origin = useRef(null);
        const tools = useRef(null);
        const reading = useRef(null);
        const last = useRef(null);

        useEffect(() => {
            setViewedState(host().viewed(id));
            setExpandedGaps({});
        }, [id]);

        const expandGap = (path, key, update) =>
            setExpandedGaps((all) => {
                const before = all[path]?.key === key ? all[path].shown : EMPTY_SHOWN;
                const next = typeof update === "function" ? update(before) : update;

                return { ...all, [path]: { key, shown: next } };
            });
        // Keys reach the review when someone asks for it (its tab picked, the panel opened on it), away from touch screens:
        // not on a reload, nor on a phone, where it would only move the page.
        const focus = () =>
            !matchMedia("(pointer: coarse)").matches && ref.current?.focus({ preventScroll: true });

        useEffect(() => {
            if (active && !wasActive.current) {
                // Back from a file opened with the keyboard: return to the same line or header control.
                const left = document.activeElement;

                if (
                    origin.current?.isConnected &&
                    (left === document.body || left?.closest(".files-body[hidden]"))
                ) {
                    origin.current.focus({ preventScroll: true });
                } else {
                    focus();
                }

                origin.current = null;
            }

            wasActive.current = active;
        }, [active]);
        useEffect(() => {
            if (active && ask?.tab === "changes" && Date.now() - ask.at < 1500) {
                focus();
            }
        }, [ask, changes !== null]);

        /** Mark a file viewed as of the diff `print` names, or not viewed (undefined), kept for this device. */
        const setViewed = (path, print) =>
            setViewedState((before) => {
                const next = { ...before };

                if (print === undefined) {
                    delete next[path];
                } else {
                    next[path] = print;
                }

                host().setViewed(id, next);

                return next;
            });

        // Marks of files that are no longer changed (committed, or put back) go: they would never be seen again.
        useEffect(() => {
            if (!changes?.repo || changes.more > 0) {
                return;
            }

            const listed = new Set(changes.files.map((file) => file.path));

            setViewedState((before) => {
                const kept = Object.fromEntries(
                    Object.entries(before).filter(([path]) => listed.has(path)),
                );

                if (Object.keys(kept).length === Object.keys(before).length) {
                    return before;
                }

                host().setViewed(id, kept);

                return kept;
            });
        }, [changes]);

        const files = useMemo(
            () =>
                (changes?.files ?? [])
                    .filter(
                        (file) =>
                            (!onlyPi || file.byPi) &&
                            (filter === "" ||
                                file.path.toLowerCase().includes(filter.toLowerCase())),
                    )
                    .sort(treeOrder),
            [changes, filter, onlyPi],
        );

        const isViewed = (file) => {
            const mark = viewed[file.path];

            return mark !== undefined && (prints.current[file.path] ?? mark) === mark;
        };

        const seen = files.filter(isViewed).length;
        const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
        const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
        const tree = useMemo(() => treeOf(files), [files]);
        const expanded = treeOpen && files.length > 0;

        pocket.useBack(covering && active && expanded && width > 0 && !wide, () =>
            setTreeOpen(false),
        );

        const behavior = () =>
            document.documentElement.dataset.motion === "reduced" ? "instant" : "smooth";

        const pane = () => ref.current.closest(".files-body, .sheet-body");
        const sectionFor = (path) =>
            ref.current.querySelector(`.dr-file[data-path="${CSS.escape(path)}"]`);

        const mark = (path, offset = 0) => {
            const file = files.find((each) => each.path === path);
            const row = last.current?.row;
            const key = diffKey(id, file, changes.repo.head);

            reading.current = { path, offset, key, row: row?.path === path ? row : null };
        };

        const choose = (path) => {
            last.current = null;

            // Even a single result that cannot scroll replaces the old destination.
            if (filter || onlyPi) {
                mark(path);
            }

            setCurrent(path);
        };

        const scrollTo = (path) => {
            const element = sectionFor(path);
            const fromTree = !wide && document.activeElement?.matches(".dr-row:focus-visible");
            const scroller = pane();

            choose(path);
            setFolded((all) => ({ ...all, [path]: false }));

            if (!wide) {
                setTreeOpen(false);
            }

            requestAnimationFrame(() => {
                if (!scroller?.clientHeight || !element?.isConnected) {
                    return;
                }

                if (fromTree && document.activeElement === document.body) {
                    element.querySelector(".dv-fold")?.focus({ preventScroll: true });
                }

                // Long smooth scrolls aim at placeholders. As intervening diffs load, the intended
                // file can move by several screens. Land there directly and let scroll anchoring follow.
                const distance =
                    element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

                element.scrollIntoView({
                    block: "start",
                    behavior: Math.abs(distance) > scroller.clientHeight ? "instant" : behavior(),
                });
            });
        };

        const atTop = (top = pane().getBoundingClientRect().top) =>
            [...ref.current.querySelectorAll(".dr-file")].find(
                (each) => each.getBoundingClientRect().bottom > top + 48,
            );

        const pastTools = (top) => tools.current?.getBoundingClientRect().bottom <= top;

        // Focusing Filter can scroll it into view before even the focus event. Keep the last
        // reading position. A resize can itself scroll the pane before useWidth catches up.
        useLayoutEffect(() => {
            const box = pane();

            const remember = () => {
                const top = box.scrollTop;

                if (top === last.current?.top || ref.current.clientWidth !== width) {
                    return;
                }

                const bounds = box.getBoundingClientRect();

                if (pastTools(bounds.top)) {
                    last.current = { top, row: reviewLine(ref.current, bounds) };
                }
            };

            box.addEventListener("scroll", remember);

            return () => box.removeEventListener("scroll", remember);
        }, [id, width]);

        const reflow = (path, section) => {
            const row = last.current?.row;

            if (row?.path !== path) {
                return;
            }

            const box = pane();
            const top = box.getBoundingClientRect().top;

            if (box.scrollTop && pastTools(top) && restoreLine(box, top, section, row)) {
                // Do not sample our own scroll through the resize veil.
                last.current.top = box.scrollTop;
            }
        };

        const filterFiles = (text, pi = onlyPi) => {
            const box = pane();
            const position = last.current?.top;

            if (position > 0) {
                const top = box.getBoundingClientRect().top + position - box.scrollTop;
                const section = atTop(top);

                // A short result may leave the toolbar above it. Do not anchor on that gap:
                // an earlier diff could load there and push the chosen file off screen.
                if (section) {
                    mark(
                        section.dataset.path,
                        Math.min(0, section.getBoundingClientRect().top - top),
                    );
                }
            }

            last.current = null;
            setFilter(text);
            setOnlyPi(pi);
        };

        useLayoutEffect(() => {
            if (filter || onlyPi || !reading.current) {
                return;
            }

            const { path, key, offset, row } = reading.current;
            const file = files.find((each) => each.path === path);

            reading.current = null;

            if (!file || diffKey(id, file, changes.repo.head) !== key) {
                return;
            }

            const box = pane();
            const top = box.getBoundingClientRect().top;
            const section = sectionFor(path);
            const pinned = [section];
            let above = 0;

            section.dataset.restoring = "";

            for (
                let prev = section.previousElementSibling;
                prev && above < box.clientHeight;
                prev = prev.previousElementSibling
            ) {
                prev.dataset.restoring = "";
                pinned.push(prev);
                above += prev.offsetHeight;
            }

            if (row && restoreLine(box, top, section, row)) {
                last.current = { top: box.scrollTop, row };
            } else {
                box.scrollTop += section.getBoundingClientRect().top - top - offset;
            }

            if (box.scrollTop > 0 && tools.current?.contains(document.activeElement)) {
                ref.current.focus({ preventScroll: true });
            }

            let inner = 0;

            const release = () => {
                for (const item of pinned) {
                    delete item.dataset.restoring;
                }
            };

            const outer = requestAnimationFrame(() => {
                inner = requestAnimationFrame(release);
            });

            return () => {
                cancelAnimationFrame(outer);
                cancelAnimationFrame(inner);
                release();
            };
        }, [filter, onlyPi]);

        // During smooth scrolling a second press must advance from the chosen file once visible.
        const currentPath = () => {
            const box = current && sectionFor(current)?.getBoundingClientRect();

            return box && box.bottom > 0 && box.top < innerHeight ? current : atTop()?.dataset.path;
        };

        const onKey = (event) => {
            if (
                event.defaultPrevented ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey ||
                /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)
            ) {
                return;
            }

            const key = event.key;

            if (event.target.matches(".dv-go") && (key === "ArrowUp" || key === "ArrowDown")) {
                const lines = [...event.target.closest("table").querySelectorAll(".dv-go")];
                const next = lines[lines.indexOf(event.target) + (key === "ArrowUp" ? -1 : 1)];

                if (next) {
                    const previous = lines.find((line) => line.tabIndex === 0);

                    if (previous) {
                        previous.tabIndex = -1;
                    }

                    next.tabIndex = 0;
                    next.focus();
                }
            } else if (key === "j" || key === "k") {
                const path = currentPath();
                const index = files.findIndex((file) => file.path === path);
                const next =
                    files[Math.max(0, Math.min(files.length - 1, index + (key === "j" ? 1 : -1)))];

                if (next) {
                    scrollTo(next.path);
                }
            } else if (key === "n" || key === "p") {
                // Land just below each file's sticky header, even when the controls wrap onto another row.
                const changed = ".dv-row.add, .dv-row.del, .dv-row.change";
                const starts = [...ref.current.querySelectorAll(changed)].filter(
                    (row) => !row.previousElementSibling?.matches(changed),
                );
                const scroller = pane();
                const top = scroller.getBoundingClientRect().top;
                const distance = (row) =>
                    row.getBoundingClientRect().top -
                    top -
                    row.closest(".dv").querySelector(".dv-head").offsetHeight -
                    4;
                const target =
                    key === "n"
                        ? starts.find((row) => distance(row) > 2)
                        : starts.findLast((row) => distance(row) < -2);

                if (target) {
                    choose(target.closest(".dr-file").dataset.path);
                    scroller.scrollBy({ top: distance(target), behavior: behavior() });
                }
            } else if (key === "v") {
                const path = currentPath();

                if (!path) {
                    return;
                }

                setViewed(path, isViewed({ path }) ? undefined : (prints.current[path] ?? "?"));
            } else if (key === "s") {
                const next = nextLayout(layout);

                setLook({ layout: next });
                pocket.notify("info", `Diffs: ${next}.`);
            } else if (key === "w") {
                setLook({ wrap: !wrap });
            } else {
                return;
            }

            event.preventDefault();
        };

        const refreshCount = refreshes.get(id) ?? 0;
        const treeView = useMemo(
            () =>
                (wide || expanded) && files.length > 0
                    ? html`<${TreeNode}
                          node=${tree}
                          depth=${0}
                          current=${current}
                          viewed=${isViewed}
                          onPick=${scrollTo}
                      />`
                    : null,
            [wide, expanded, tree, current, viewed, viewedTick, id, files],
        );
        const fileList = useMemo(
            () =>
                files.length > 0
                    ? html`<${ReviewFiles}
                          id=${id}
                          files=${files}
                          root=${changes.repo.root}
                          base=${changes.repo.head}
                          more=${changes.more}
                          folded=${folded}
                          current=${current}
                          viewed=${viewed}
                          expandedGaps=${expandedGaps}
                          onExpand=${expandGap}
                          onReflow=${reflow}
                          onToggle=${(file) => {
                              if (isViewed(file)) {
                                  setViewed(file.path, undefined);
                                  setFolded((each) => ({ ...each, [file.path]: false }));
                              } else {
                                  setFolded((each) => ({
                                      ...each,
                                      [file.path]: !each[file.path],
                                  }));
                              }
                          }}
                          onViewed=${setViewed}
                          onLoaded=${(path, print) => {
                              const previous = prints.current[path];
                              const mark = viewedRef.current[path];

                              prints.current[path] = print;

                              if (
                                  mark !== undefined &&
                                  mark !== "?" &&
                                  ((previous ?? mark) === mark) !== (print === mark)
                              ) {
                                  setViewedTick((count) => count + 1);
                              }

                              // Marked viewed before its diff arrived: as of this one.
                              setViewedState((before) => {
                                  if (before[path] !== "?") {
                                      return before;
                                  }

                                  const next = { ...before, [path]: print };

                                  host().setViewed(id, next);

                                  return next;
                              });
                          }}
                          onChanged=${load}
                      />`
                    : null,
            [
                id,
                files,
                changes?.repo?.root,
                changes?.repo?.head,
                changes?.more,
                refreshCount,
                layout,
                wrap,
                now.canSteer,
                folded,
                current,
                viewed,
                expandedGaps,
            ],
        );

        if (error && !changes) {
            return html`<div class="dr" ref=${ref}><p class="dv-empty err">${error}</p></div>`;
        }

        if (!changes) {
            return html`<div class="dr" ref=${ref}><${Loader} label="Asking git" /></div>`;
        }

        const all = changes.files;

        return html`<div
            class=${`dr ${wide ? "wide" : ""}`}
            ref=${ref}
            tabindex="-1"
            onKeyDown=${onKey}
            onFocusIn=${(event) => {
                origin.current = event.target.matches(":is(.dv-go, .dv-tool):focus-visible")
                    ? event.target
                    : null;
            }}
        >
            <header class="dr-summary">
                ${
                    changes.repo
                        ? html`<span class="dr-where mono">
                              ${
                                  changes.repo.root !== now.cwd &&
                                  html`<span class="dr-path">${short(changes.repo.root)}</span>`
                              }${
                                  changes.repo.branch &&
                                  (now.canSteer && now.branch !== null && !now.released
                                      ? html`<button
                                            class="dr-branch"
                                            type="button"
                                            title="Switch or make a branch"
                                            onClick=${() => host().switchBranch(".dr .dr-branch")}
                                        >
                                            <${Icon} name="fork" size=${12} />
                                            <span title=${changes.repo.branch}
                                                >${changes.repo.branch}</span
                                            >
                                        </button>`
                                      : html`<span class="dr-branch" title="Branch">
                                            <${Icon} name="fork" size=${12} />
                                            <span title=${changes.repo.branch}
                                                >${changes.repo.branch}</span
                                            >
                                        </span>`)
                              }
                          </span>`
                        : html`<span class="muted small"
                              >Not a git repository: only Pi's edits are listed.</span
                          >`
                }
                ${
                    all.length > 0 &&
                    html`<span class="dr-stats">
                        <strong
                            >${files.length !== all.length && `${files.length} of `}${all.length}
                            ${all.length === 1 ? "file" : "files"}</strong
                        >
                        <${ChangeCounts} added=${added} removed=${removed} />
                        ${files.length > 0 && html`<span class="dr-viewed">${seen} of ${files.length} viewed</span>`}
                    </span>`
                }
                <span class="dr-actions">
                    ${all.length > 0 && html`<${LayoutSwitch} layout=${layout} onPick=${setLook} />`}
                    <button
                        class="icon-button dv-tool"
                        type="button"
                        title="Look again"
                        aria-label="Refresh"
                        onClick=${refresh}
                    >
                        <${Icon} name="reload" size=${15} />
                    </button>
                </span>
            </header>
            ${
                all.length > 0 &&
                html`<div class="dr-tools" ref=${tools}>
                    <input
                        class="dr-filter"
                        type="search"
                        aria-label="Filter files"
                        placeholder="Filter files"
                        value=${filter}
                        onInput=${(event) => filterFiles(event.currentTarget.value)}
                        onKeyDown=${(event) => {
                            if (event.key === "Escape" && filter) {
                                event.preventDefault();
                                filterFiles("");
                            }
                        }}
                        autocapitalize="off"
                        autocomplete="off"
                        spellcheck="false"
                    />
                    ${
                        all.some((file) => file.byPi) &&
                        html`<button
                            type="button"
                            class=${`chip toggle ${onlyPi ? "on" : ""}`}
                            aria-pressed=${onlyPi ? "true" : "false"}
                            title="Only the files Pi edited"
                            onClick=${() => filterFiles(filter, !onlyPi)}
                        >
                            π only
                        </button>`
                    }
                    <${WrapToggle} wrap=${wrap} onPick=${setLook} />
                    ${
                        !wide &&
                        html`<button
                            type="button"
                            class=${`chip toggle ${expanded ? "on" : ""}`}
                            disabled=${files.length === 0}
                            aria-expanded=${expanded ? "true" : "false"}
                            onClick=${() => setTreeOpen(!treeOpen)}
                        >
                            File list
                        </button>`
                    }
                </div>`
            }
            ${
                changes.repo &&
                all.length === 0 &&
                html`<div class="dr-clean">
                    <${Icon} name="check" size=${22} />
                    <p>
                        No uncommitted
                        changes${changes.repo.branch ? ` on ${changes.repo.branch}` : ""}.
                    </p>
                </div>`
            }
            ${
                all.length > 0 &&
                files.length === 0 &&
                html`<p class="muted small ft-note" role="status">No matching changes.</p>`
            }
            ${
                files.length > 0 &&
                html`<div class="dr-main">
                    ${
                        treeView &&
                        html`<nav class="dr-tree" aria-label="Changed files">${treeView}</nav>`
                    }
                    ${fileList}
                </div>`
            }
            ${
                changes.piOnly.length > 0 &&
                html`<div class="dr-pionly">
                    <div class="group-title">
                        ${changes.repo ? "Pi also edited (no uncommitted change)" : "Pi wrote or edited"}
                    </div>
                    ${changes.piOnly.map(
                        (each) =>
                            html`<button
                                type="button"
                                class="list-item"
                                onClick=${() => show(each.entryId)}
                            >
                                <span class="mono">${short(each.path)}</span>
                                <span class="muted small">show</span>
                            </button>`,
                    )}
                </div>`
            }
        </div>`;
    }

    return Review;
}
