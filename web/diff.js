// The diff viewer: one file's diff (unified or side by side, with line numbers, syntax colors, the words that changed,
// and hidden lines a tap away). The Files module's review of a folder draws it too (`core:diff`, files-service.js).
// Parsing is web/diff-parse.js.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { firstLine, hunkRows, markRanges, parseDiff } from "./diff-parse.js";
import { highlight, highlightLines, langOf } from "./highlight.js";
import { actions, store } from "./store.js";
import { html, Icon, Loader, openFile } from "./ui.js";

// ─── Preferences ────────────────────────────────────────────────────────────────────

const PREFS_KEY = "pocket.diff";
/** Side by side from this width of the viewer, when the layout is left to the app. */
const SPLIT_FROM = 880;

function readPrefs() {
    try {
        return { layout: "auto", wrap: true, ...JSON.parse(localStorage.getItem(PREFS_KEY)) };
    } catch {
        return { layout: "auto", wrap: true };
    }
}

export let diffPrefs = readPrefs();

/** How diffs show on this device: `layout` is auto, split, or unified; `wrap` breaks long lines instead of scrolling. */
export function setDiffPrefs(patch) {
    diffPrefs = { ...diffPrefs, ...patch };
    localStorage.setItem(PREFS_KEY, JSON.stringify(diffPrefs));
    store.set({});
}

/** The width of an element, kept current as it resizes. */
function useWidth(ref, active = true) {
    const [width, setWidth] = useState(0);

    useLayoutEffect(() => {
        const element = ref.current;

        if (!active || !element) {
            return;
        }

        setWidth(element.clientWidth);
        const observer = new ResizeObserver(([entry]) => {
            // A hidden tab has no width. Keep its tree, diff layout and scroll position intact.
            if (entry.contentRect.width > 0) {
                setWidth(Math.round(entry.contentRect.width));
            }
        });

        observer.observe(element);

        return () => observer.disconnect();
    }, [active]);

    return width;
}

/** Split or unified, for a viewer this wide. */
const layoutFor = (width) =>
    diffPrefs.layout === "auto" ? (width >= SPLIT_FROM ? "split" : "unified") : diffPrefs.layout;

// ─── One file ──────────────────────────────────────────────────────────────────────

/** A change's kind as one letter, as git status writes it; `new` is a file git does not track yet. */
const KIND_LETTERS = { modified: "M", added: "A", deleted: "D", renamed: "R", new: "N" };
/** A file with more changed lines than this waits for a tap before it draws. */
const BIG_DIFF = 1200;
/** Hidden lines shown per tap on a long gap. */
const EXPAND_STEP = 20;
/** Shared empty gap-expansion map so unchanged files keep stable memo inputs. */
const EMPTY_SHOWN = Object.freeze({});

/** The highlighted HTML of each line of a file's hunks, by line object: each side of a hunk colored as one run. */
function highlightHunks(file, lang) {
    const out = new Map();

    for (const hunk of file.hunks) {
        for (const side of ["old", "new"]) {
            const lines = hunk.lines.filter(
                (line) => line.type === "ctx" || line.type === (side === "old" ? "del" : "add"),
            );
            const colored = highlightLines(
                lines.map((line) => line.text),
                lang,
            );

            lines.forEach((line, index) => {
                if (side === "new" || line.type === "del") {
                    out.set(line, colored[index]);
                }
            });
        }
    }

    return out;
}

/** The words that changed on each line, by line object. */
function wordMarks(rows) {
    const marks = new Map();

    for (const row of rows) {
        if (row.words) {
            marks.set(row.left, row.words.left);
            marks.set(row.right, row.words.right);
        }
    }

    return marks;
}

/** Files' lines as they are now, per conversation, path, and diff: null until read, false when they cannot be. */
const fileTexts = new Map();
/** How many files' lines are kept: the oldest go first. */
const FILE_TEXTS = 40;

const fileTextId = (conversationId, path, key) => `${conversationId}\u0000${path}\u0000${key}`;

/** Whether the lines that a file's diff leaves out are here to show at once. `version` as `DiffFile` got it. */
export const keptFileText = (conversationId, path, version) =>
    Array.isArray(fileTexts.get(fileTextId(conversationId, path, version)));

