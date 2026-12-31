// Find in session: messages, commands, and files, through the whole history.
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "preact/hooks";
import { jumpToEntry } from "../chat.js";
import { matcher, STOCK_MATCH } from "../find-match.js";
import { listRow, moveInBody, replaces, sheetBody, useScreenIds } from "../screen-view.js";
import { rowNames, screenTarget } from "../screens.js";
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
import { hasLayers, hasView, viewRules } from "../views.js";

const TARGET = screenTarget("core", "sheet", "find");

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

/** Each session's search as this person left it, while the page lives: `{ query, entryId, pressed }`. */
const lastQueries = new Map();

/** Keep a search right when it is asked for: a sheet that closes before its next frame has lost nothing. */
function keepSearch(id, asked) {
    if (id == null) {
        return;
    }

    if (asked.query === "") {
        lastQueries.delete(id);

        return;
    }

    lastQueries.set(id, asked);

    if (lastQueries.size > 50) {
        lastQueries.delete(lastQueries.keys().next().value);
    }
}

const clock = (at) => clockTime(new Date(fromServer(at)));

/** How many entries a page of earlier history has (`app.history` on the server), and how many pages find reads. */
const HISTORY_PAGE = 400;

const FIND_PAGES = 25;

/** Presented inputs a view clips, at most this many: Find reads their whole text once each. */
const FULL_READS = 50;

/** A long session takes time to look through: Find looks for this many milliseconds at a time, and the page goes on. */
const SLICE = 12;

const MOVES = { ArrowDown: 1, ArrowUp: -1 };

/** How long a search goes on before the sheet says so. */
const SAY_AFTER = 160;

/**
 * What an entry says, to find text in: messages, Pi's calls' paths and commands, commands people ran, notes. `whole`
 * is the full text of a presented input the view clipped, once read.
 */
