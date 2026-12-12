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

/** How far a snippet reaches before the match and after it, in characters, at most. */
const BEFORE = 50;
const AFTER = 90;
/** How far back a cut looks for a space, so that a long word or a path is cut rather than lost. */
const WORD = 24;

/**
 * The part of `text` (one line) around the match at `at`, `length` long, from `first` on at the earliest:
 * `{ snippet, from }`, where `from` is the match's index in the snippet. A cut falls at a space, and shows as `…`.
 */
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

/** Last search query per session so reopening Find lets the reader jump again or type to replace. */
const lastQueries = new Map();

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
        initial !== undefined && initial !== "" ? initial : (lastQueries.get(conversationId) ?? ""),
    );
    const [pick, setPick] = useState(0);
    // History before a compaction or a new context, page by page, oldest first; `done` once all of it (or as much as
    // is searched) is here.
    const [earlier, setEarlier] = useState({ entries: [], done: false, all: true });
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
            lastQueries.delete(conversationId);
        } else {
            lastQueries.set(conversationId, query);

            if (lastQueries.size > 50) {
                lastQueries.delete(lastQueries.keys().next().value);
            }
        }
    }, [conversationId, query]);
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

    const active = Math.min(pick, results.length - 1);
    const chosen = results[active];

    useLayoutEffect(() => {
        list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    }, [active, query]);

    const onKey = (event) => {
        if (event.isComposing || event.keyCode === 229) {
            return;
        }

        const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

        if (move !== undefined && results.length > 0) {
            event.preventDefault();
            setPick((active + move + results.length) % results.length);
        } else if (event.key === "Enter" && chosen) {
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
        actions=${pinned}
    >
        <label class="search find-search">
            <${Icon} name="search" size=${16} />
            <input
                class="find-input"
                ref=${box}
                type="search"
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
                    setPick(0);
                }}
                onKeyDown=${onKey}
            />
            ${
                needle &&
                html`<span class="find-count mono" role="status">
                    ${chosen ? `${active + 1} of ${results.length}` : "0"}
                </span>`
            }
        </label>
        ${
            needle !== "" &&
            results.length === 0 &&
            earlier.done &&
            html`<p class="muted">No matches in this session. Try part of a word.</p>`
        }
        ${
            !earlier.done &&
            html`<p class="muted small"><${Spinner} /> Searching earlier history too…</p>`
        }
        ${
            earlier.done &&
            !earlier.all &&
            html`<p class="muted small">
                Searched only the latest ${earlier.entries.length} earlier entries.
            </p>`
        }
        ${
            allClipped.length > FULL_READS &&
            html`<p class="muted small">
                Only the latest ${FULL_READS} long inputs were searched in full.
            </p>`
        }
        ${results.length === 100 && html`<p class="muted small">The newest 100 are listed.</p>`}
        <div
            class="find-results"
            id="find-results"
            ref=${list}
            role="listbox"
            aria-label="Matches in this session"
        >
            ${results.map(
                (result) => html`<button
                    key=${result.entry.id}
                    role="option"
                    id=${`find-match-${result.entry.id}`}
                    aria-selected=${result === chosen}
                    class=${`find-result ${result === chosen ? "on" : ""}`}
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
    <//>`;
}