/** Forget the lines of a session's files, so that the next diffs read them again. */
export function forgetFileTexts(conversationId) {
    for (const key of fileTexts.keys()) {
        if (key.startsWith(`${conversationId}\u0000`)) {
            fileTexts.delete(key);
        }
    }
}

/**
 * A file's lines in the folder now, for the lines a diff leaves out: read once per path while its diff stays the same.
 * null until read, and false when the file cannot give them (not text, or too big to read whole).
 */
function useFileText(path, key, wanted, attempt = 0) {
    const id = fileTextId(store.state.conversationId, path, key);
    const [, setRead] = useState(0);
    const settled = useRef(null);
    const token = `${id}\u0000${attempt}`;

    useEffect(() => {
        if (!wanted || !path) {
            return;
        }

        if (fileTexts.has(id)) {
            settled.current = token;

            return;
        }

        let live = true;

        const keep = (lines) => {
            if (fileTexts.size >= FILE_TEXTS) {
                fileTexts.delete(fileTexts.keys().next().value);
            }

            fileTexts.set(id, lines);

            if (live) {
                settled.current = token;
                setRead((count) => count + 1);
            }
        };

        // Cut short (a big file), the text cannot say what the lines past its end are.
        actions.view(path).then(
            (file) =>
                keep(
                    file.kind === "text" && !file.truncated
                        ? file.text.replace(/\n$/, "").split("\n")
                        : false,
                ),
            () => keep(false),
        );

        return () => {
            live = false;
        };
    }, [wanted, token]);

    const lines = fileTexts.get(id) ?? null;

    return {
        lines,
        reading: wanted && Boolean(path) && lines === null && settled.current !== token,
    };
}

/** Hidden lines a gap has shown so far: `top` from the hunk above, `bottom` toward the hunk below. */
function gapLines(gap, shown, text) {
    const top = [];
    const bottom = [];
    const total = gap.to - gap.from + 1;
    const fromTop = Math.min(shown?.top ?? 0, total);
    const fromBottom = Math.min(shown?.bottom ?? 0, total - fromTop);

    const line = (number) => ({
        type: "ctx",
        text: text?.[number - 1] ?? "",
        old: number - gap.shift,
        new: number,
    });

    for (let number = gap.from; number < gap.from + fromTop; number++) {
        top.push(line(number));
    }

    for (let number = gap.to - fromBottom + 1; number <= gap.to; number++) {
        bottom.push(line(number));
    }

    return { top, bottom, left: total - fromTop - fromBottom };
}

/**
 * A diff that is a whole file, with nothing around it: a new or deleted one. By its kind, not its hunk: `-U0` writes an
 * insertion at the top of a file as `@@ -0,0 +1 @@` too.
 */
const wholeFile = (file) => file.kind === "added" || file.kind === "new" || file.kind === "deleted";

/** Unchanged lines a review's diff shows around each change (`src/server/changes.ts` asks git for that many). */
const CONTEXT = 3;

/**
 * Where a file ends, when its diff says: its last hunk shows fewer unchanged lines after its last change than a diff
 * shows around one, or a note that the file has no newline at its end.
 */
function endOf(file) {
    const lines = file.hunks.at(-1).lines;
    const changed = lines.findLastIndex((line) => line.type === "add" || line.type === "del");
    const after = lines.slice(changed + 1);

    return after.some((line) => line.type === "note") ||
        after.filter((line) => line.type === "ctx").length < CONTEXT
        ? file.hunks.at(-1).newEnd
        : undefined;
}

/** The unchanged runs between hunks, in new-file line numbers, with how far old numbers are behind there. */
function gapsOf(file, length) {
    const gaps = [];
    let next = 1;
    let shift = 0;

    for (const hunk of file.hunks) {
        const start = firstLine(hunk.newStart, hunk.newCount);

        shift = start - firstLine(hunk.oldStart, hunk.oldCount);
        gaps.push({ from: next, to: start - 1, shift });
        next = hunk.newEnd + 1;
        shift = hunk.newEnd - hunk.oldEnd;
    }

    // After the last hunk, as far as the file goes, once that is known.
    gaps.push({ from: next, to: length ?? next - 1, shift, open: length === undefined });

    return gaps;
}

