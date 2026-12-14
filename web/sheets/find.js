// Find in session: messages, commands, and files, through the whole history.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { jumpToEntry } from "../chat.js";
import { fromServer } from "../seen.js";
import { actions, closeSheet, collab, isRow, loadEarlier, openSheet, store } from "../store.js";
import {
    clockTime,
    formatWhen,
    html,
    Icon,
    Marked,
    plainText,
    Sheet,
    Spinner,
    writtenText,
} from "../ui.js";
import { userSearchText } from "../user-search.js";

const BEFORE = 50;
const AFTER = 90;
// How far a cut looks for a space: a longer word or path is cut, not lost.
const WORD = 24;

function snippetAround(text, at, length, first = 0) {
    let start = Math.max(first, at - BEFORE);

    if (start > first && text[start - 1] !== " ") {
        const space = text.indexOf(" ", start);

        start = space !== -1 && space < at && space - start <= WORD ? space + 1 : start;
    }

    let end = Math.min(text.length, at + length + AFTER);

    if (end < text.length) {
        const space = text.lastIndexOf(" ", end);

        end = space >= at + length && end - space <= WORD ? space : end;
    }

    const head = start > first ? "…" : "";
    const tail = end < text.length ? "…" : "";

    return {
        snippet: `${head}${text.slice(start, end).trimEnd()}${tail}`,
        from: at - start + head.length,
    };
}

/** Last search query and chosen entry per session so reopening Find resumes where the reader left off. */
const lastFinds = new Map();

const clock = (at) => clockTime(new Date(fromServer(at)));

/** How many entries a page of earlier history has (`app.history` on the server), and how many pages find reads. */
const HISTORY_PAGE = 400;

const FIND_PAGES = 25;

/** Presented inputs a view clips, at most this many: Find reads their whole text once each. */
const FULL_READS = 50;

/**
 * What an entry says, to find text in: messages, Pi's calls' paths and commands, commands people ran, notes. `whole`
 * is the full text of a presented input the view clipped, once read.
 */
function searchText(entry, whole) {
    switch (entry.kind) {
        case "user":
            return userSearchText(entry.presentation, whole ?? writtenText(entry));
        case "assistant":
            return entry.blocks
                .map((block) =>
                    block.type === "text"
                        ? plainText(block.text)
                        : block.type === "toolCall"
                          ? [block.args?.path, block.args?.command, block.args?.url]
                                .filter(Boolean)
                                .join(" ")
                          : "",
                )
                .filter(Boolean)
                .join("\n");
        case "shell":
        case "command":
            return `${entry.command}\n${entry.output}`;
        case "note":
            return `${entry.name} ${entry.text}`;
        case "compaction":
            return entry.summary;
        case "reset":
            return entry.text ?? "";
        default:
            return "";
    }
}

/** Who an entry is from, for a find result. */
function speaker(entry) {
    const { view, users, me } = store.state;

    if (entry.kind === "assistant") {
        return "Pi";
    }

    if (entry.kind === "shell" || entry.kind === "command" || entry.kind === "note") {
        return entry.name;
    }

    if (entry.kind !== "user") {
        return "Context";
    }

    // An input an extension presents: nobody typed it, so its label says what it is.
    if (entry.presentation !== undefined) {
        return entry.presentation.label;
    }

    const userId = view.authors?.[entry.id];

    if (userId === me?.id) {
        return "You";
    }

    return users.find((user) => user.id === userId)?.name ?? entry.from ?? "You";
}

/**
 * Find in this session: every message it has, earlier history included, newest first. The browser's own find misses
 * the messages the transcript has not drawn. Picking one scrolls the transcript to it.
 */