function searchText(entry, whole) {
    switch (entry.kind) {
        case "user":
            return userSearchText(entry.presentation, whole ?? writtenText(entry));
        case "widgetSend":
            return `${entry.name}\n${entry.json}`;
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

    if (entry.kind === "widgetSend") {
        return entry.byName;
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

/** An entry as a result, with its words around what matched, or null. */
function resultOf(entry, whole, matching) {
    const text = searchText(entry, whole).replace(/\s+/g, " ");
    const spans = matching({
        text,
        role: roleOf(entry),
        get speaker() {
            return speaker(entry) ?? "";
        },
    });

    if (spans === null) {
        return null;
    }

    // A presented input's label is its speaker, and its summary is the line it shows: its words start after them,
    // unless one of them is what matched.
    const { presentation } = entry;
    const head =
        presentation === undefined ? "" : userSearchText(presentation, "").replace(/\s+/g, " ");
    const words = head !== "" && text.length > head.length + 1 ? head.length + 1 : 0;
    // With no words to mark, the entry matched for who said it: it shows from its start.
    const [at, length] = spans[0] ?? [words, 0];
    const first = at > head.length ? words : 0;
    const { snippet, from } = snippetAround(text, at, length, first);

    return {
        entry,
        snippet,
        hits: spans.flatMap(([start, size]) =>
            Array.from({ length: size }, (_, offset) => from + start - at + offset),
        ),
    };
}

/**
 * One search: a rule, what was typed and which switches are on. It keeps what it found out by entry, so it goes on
 * where it stopped, and an entry that comes or changes costs only itself.
 */
function searchFor(match, needle, on) {
    const matching = matcher(match, needle, new Set(on.split(" ")));
    const seen = new WeakMap();

    return {
        match,
        needle,
        on,
        /**
         * The newest 100 results, newest first. Within one draw, resume at the first unread entry without
         * changing the results already shown. A new draw checks the entries, whole texts and speakers again.
         */
        look(entries, wholes, until, previous) {
            const results = previous ? previous.results.slice() : [];
            const start = previous?.index ?? entries.length - 1;
            let read = false;

            for (let index = start; index >= 0 && results.length < 100; index--) {
                const entry = entries[index];
                // An entry that changes is another object. Its whole text and who it is from can come without that.
                const whole = wholes.get(entry.id);
                const who = speaker(entry);
                let known = seen.get(entry);

                if (!known || known.whole !== whole || known.who !== who) {
                    // A busy frame or a long prefix of known entries must not prevent all progress.
                    if (read && performance.now() > until) {
                        return { results, unfinished: true, index };
                    }

                    read = true;
                    known = { whole, who, result: resultOf(entry, whole, matching) };
                    seen.set(entry, known);
                }

                if (known.result) {
                    results.push(known.result);
                }
            }

            return { results, unfinished: false };
        },
    };
}

const roleOf = (entry) => (["user", "assistant"].includes(entry.kind) ? entry.kind : "other");

/**
 * Find in this session: every message it has, earlier history included, newest first. The browser's own find misses
 * the messages the transcript has not drawn. Picking one scrolls the transcript to it.
 */
export function FindSheet({ initial }) {
    const { view, conversationId, sheet, me } = store.state;
    const idOf = useScreenIds();
    // What this person asked for last, before it is drawn. `pressed` has the switches of a rule that they pressed, by its
    // contribution and their ids, as long as the search is kept.
    const asked = useRef(null);

    if (asked.current === null) {
        const saved = lastQueries.get(conversationId);

        asked.current =
            saved && (!initial || saved.query === initial)
                ? saved
                : { query: initial ?? "", entryId: null, pressed: new Map() };
    }

    const { query, entryId: pickId, pressed } = asked.current;
    // History before a compaction or a new context, page by page, oldest first; `done` once all of it (or as much as
    // is searched) is here.
    const [earlier, setEarlier] = useState({ entries: [], done: false, all: true });
    // Delay the earlier-history spinner so short or already-loaded sessions never flash on open.
    const [loading, setLoading] = useState(false);
    // The whole text of presented inputs the view clipped, by entry id: the view has only their start and end.
    const [wholes, setWholes] = useState(() => new Map());
    const box = useRef(null);
    const list = useRef(null);
    // The rule this person chose, or the app's own. A new version, another choice or none: the same search goes on.
    const rules = viewRules(TARGET);
    const match = rules?.data.match ?? STOCK_MATCH;
    const toggles = (match.toggles ?? []).map(({ id, label, default: standard }) => {
        const key = `${rules.id} ${id}`;

        return { id, key, label, on: pressed.get(key) ?? standard };
    });
    const on = toggles
        .filter((each) => each.on)
        .map(({ id }) => id)
        .join(" ");
    // A slow rule must still yield between slices. Only the host draws partial rows, and no view or layer hears of them.
    const complete = !rules && (hasView(TARGET) || hasLayers(TARGET));
    const search = useRef(null);
    // Keys that need results which are still to come, in order: each does what it does once they are here.
    const keys = useRef([]);
    const [, goOn] = useReducer((n) => n + 1, 0);
    const [searching, setSearching] = useState(false);

    /** Change the search: kept at once, then drawn. */
    const ask = (change) => {
        asked.current = { ...asked.current, ...change };
        keepSearch(conversationId, asked.current);
        goOn();
    };

    // The words that Find opened with are a search too.
    useLayoutEffect(() => keepSearch(conversationId, asked.current), []);

    useEffect(() => {
        const element = box.current;

        // A replacement can mount both Search and a field of its own. Do not take focus
        // back from a control it or the person already focused while the sheet opened.
        if (!element || document.activeElement?.closest("[data-screen-body]")) {
            return;
        }

        element.focus({ preventScroll: true });

        if (element.value !== "") {
            element.select();
        }
    }, []);
    useEffect(() => {
        let live = true;
        const timer = setTimeout(() => live && setLoading(true), 160);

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
        })()
            .catch(() => live && setEarlier((current) => ({ ...current, done: true, all: false })))
            .finally(() => {
                clearTimeout(timer);

                if (live) {
                    setLoading(false);
                }
            });

        return () => {
            live = false;
            clearTimeout(timer);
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
        if (!current()) {
            return;
        }

        keepSearch(conversationId, { ...asked.current, entryId: entry.id });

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

        const floating = "#composer-options[data-floating]";
        const options = document.querySelector(floating);
        const field = options?.parentElement.querySelector(".composer textarea");
        const draft = field?.value;
        const picked = options?.querySelector(".on");
        const contents = options?.textContent;

        requestAnimationFrame(async () => {
            if (!current() || !(await jumpToEntry(entry.id))) {
                return;
            }

            if (
                field &&
                field.value === draft &&
                store.state.conversationId === conversationId &&
                options === document.querySelector(floating) &&
                options.textContent === contents &&
                options.querySelector(".on") === picked
            ) {
                options.dispatchEvent(new Event("cancel"));
            }
        });
    };

    const needle = query.trim();
    const entries =
        needle === ""
            ? []
            : [...earlier.entries, ...view.order.map((id) => view.entries.get(id))].filter(
                  (entry) => entry && isRow(entry),
              );

    // Another search, rule or switch starts over, and nothing of the one before shows or waits.
    if (
        search.current?.match !== match ||
        search.current.needle !== needle ||
        search.current.on !== on
    ) {
        search.current = searchFor(match, needle, on);
        keys.current = [];
    }

    // A session that is not long is looked through right here, before anything shows.
    const job = search.current;
    const pass = job.look(entries, wholes, complete ? Infinity : performance.now() + SLICE);
    const { results, unfinished } = pass;
    const here = sheet?.type === "find";
    // A press can beat the redraw after an edit, another choice, a switch or a close.
    const current = () =>
        here &&
        store.state.sheet === sheet &&
        store.state.conversationId === conversationId &&
        store.state.me?.id === me?.id &&
        store.state.me?.role === me?.role &&
        search.current === job &&
        asked.current.query === query &&
        asked.current.pressed === pressed &&
        (viewRules(TARGET)?.data.match ?? STOCK_MATCH) === match;

    // The rest comes between what the person does. It draws again only with something new to show.
    useEffect(() => {
        if (!unfinished || !here) {
            return;
        }

        // Yield to input and painting between slices without the minimum delay of nested timers.
        const channel = new MessageChannel();
        const next = () => channel.port2.postMessage(null);
        let progress = pass;

        channel.port1.onmessage = () => {
            if (!current()) {
                return;
            }

            progress = job.look(entries, wholes, performance.now() + SLICE, progress);

            if (progress.unfinished && progress.results.length === results.length) {
                next();
            } else {
                goOn();
            }
        };

        next();

        return () => {
            channel.port1.onmessage = null;
            channel.port1.close();
            channel.port2.close();
        };
    });
    useEffect(() => {
        if (unfinished) {
            const timer = setTimeout(() => setSearching(true), SAY_AFTER);

            return () => {
                clearTimeout(timer);
                setSearching(false);
            };
        }
    }, [unfinished, needle, match, on]);

    // A pass can finish between pages of history. Older pages can still add results until the newest 100 are here.
    const pending = unfinished || (needle !== "" && !earlier.done && results.length < 100);
    // The one picked before can still be to come: until then none is, rather than another one.
    const picked = pickId == null ? 0 : results.findIndex((result) => result.entry.id === pickId);
    const active = results.length === 0 ? -1 : pending ? picked : Math.max(0, picked);
    const chosen = active >= 0 ? results[active] : undefined;

    useLayoutEffect(() => {
        list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    }, [active, query]);

    // A switch can go while the keyboard is on it, with a new version of its rule or without the rule.
    const focused = document.activeElement;

    useLayoutEffect(() => {
        if (focused?.matches(".find-switch") && !focused.isConnected) {
            box.current?.focus({ preventScroll: true });
        }
    });

    const clear = () => {
        ask({ query: "", entryId: null });
        box.current?.focus({ preventScroll: true });
    };

    /** What a key does with the results. False when that depends on some that are still to come. */
    const press = (key) => {
        const move = MOVES[key];

        if (!chosen) {
            return !pending;
        }

        if (move === undefined) {
            jump(chosen.entry);

            return true;
        }

        const next = results[active + move];

        if (!next && pending) {
            return false;
        }

        ask({ entryId: (next ?? results.at(move === 1 ? 0 : -1)).entry.id });

        return true;
    };

    useLayoutEffect(() => {
        if (replacement || !current()) {
            keys.current = [];
        } else if (keys.current.length > 0 && press(keys.current[0])) {
            keys.current.shift();
            goOn();
        }
    });

    const onKey = (event) => {
        if (!current() || event.isComposing || event.keyCode === 229) {
            return;
        }

        if (replacement) {
            // The replacement's container handles the field and its mounted result buttons.
            return;
        }

        if (Object.hasOwn(MOVES, event.key) || event.key === "Enter") {
            if (chosen || pending) {
                event.preventDefault();
            }

            if (keys.current.length > 0 || !press(event.key)) {
                keys.current.push(event.key);
            }
        }
    };

    const showPins = () => {
        // Replace the starting query on the same sheet, so Back from Pinned keeps any edits.
        if (initial && initial !== query) {
            openSheet({ type: "find", query });
        }

        openSheet({ type: "chat", tab: "pins" });
    };

    const row = (result) =>
        listRow(
            idOf(result.entry.id),
            html`<button
    type="button"
    key=${result.entry.id}
    role="option"
    tabindex="-1"
    id=${`find-match-${result.entry.id}`}
    aria-selected=${result === chosen}
    class=${`find-result dialog-row ${result === chosen ? "on" : ""}`}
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
        );

    const input = (query) => {
        ask({ query, entryId: null });
        keys.current = [];
    };

    const toggle = (id) => {
        const each = toggles.find((item) => item.id === id);

        if (each && current()) {
            ask({ pressed: new Map(asked.current.pressed).set(each.key, !each.on) });
        }
    };

    // Opaque keys identify the same results while this sheet is open. Only the replacement
    // gets the visible text. It cannot request history, or use a key outside the result set.
    const describe = () => {
        const parts = {};
        const byId = new Map();
        // While the search goes on, a layer hears of no result, and no id leads to one.
        const rows = (unfinished ? [] : results).map((result, index) => {
            const { entry } = result;

            const id = idOf(entry.id);
            const role = roleOf(entry);

            parts[`result:${id}`] = () => row(result);
            byId.set(id, entry);

            return Object.freeze({ id, role, position: index + 1 });
        });

        return {
            instance: job,
            replace: () => ({
                model: {
                    query,
                    searching: pending,
                    switches: Object.freeze(
                        toggles.map(({ id, label, on }, index) =>
                            Object.freeze({ id, label, on, position: index + 1 }),
                        ),
                    ),
                },
                row: (_, index) => ({
                    snippet: results[index].snippet,
                    speaker: speaker(results[index].entry),
                }),
                parts: {
                    Search: () =>
                        html`<div style="display:contents" data-search-tools>${searchField}</div>`,
                },
                actions: { input, toggle },
            }),
            model: { activeId: rows[active]?.id ?? null, results: Object.freeze(rows) },
            actions: {
                clear,
                jump: (id) => {
                    const entry = byId.get(id);

                    if (entry && store.state.view.conversation?.id === conversationId) {
                        jump(entry);
                    }
                },
            },
            parts,
            required: Object.keys(parts),
            // Who and when, as over the result. Its words are not a name.
            name: rowNames(
                (unfinished ? [] : results).map(({ entry }) => [
                    idOf(entry.id),
                    [speaker(entry), entry.at !== undefined && clock(entry.at)]
                        .filter(Boolean)
                        .join(", "),
                ]),
            ),
        };
    };

    const pinned =
        collab() &&
        view.pins?.length > 0 &&
        html`<button class="button small" aria-label="Pinned messages" onClick=${showPins}>
            Pinned
        </button>`;

    const replacement = replaces("find");
    const searchField = html`<label class="search find-search" data-search-tools>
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
                aria-activedescendant=${!replacement && chosen ? `find-match-${chosen.entry.id}` : undefined}
                placeholder="Messages, commands, file paths…"
                value=${query}
                onInput=${(event) => input(event.currentTarget.value)}
                onKeyDown=${onKey}
            />
            ${
                query !== "" &&
                html`<button
                    type="button"
                    class="search-clear find-clear"
                    aria-label="Clear search"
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
                    ${unfinished || (pending && !chosen) ? "" : chosen ? `${active + 1} of ${results.length}` : "0"}
                </span>`
            }
        </label>
        ${
            toggles.length > 0 &&
            html`<div class="find-switches" role="group" aria-label="Search options">
                ${toggles.map(
                    (each) =>
                        html`<button
                            type="button"
                            key=${each.key}
                            role="switch"
                            aria-checked=${each.on ? "true" : "false"}
                            class="find-switch"
                            onMouseDown=${(event) => event.preventDefault()}
                            onClick=${() => toggle(each.id)}
                        >
                            <span class=${`switch ${each.on ? "on" : ""}`}><span></span></span>
                            <bdi>${each.label}</bdi>
                        </button>`,
                )}
            </div>`
        }
    `;
    const matches = (children) => html`<div
        class="find-results"
        id="find-results"
        ref=${list}
        role="listbox"
        aria-label="Matches in this session"
    >
        ${children}
    </div>`;

    return html`<${Sheet}
        title="Find in session"
        onClose=${closeSheet}
        wide=${true}
        size="list"
        actions=${pinned}
    >
        ${!replacement && searchField}
        ${
            loading &&
            !earlier.done &&
            html`<p class="find-note muted small">
                <${Spinner} /> Searching earlier history too…
            </p>`
        }
        ${
            searching &&
            unfinished &&
            results.length === 0 &&
            !loading &&
            html`<p class="find-note muted small"><${Spinner} /> Searching…</p>`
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
            !replacement &&
            needle === "" &&
            html`<div class="find-empty">
                <p class="muted">Search messages, commands, and file paths in this session.</p>
            </div>`
        }
        ${
            !replacement &&
            needle !== "" &&
            results.length === 0 &&
            !unfinished &&
            earlier.done &&
            html`<div class="find-empty">
                <strong>No matches for “${query.trim()}”.</strong>
                <p class="muted small">Try part of a word, a file path, or a command.</p>
            </div>`
        }
        ${
            replacement
                ? html`<div
                      style="display:contents"
                      onKeyDown=${(event) =>
                          current() && moveInBody(event, event.currentTarget, box.current)}
                  >
                      ${sheetBody(
                          sheet,
                          "Find in session",
                          closeSheet,
                          [searchField, matches(results.map(row))],
                          describe,
                          unfinished,
                      )}
                  </div>`
                : matches(
                      sheetBody(
                          sheet,
                          "Find in session",
                          closeSheet,
                          results.map(row),
                          describe,
                          unfinished,
                      ),
                  )
        }
    <//>`;
}