/** A line-number cell. New-side numbers open the file at that line, when there is a file to open. */
function LineNo({ line, side, onLine, kind = "" }) {
    const go = side === "new" && onLine && line?.new !== undefined;

    return html`<td
        class=${`dv-n ${line ? kind : "none"} ${go ? "go" : ""}`}
        data-n=${(side === "old" ? line?.old : line?.new) ?? ""}
    >
        ${
            go &&
            html`<button
                class="dv-go"
                type="button"
                tabindex="-1"
                data-n=${line.new}
                aria-label=${`Open line ${line.new}`}
                onClick=${() => onLine(line.new)}
            ></button>`
        }
    </td>`;
}

/** The two number cells of a unified row. */
const Numbers = ({ left, right, onLine, kind = "" }) =>
    html`<${LineNo} line=${left} side="old" onLine=${onLine} kind=${kind} /><${LineNo}
            line=${right}
            side="new"
            onLine=${onLine}
            kind=${kind}
        />`;

/** One line's code cell: its sign, its colors, and the words that changed. */
function Code({ line, colored, marks, kind }) {
    const source = colored.get(line);
    const body = markRanges(source ?? escapeText(line?.text ?? ""), marks.get(line));

    return html`<td
        class=${`dv-code ${kind}`}
        data-sign=${kind === "add" ? "+" : kind === "del" ? "−" : ""}
        dangerouslySetInnerHTML=${{ __html: body }}
    ></td>`;
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeText = (text) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]);

/** The rows of one hunk, unified: unchanged lines, then each run of removed lines before the lines that replaced it. */
function UnifiedRows({ rows, colored, marks, onLine }) {
    const out = [];

    for (let at = 0; at < rows.length; at++) {
        const row = rows[at];

        if (row.kind === "note") {
            out.push(html`<tr class="dv-note">
                <td colspan="3"><span>${row.left.text}</span></td>
            </tr>`);
            continue;
        }

        if (row.kind !== "change") {
            out.push(html`<tr class="dv-row">
                <${Numbers} left=${row.left} right=${row.right} onLine=${onLine} />
                <${Code} line=${row.left} colored=${colored} marks=${marks} kind="ctx" />
            </tr>`);
            continue;
        }

        // A run of paired rows: every removed line first, then every added one.
        let end = at;

        while (rows[end + 1]?.kind === "change") {
            end++;
        }

        const run = rows.slice(at, end + 1);

        for (const each of run) {
            if (each.left) {
                out.push(html`<tr class="dv-row del">
                    <${Numbers} left=${each.left} right=${null} onLine=${onLine} kind="del" />
                    <${Code} line=${each.left} colored=${colored} marks=${marks} kind="del" />
                </tr>`);
            }
        }

        for (const each of run) {
            if (each.right) {
                out.push(html`<tr class="dv-row add">
                    <${Numbers} left=${null} right=${each.right} onLine=${onLine} kind="add" />
                    <${Code} line=${each.right} colored=${colored} marks=${marks} kind="add" />
                </tr>`);
            }
        }

        at = end;
    }

    return out;
}

/** The rows of one hunk side by side: old on the left, new on the right, changed lines paired across. */
function SplitRows({ rows, colored, marks, onLine }) {
    return rows.map((row) => {
        if (row.kind === "note") {
            return html`<tr class="dv-note">
                <td colspan="4"><span>${row.left.text}</span></td>
            </tr>`;
        }

        const change = row.kind === "change";
        const { left, right } = row;

        return html`<tr class=${`dv-row ${change ? "change" : ""}`}>
            <${LineNo} line=${left} side="old" onLine=${onLine} kind=${change ? "del" : ""} />
            ${
                left
                    ? html`<${Code}
                          line=${left}
                          colored=${colored}
                          marks=${marks}
                          kind=${change ? "del" : "ctx"}
                      />`
                    : html`<td class="dv-code none"></td>`
            }
            <${LineNo} line=${right} side="new" onLine=${onLine} kind=${change ? "add" : ""} />
            ${
                right
                    ? html`<${Code}
                          line=${right}
                          colored=${colored}
                          marks=${marks}
                          kind=${change ? "add" : "ctx"}
                      />`
                    : html`<td class="dv-code none"></td>`
            }
        </tr>`;
    });
}