export function FindSheet({ initial }) {
    const { view, conversationId } = store.state;
    const [query, setQuery] = useState(() =>
        initial !== undefined && initial !== ""
            ? initial
            : (lastFinds.get(conversationId)?.query ?? ""),
    );
    const [pickId, setPickId] = useState(() => {
        const saved = lastFinds.get(conversationId);

        if (!saved) {
            return null;
        }

        if (initial !== undefined && initial !== "" && saved.query !== initial) {
            return null;
        }

        return saved.entryId ?? null;
    });
    // History before a compaction or a new context, page by page, oldest first; `done` once all of it (or as much as
    // is searched) is here.
    const [earlier, setEarlier] = useState({ entries: [], done: false, all: true });
    // Delay the earlier-history spinner so short or already-loaded sessions never flash and shift layout on open.
    const [showLoading, setShowLoading] = useState(false);
    // The whole text of presented inputs the view clipped, by entry id: the view has only their start and end.
    const [wholes, setWholes] = useState(() => new Map());
    const box = useRef(null);
    const list = useRef(null);

    useEffect(() => {
        const element = box.current;

        if (!element) {
            return;
        }

        element.focus({ preventScroll: true });

        if (element.value !== "") {
            element.select();
        }
    }, []);
    useEffect(() => {
        if (conversationId == null) {
            return;
        }

        if (query === "") {
            lastFinds.delete(conversationId);
        } else {
            lastFinds.set(conversationId, { query, entryId: pickId });

            if (lastFinds.size > 50) {
                lastFinds.delete(lastFinds.keys().next().value);
            }
        }
    }, [conversationId, query, pickId]);
    useEffect(() => {
        if (earlier.done) {
            setShowLoading(false);

            return;
        }

        const timer = setTimeout(() => setShowLoading(true), 160);

        return () => clearTimeout(timer);
    }, [earlier.done]);
    useEffect(() => {
        let live = true;

        (async () => {
            // The rest of the active context first: a view brings only its newest entries.
            await loadEarlier();
            const { view: now } = store.state;
            const first = now.order.length > 0 ? now.entries.get(now.order[0]) : undefined;

            if (!live) {
                return;
            }

            if (!first || (first.kind !== "compaction" && first.kind !== "reset")) {
                return setEarlier({ entries: [], done: true, all: true });
            }

            let entries = [];
            let before = first.id;

            for (let page = 0; page < FIND_PAGES; page++) {
                const batch = await actions.history(before);

                if (!live) {
                    return;
                }

                entries = [...batch, ...entries];
                const last = batch.length < HISTORY_PAGE;

                setEarlier({ entries, done: last, all: last });

                if (last) {
                    return;
                }

                before = batch[0].id;
            }

            setEarlier({ entries, done: true, all: false });
        })().catch(() => live && setEarlier((current) => ({ ...current, done: true, all: false })));

        return () => {
            live = false;
        };
    }, []);

    const allClipped = [...earlier.entries, ...view.order.map((id) => view.entries.get(id))]
        .filter((entry) => entry?.kind === "user" && entry.presentation?.clipped !== undefined)
        .map((entry) => entry.id);
    const clipped = allClipped.slice(-FULL_READS);
    const clippedKey = clipped.join(",");

    useEffect(() => {
        let live = true;
        const missing = clipped.filter((id) => !wholes.has(id));

        (async () => {
            for (const id of missing) {
                const full = await actions.fullEntry(id).catch(() => undefined);

                if (!live) {
                    return;
                }

                if (full?.kind === "user") {
                    setWholes((current) => new Map(current).set(id, writtenText(full)));
                }
            }
        })();

        return () => {
            live = false;
        };
    }, [clippedKey]);

    /**
     * Jump to a result. One in earlier history first shows that history from a little before it, and the transcript
     * from its first row on: earlier history shows above the rows of now only when they all show.
     */
    const jump = (entry) => {
        if (conversationId != null && query !== "") {
            lastFinds.set(conversationId, { query, entryId: entry.id });
        }

        setPickId(entry.id);
        const at = earlier.entries.findIndex((each) => each.id === entry.id);

        if (at !== -1 && !document.getElementById(`entry-${entry.id}`)) {
            const firstRow = view.order
                .map((id) => view.entries.get(id))
                .find((each) => each && isRow(each));

            store.set({
                history: earlier.entries.slice(Math.max(0, at - 10)),
                ...(firstRow ? { transcriptFrom: firstRow.id } : {}),
            });
        }

        requestAnimationFrame(() => jumpToEntry(entry.id));
    };

    const needle = query.trim().toLowerCase();
    const results = [];

    if (needle !== "") {
        const entries = [
            ...earlier.entries,
            ...view.order.map((id) => view.entries.get(id)),
        ].filter((entry) => entry && isRow(entry));

        for (let index = entries.length - 1; index >= 0 && results.length < 100; index--) {
            const text = searchText(entries[index], wholes.get(entries[index].id)).replace(
                /\s+/g,
                " ",
            );
            const at = text.toLowerCase().indexOf(needle);

            if (at === -1) {
                continue;
            }

            // A presented input's label is its speaker, and its summary is the line it shows: its words start after
            // them, unless one of them is what matched.
            const presentation = entries[index].presentation;
            const head =
                presentation === undefined
                    ? ""
                    : userSearchText(presentation, "").replace(/\s+/g, " ");
            const first = head !== "" && at > head.length ? head.length + 1 : 0;
            const { snippet, from } = snippetAround(text, at, needle.length, first);

            results.push({
                entry: entries[index],
                snippet,
                hits: Array.from({ length: needle.length }, (_, offset) => from + offset),
            });
        }
    }

    const active =
        results.length === 0
            ? -1
            : pickId == null
              ? 0
              : Math.max(
                    0,
                    results.findIndex((result) => result.entry.id === pickId),
                );
    const chosen = active >= 0 ? results[active] : undefined;

    useLayoutEffect(() => {
        list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    }, [active, query]);

    const keepFocus = (event) => event.preventDefault();

    const step = (delta, { wrap = true } = {}) => {
        if (results.length === 0) {
            return;
        }

        const current = active < 0 ? 0 : active;
        const next = wrap
            ? (current + delta + results.length) % results.length
            : Math.max(0, Math.min(results.length - 1, current + delta));

        setPickId(results[next].entry.id);
    };

    const clear = () => {
        setQuery("");
        setPickId(null);
        box.current?.focus({ preventScroll: true });
    };

    const onKey = (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }

        const key = event.key;

        if (
            key === "ArrowDown" ||
            (event.ctrlKey && key === "n") ||
            (key === "F3" && !event.shiftKey)
        ) {
            event.preventDefault();
            step(1);
        } else if (
            key === "ArrowUp" ||
            (event.ctrlKey && key === "p") ||
            (key === "F3" && event.shiftKey)
        ) {
            event.preventDefault();
            step(-1);
        } else if (key === "PageDown") {
            event.preventDefault();
            step(6, { wrap: false });
        } else if (key === "PageUp") {
            event.preventDefault();
            step(-6, { wrap: false });
        } else if (key === "Enter" && chosen) {
            event.preventDefault();
            jump(chosen.entry);
        }
    };

    const showPins = () => {
        // Replace the starting query on the same sheet, so Back from Pinned keeps any edits.
        if (initial && initial !== query) {
            openSheet({ type: "find", query });
        }

        openSheet({ type: "chat", tab: "pins" });
    };

    const pinned =
        collab() &&
        view.pins?.length > 0 &&
        html`<button class="button small" aria-label="Pinned messages" onClick=${showPins}>
            Pinned
        </button>`;

    return html`<${Sheet}
        title="Find in session"
        onClose=${closeSheet}
        wide=${true}
        size="list"
        actions=${pinned}
    >
        <div
            class="search find-search"
            onMouseDown=${(event) => {
                if (event.target === event.currentTarget) {
                    event.preventDefault();
                    box.current?.focus({ preventScroll: true });
                }
            }}
        >
            <${Icon} name="search" size=${16} />
            <input
                class="find-input"
                ref=${box}
                type="search"
                autocomplete="off"
                autocapitalize="none"
                spellcheck=${false}
                aria-label="Find in session"
                role="combobox"
                aria-expanded="true"
                aria-autocomplete="list"
                aria-controls="find-results"
                aria-activedescendant=${chosen ? `find-match-${chosen.entry.id}` : undefined}
                placeholder="Messages, commands, file paths…"
                value=${query}
                onInput=${(event) => {
                    setQuery(event.currentTarget.value);
                    setPickId(null);
                }}
                onKeyDown=${onKey}
            />
            ${
                query !== "" &&
                html`<button
                    type="button"
                    class="search-clear find-clear"
                    aria-label="Clear search"
                    title="Clear search"
                    onMouseDown=${keepFocus}
                    onClick=${clear}
                >
                    <${Icon} name="close" size=${14} />
                </button>`
            }
            ${
                needle !== "" &&
                html`<span
                    class="find-count mono"
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                >
                    ${chosen ? `${active + 1} of ${results.length}` : "0"}
                </span>`
            }
            ${
                results.length > 0 &&
                html`<span class="find-steps">
                    <button
                        type="button"
                        class="find-step find-step-prev"
                        aria-label="Previous match"
                        title="Previous match (↑)"
                        disabled=${results.length <= 1}
                        onMouseDown=${keepFocus}
                        onClick=${() => step(-1)}
                    >
                        <${Icon} name="down" size=${14} />
                    </button>
                    <button
                        type="button"
                        class="find-step find-step-next"
                        aria-label="Next match"
                        title="Next match (↓)"
                        disabled=${results.length <= 1}
                        onMouseDown=${keepFocus}
                        onClick=${() => step(1)}
                    >
                        <${Icon} name="down" size=${14} />
                    </button>
                </span>`
            }
        </div>
        ${
            showLoading &&
            !earlier.done &&
            html`<p class="find-note muted small">
                <${Spinner} /> Searching earlier history too…
            </p>`
        }
        ${
            earlier.done &&
            !earlier.all &&
            html`<p class="find-note muted small">
                Searched only the latest ${earlier.entries.length} earlier entries.
            </p>`
        }
        ${
            allClipped.length > FULL_READS &&
            html`<p class="find-note muted small">
                Only the latest ${FULL_READS} long inputs were searched in full.
            </p>`
        }
        ${
            results.length === 100 &&
            html`<p class="find-note muted small">The newest 100 are listed.</p>`
        }
        ${
            needle === "" &&
            html`<div class="find-empty">
                <p class="muted">Search messages, commands, and file paths in this session.</p>
            </div>`
        }
        ${
            needle !== "" &&
            results.length === 0 &&
            earlier.done &&
            html`<div class="find-empty">
                <strong>No matches for “${query.trim()}”.</strong>
                <p class="muted small">Try part of a word, a file path, or a command.</p>
                <button type="button" class="button small" onClick=${clear}>Clear search</button>
            </div>`
        }
        <div
            class="find-results"
            id="find-results"
            ref=${list}
            role="listbox"
            aria-label="Matches in this session"
        >
            ${results.map(
                (result) => html`<button
                    type="button"
                    key=${result.entry.id}
                    role="option"
                    tabindex="-1"
                    id=${`find-match-${result.entry.id}`}
                    aria-selected=${result === chosen}
                    class=${`find-result dialog-row ${result === chosen ? "on" : ""}`}
                    onMouseDown=${keepFocus}
                    onClick=${() => jump(result.entry)}
                >
                    <span class="find-meta">
                        <span class="find-who">${speaker(result.entry)}</span>
                        ${
                            result.entry.at !== undefined &&
                            html`<span
                                class="find-time muted small"
                                title=${formatWhen(fromServer(result.entry.at))}
                            >
                                ${clock(result.entry.at)}
                            </span>`
                        }
                    </span>
                    <span class="find-snippet">
                        <${Marked} text=${result.snippet} hits=${result.hits} />
                    </span>
                </button>`,
            )}
        </div>
        <div class="find-foot" aria-hidden="true">
            <span><kbd>↑</kbd><kbd>↓</kbd> step</span>
            <span><kbd>↵</kbd> jump</span>
            <span><kbd>Esc</kbd> close</span>
        </div>
    <//>`;
}