/** A run of hidden lines: how many, and buttons to show them, a step at a time from either end, or all at once. */
function GapRow({ left, columns, onShow, first, last }) {
    if (left <= 0) {
        return null;
    }

    const all = left <= EXPAND_STEP * 1.5;

    return html`<tr class="dv-gap">
        <td colspan=${columns}>
            <div class="dv-gap-tools">
                ${
                    all
                        ? html`<button type="button" onClick=${() => onShow("all")}>
                              ${first ? "↑" : last ? "↓" : "↕"} Show ${left} hidden ${left === 1 ? "line" : "lines"}
                          </button>`
                        : html`${
                              !first &&
                              html`<button
                                  type="button"
                                  title="Show more below the hunk above"
                                  onClick=${() => onShow("top")}
                              >
                                  ↓ ${EXPAND_STEP}
                              </button>`
                          }
                          <button type="button" onClick=${() => onShow("all")}>
                              Show all ${left} hidden lines
                          </button>
                          ${
                              !last &&
                              html`<button
                                  type="button"
                                  title="Show more above the hunk below"
                                  onClick=${() => onShow("bottom")}
                              >
                                  ↑ ${EXPAND_STEP}
                              </button>`
                          }`
                }
            </div>
        </td>
    </tr>`;
}

/**
 * One file's diff. `path` is where the file is now, for opening it at a line and for the lines the diff leaves out
 * (`expand`, read again whenever `version` changes); `head` draws its header bar, with `tools` (buttons) at its end;
 * `open` and `onToggle` fold it; `loading` says its lines are on their way, `error` that they did not come. Colors, pairs, and rows are worked out only
 * for a diff that is drawn, and the table is made again only when what it shows changes.
 */
export function DiffFile({
    file,
    path = "",
    version = "",
    width: containerWidth = null,
    expand = false,
    shown: controlledShown = null,
    onShown = null,
    head = true,
    tools = null,
    viewed = null,
    onViewed = null,
    open = true,
    onToggle = null,
    note = null,
    onReflow,
    loading = false,
    error = null,
}) {
    const ref = useRef(null);
    const measured = useWidth(ref, containerWidth === null);
    const width = containerWidth ?? measured;
    const split = layoutFor(width) === "split";
    const lang = langOf(file.path);
    const size = file.added + file.removed;
    const [force, setForce] = useState(false);
    const [localShown, setLocalShown] = useState(EMPTY_SHOWN);
    const [attempt, setAttempt] = useState(0);
    const onShownRef = useRef(onShown);
    const anchor = useRef(null);

    onShownRef.current = onShown;

    const shown = controlledShown ?? localShown;
    const setShown = (update) =>
        onShownRef.current ? onShownRef.current(update) : setLocalShown(update);
    const drawn =
        open && !loading && !file.binary && file.hunks.length > 0 && (size <= BIG_DIFF || force);
    const colored = useMemo(
        () => (drawn ? highlightHunks(file, lang) : new Map()),
        [drawn, file, lang],
    );
    const rowsByHunk = useMemo(() => (drawn ? file.hunks.map(hunkRows) : []), [drawn, file]);
    const marks = useMemo(() => wordMarks(rowsByHunk.flat()), [rowsByHunk]);

    // Another version of the diff has other gaps: what was shown of the old ones does not apply.
    useEffect(() => {
        if (!onShownRef.current) {
            setLocalShown(EMPTY_SHOWN);
        }
    }, [file]);
    // A diff cut short cannot say where its last hunk ends, so the lines after it are not known either.
    const canExpand =
        expand && path !== "" && file.hunks.length > 0 && !wholeFile(file) && !file.truncated;
    const asked = Object.values(shown).some((each) => each.top + each.bottom > 0);
    const { lines: fetched, reading } = useFileText(
        path,
        version || `${file.added}:${file.removed}`,
        canExpand && asked,
        attempt,
    );
    // The file as it is now must still read as the diff says, or its other lines would be shown in the wrong places.
    const matches = useMemo(
        () =>
            fetched === null ||
            (fetched !== false &&
                file.hunks.every((hunk) =>
                    hunk.lines.every(
                        (line) =>
                            line.type === "del" ||
                            line.type === "note" ||
                            fetched[line.new - 1] === line.text,
                    ),
                )),
        [fetched, file],
    );
    const text = matches && fetched !== null ? fetched : null;
    const expandable = canExpand && matches;
    const gaps = useMemo(
        () => (expandable ? gapsOf(file, text?.length ?? endOf(file)) : []),
        [file, expandable, text?.length],
    );

    // Keep the hunk below an upward expansion in place unless the reader moved while the file loaded.
    useLayoutEffect(() => {
        const saved = anchor.current;

        if (!saved || fetched === null) {
            return;
        }

        anchor.current = null;
        const { body, scroller, top, bottom } = saved;

        if (matches && body.isConnected && scroller.scrollTop === top && body.offsetHeight) {
            scroller.scrollTop += body.getBoundingClientRect().bottom - bottom;
        }
    }, [shown, fetched, matches]);

    const table = useMemo(() => {
        if (!drawn) {
            return null;
        }

        const columns = split ? 4 : 3;
        const Rows = split ? SplitRows : UnifiedRows;
        const onLine = path ? (line) => openFile(`${path}:${line}`) : null;
        const none = new Map();

        const show = (index, how) => {
            if (how === "bottom" || (how === "all" && index === 0)) {
                const body = ref.current.querySelector("table").tBodies[index];
                const scroller = body.closest(".files-body, .sheet-body");

                if (scroller) {
                    anchor.current = {
                        body,
                        scroller,
                        top: scroller.scrollTop,
                        bottom: body.getBoundingClientRect().bottom,
                    };
                }
            }

            const reset = text === null && !reading;

            if (reset) {
                setAttempt((count) => count + 1);
            }

            setShown((all) => {
                const base = reset ? EMPTY_SHOWN : all;
                const gap = gaps[index];
                const before = base[index] ?? { top: 0, bottom: 0 };

                const next =
                    how === "all"
                        ? { top: gap.to - gap.from + 1, bottom: 0 }
                        : how === "top"
                          ? { ...before, top: before.top + EXPAND_STEP }
                          : { ...before, bottom: before.bottom + EXPAND_STEP };

                return { ...base, [index]: next };
            });
        };

        /** Context rows for lines a gap shows, colored as one run. */
        const contextRows = (lines) => {
            const colors = highlightLines(
                lines.map((line) => line.text),
                lang,
            );
            const extra = new Map(lines.map((line, index) => [line, colors[index]]));

            return html`<${Rows}
                rows=${lines.map((line) => ({ kind: "ctx", left: line, right: line }))}
                colored=${extra}
                marks=${none}
                onLine=${onLine}
            />`;
        };

        const shownGap = (index) => (text ? shown[index] : null);

        const gapRows = (index) => {
            const gap = gaps[index];

            if (!gap) {
                return null;
            }

            const wanted = (shown[index]?.top ?? 0) + (shown[index]?.bottom ?? 0) > 0;

            if (text === null && wanted && reading) {
                return html`<tr class="dv-gap">
                    <td colspan=${columns}>
                        <div class="dv-gap-tools dv-reading">Reading the file…</div>
                    </td>
                </tr>`;
            }

            // Where the file ends is not known until it is read: offer to show what follows the last hunk.
            if (gap.open) {
                return html`<tr class="dv-gap">
                    <td colspan=${columns}>
                        <div class="dv-gap-tools">
                            <button type="button" onClick=${() => show(index, "top")}>
                                ↓ Show more
                            </button>
                        </div>
                    </td>
                </tr>`;
            }

            const { top, bottom, left } = gapLines(gap, shownGap(index), text);

            return html`${contextRows(top)}
                <${GapRow}
                    left=${left}
                    columns=${columns}
                    first=${index === 0}
                    last=${index === gaps.length - 1}
                    onShow=${(how) => show(index, how)}
                />
                ${contextRows(bottom)}`;
        };

        /** Hidden lines still hidden before hunk `index`: none once a gap is shown whole, so its header goes too. */
        const hiddenBefore = (index) =>
            gaps[index] ? gapLines(gaps[index], shownGap(index), text).left : 0;

        return html`<table class=${`dv-table ${split ? "split" : "unified"}`}>
            ${
                split
                    ? html`<colgroup>
                          <col class="dv-col-n" />
                          <col />
                          <col class="dv-col-n" />
                          <col />
                      </colgroup>`
                    : html`<colgroup>
                          <col class="dv-col-n" />
                          <col class="dv-col-n" />
                          <col />
                      </colgroup>`
            }
            ${file.hunks.map(
                (hunk, index) => html`<tbody key=${index}>
                    ${expandable && gapRows(index)}
                    ${
                        !wholeFile(file) &&
                        (!expandable || (hunk.context && hiddenBefore(index) > 0)) &&
                        html`<tr class="dv-hunk">
                            <td colspan=${columns}>
                                <span class="dv-at">${`@@ −${hunk.oldStart} +${hunk.newStart} @@`}</span>
                                ${hunk.context && html`<span class="dv-context">${hunk.context}</span>`}
                            </td>
                        </tr>`
                    }
                    <${Rows}
                        rows=${rowsByHunk[index]}
                        colored=${colored}
                        marks=${marks}
                        onLine=${onLine}
                    />
                </tbody>`,
            )}
            ${expandable && html`<tbody>${gapRows(gaps.length - 1)}</tbody>`}
        </table>`;
    }, [
        drawn,
        split,
        file,
        colored,
        rowsByHunk,
        marks,
        gaps,
        shown,
        text,
        reading,
        expandable,
        path,
        lang,
    ]);

    // Changing layout replaces the rows. Keep the focused line as the gutter's one tab stop.
    const active = onReflow && table ? document.activeElement : null;
    const focused =
        active?.matches(".dv-go") && ref.current?.contains(active) ? active.dataset.n : null;

    useLayoutEffect(() => {
        if (!path || !table || ref.current.querySelector('.dv-go[tabindex="0"]')) {
            return;
        }

        const next = focused && ref.current.querySelector(`.dv-go[data-n="${focused}"]`);
        const stop = next || ref.current.querySelector(".dv-go");

        if (stop) {
            stop.tabIndex = 0;
        }

        next?.focus({ preventScroll: true });
    }, [table, path]);

    // The file can switch layout after the review has made room for the tree.
    useLayoutEffect(() => {
        if (width && table) {
            onReflow?.();
        }
    }, [width, split, diffPrefs.wrap]);

    let body;

    // A failure shows folded too: a folded file that could not be read must not look like one that could.
    if (error) {
        body = html`<p class="dv-empty err">${error}</p>`;
    } else if (loading) {
        body = html`<div class="dv-wait"><${Loader} label="Reading the diff" /></div>`;
    } else if (file.binary) {
        body = html`<p class="dv-empty">A binary file: no lines to compare.</p>`;
    } else if (file.hunks.length === 0) {
        body = html`<p class="dv-empty">
            ${file.kind === "renamed" ? "Renamed, with no change to its text." : file.mode ? "Only its mode changed." : "No difference in text."}
        </p>`;
    } else if (!drawn) {
        body = html`<p class="dv-empty">
            ${`A large diff: ${size.toLocaleString()} changed lines. `}
            <button class="link" type="button" onClick=${() => setForce(true)}>Show it</button>
        </p>`;
    } else {
        body = html`<div class="dv-scroll">
            ${table}
            ${
                file.truncated &&
                html`<p class="dv-empty small">
                    ${"The diff is too long to show whole: the rest is left out."}
                </p>`
            }
            ${
                canExpand &&
                !matches &&
                html`<p class="dv-empty small">
                    ${fetched === false ? "This file is too big to show its other lines here." : "The file changed after this diff was read, so its other lines cannot be shown. Refresh to see them."}
                </p>`
            }
        </div>`;
    }

    return html`<section
        class=${`dv ${diffPrefs.wrap ? "wrap" : ""} ${open ? "" : "folded"} ${viewed ? "viewed" : ""}`}
        ref=${ref}
    >
        ${head && html`<${FileHead} file=${file} tools=${tools} viewed=${viewed} onViewed=${onViewed} open=${open} onToggle=${onToggle} note=${note} />`}
        ${open ? body : error && html`<p class="dv-empty err">${error}</p>`}
    </section>`;
}

/** Let a long name break at a folder or word boundary without adding spaces to its text. */
function breakable(name) {
    const parts = name.split(/(?<=\/)|(?<=[a-z])(?=[A-Z])/);

    return parts.length === 1
        ? name
        : parts.map((part, index) => html`${index > 0 && html`<wbr />`}${part}`);
}

/** The path as a folder and a name, the name brighter: what changed is easier to find at the end of a long path. */
function PathLabel({ path }) {
    const at = path.lastIndexOf("/");

    return html`<span class="dv-path" title=${path}>
        ${at >= 0 && html`<span class="dv-dir"><bdi dir="ltr">${path.slice(0, at + 1)}</bdi></span>`}
        <span class="dv-name">${breakable(path.slice(at + 1))}</span>
    </span>`;
}

/** Lines added and removed, as +12 −3. */
function ChangeCounts({ added, removed }) {
    return html`<span class="dv-counts">
        ${added > 0 && html`<span class="ok">+${added}</span>`}
        ${removed > 0 && html`<span class="err">−${removed}</span>`}
    </span>`;
}

/** A file's header bar: fold, what kind of change, its path, the counts, and Viewed. */
function FileHead({ file, tools, viewed, onViewed, open, onToggle, note }) {
    const kind = file.kind;
    const title =
        kind === "renamed" && file.oldPath && file.oldPath !== file.path
            ? html`<span class="dv-dir dv-was">${file.oldPath}</span><span class="dv-to">→</span><${PathLabel} path=${file.path} />`
            : html`<${PathLabel} path=${file.path} />`;

    return html`<header class="dv-head">
        ${
            onToggle &&
            html`<button
                class="dv-fold"
                type="button"
                aria-expanded=${open ? "true" : "false"}
                aria-label=${open ? "Fold" : "Unfold"}
                onClick=${onToggle}
            >
                <${Icon} name="chevron" size=${14} class=${`chev ${open ? "open" : ""}`} />
            </button>`
        }
        <span class=${`change-kind ${kind}`} title=${kind}>${KIND_LETTERS[kind] ?? "M"}</span>
        ${
            onToggle
                ? html`<button
                      class="dv-title"
                      type="button"
                      aria-expanded=${open ? "true" : "false"}
                      onClick=${onToggle}
                  >
                      ${title}
                  </button>`
                : html`<span class="dv-title">${title}</span>`
        }
        ${note}
        <${ChangeCounts} added=${file.added} removed=${file.removed} />
        ${tools}
        ${
            onViewed &&
            html`<label class=${`dv-viewed ${viewed ? "on" : ""}`} title="Mark as viewed (v)">
                <input
                    type="checkbox"
                    aria-label="Viewed"
                    checked=${Boolean(viewed)}
                    onChange=${(event) => onViewed(event.currentTarget.checked)}
                />
                <span>Viewed</span>
            </label>`
        }
    </header>`;
}

/** Diff text from a tool call or a reply: each file it holds, with a header unless `bare` (the call names the file). */
export function DiffBlock({ text, path = "", bare = false }) {
    const parsed = useMemo(() => parseDiff(text, path), [text, path]);
    const files = parsed.files.filter((file) => file.hunks.length > 0 || file.binary);

    // Lines without numbered hunks (as in a diff written by hand) are colored as a diff, not drawn as one.
    if (files.length === 0) {
        return html`<pre class="diff" dangerouslySetInnerHTML=${{ __html: highlight(text, "diff") }}></pre>`;
    }

    return html`<div class="dv-block" data-part="diff">
        ${files.map(
            (file) => html`<${DiffFile}
                file=${file}
                path=${bare ? path : ""}
                head=${!bare}
            />`,
        )}
    </div>`;
}
