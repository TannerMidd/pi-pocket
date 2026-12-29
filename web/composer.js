// The message box: send, steer or queue while busy, attach files, mention files with @, run commands with !, recall
// what was sent before (↑, Ctrl+R), fold long pastes, pick the model, stop.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { boxKey, keyBox } from "./box-keys.js";
import { browserAvailable } from "./browser.js";
import { chatUnread, TypingLine } from "./chat.js";
import {
    loadTemplates,
    offFeature,
    parseCommand,
    parseTemplate,
    planAvailable,
    suggestCommands,
    templatesKnown,
} from "./commands.js";
import { QuoteLayer, quoteStyleOf } from "./quote-box.js";
import {
    changedRange,
    insertQuote,
    isPiece,
    lineUnder,
    messageText,
    movedPieces,
    outsideQuotes,
    piecesIn,
    quoteStep,
    withoutQuote,
    withQuotes,
} from "./quote-text.js";
import { loadFiles, mentionAt, mentionText, suggestFiles } from "./files.js";
import { widgetsAvailable } from "./features.js";
import { mentionSources } from "./extension-ui.js";
import { chosenIndex, searchMentions } from "./mention-search.js";
import { loadWidgets, widgetList, widgetMention } from "./widget-open.js";
import { filesAvailable } from "./files-panel.js";
import { remember, searchHistory, sentHistory } from "./history.js";
import { personStorage } from "./person-storage.js";
import {
    actions,
    attempt,
    canSteer,
    collab,
    drafts,
    insertIntoComposer,
    dropQuote,
    notify,
    openSheet,
    onItsWay,
    store,
    takeInsert,
    typing,
    uid,
    worktreeReleasedOf,
} from "./store.js";
import { useDock } from "./dock.js";
import { ComposerLayout } from "./composer-more.js";
import { defineItem } from "./slots.js";
import { ReleasedDraft } from "./session-draft.js";
import { TeamBar } from "./team-bar.js";
import { TrustBar } from "./trust.js";
import { StatusLine } from "./status-line.js";
import { fingerprint } from "./text-hash.js";
import { prefs } from "./theme.js";
import { MicButton, useDictation } from "./voice.js";
import {
    DriverBar,
    FROM,
    FolderWaitBar,
    GoalBar,
    HeldBar,
    ModePick,
    modeHint,
    ParentSessionButton,
    PlanBar,
    SEND_MODES,
    WatchBar,
} from "./composer-bars.js";
import {
    backKey,
    beginSend,
    brokenPastes,
    chipOf,
    endSend,
    ended,
    expandPastes,
    keepBack,
    keptBack,
    keptRequest,
    loadAttached,
    loadPastes,
    loadPieces,
    loadStrips,
    onTheWay,
    PASTE_CHARS,
    PASTE_LINES,
    PASTED,
    pasteLabel,
    pasteTokens,
    rememberPreview,
    requestKey,
    saveAttached,
    savePastes,
    savePieces,
    saveStrips,
    sentListeners,
    takenBack,
    takingBack,
} from "./composer-drafts.js";
import {
    APPLE,
    formatBytes,
    html,
    Icon,
    Marked,
    modelLabel,
    shortModelName,
    Slide,
    Spinner,
    usePresence,
    useSlide,
} from "./ui.js";

export { StatusLine };

const coarse = matchMedia("(pointer: coarse)").matches;
/** A session opened by Alt+Up/Down on an Apple keyboard does not automatically focus its message box. */
let openedByAlt = null;

export const openingByAlt = (id) => (openedByAlt = APPLE ? id : null);

const OPTION_LABELS = { history: "Sent before", file: "Files", slash: "Slash commands" };

function Options({ kind, pick, count, onCancel, children }) {
    const [shown, leaving] = usePresence(kind, 140);
    const rows = useRef(null);
    const list = useRef(null);

    // Scroll only the list. During rotation, scrollIntoView can also move the short pane and
    // leave Send behind the rail after the keyboard settles. Divide out any ancestor transform
    // scale (such as desktop window popin) because rects are visual while scrollTop is layout px.
    const showPick = () => {
        const menu = list.current;
        const option = menu && !menu.inert && menu.querySelector(".command.on");

        if (!option) {
            return;
        }

        const box = menu.getBoundingClientRect();
        const scale = menu.offsetHeight > 0 ? box.height / menu.offsetHeight : 0;

        if (!(scale > 0)) {
            return;
        }

        const row = option.getBoundingClientRect();
        const top = box.top + menu.clientTop * scale;
        const bottom = top + menu.clientHeight * scale;

        if (row.top < top) {
            menu.scrollTop += (row.top - top) / scale;
        } else if (row.bottom > bottom) {
            menu.scrollTop += (row.bottom - bottom) / scale;
        }
    };

    if (!leaving) {
        rows.current = kind ? children : null;
    }

    useLayoutEffect(() => {
        if (!kind) {
            return;
        }

        const menu = list.current;
        const editor = menu.parentElement;
        const pane = menu.closest(".pane");
        const chat = pane.querySelector(":scope > .scroller");
        const dock = pane.querySelector(":scope > .composer-wrap > .dock");
        const box = editor.querySelector(".composer");

        if (!chat || !dock) {
            return;
        }

        const place = () => {
            let room = 0;

            if (
                dock.matches(":empty") &&
                !chat.hasAttribute("data-approval") &&
                !editor.hasAttribute("data-side-options") &&
                !editor.querySelector(".command-hint")
            ) {
                // Measure with the list out of flow. Inline, it can push the top of the chat
                // up in a short pane, making room that disappears as soon as the list floats.
                menu.toggleAttribute("data-floating", true);
                room =
                    Math.floor(
                        box.getBoundingClientRect().top -
                            Math.max(0, chat.getBoundingClientRect().top),
                    ) - 16;
            }

            const floating = room >= 112;

            menu.toggleAttribute("data-floating", floating);
            menu.style.setProperty("--options-room", floating ? `${room}px` : "");
        };

        // An approval, rotation or keyboard can shrink the list without resizing the input.
        const observer = new ResizeObserver(place);
        const selection = new ResizeObserver(showPick);

        place();
        selection.observe(menu);
        observer.observe(pane);
        observer.observe(chat);
        observer.observe(editor);
        observer.observe(dock);
        const approval = new MutationObserver(place);

        approval.observe(chat, { attributes: true, attributeFilter: ["data-approval"] });

        return () => {
            observer.disconnect();
            approval.disconnect();
            selection.disconnect();
        };
    }, [kind]);
    useLayoutEffect(showPick, [pick, count, kind]);

    return (
        shown &&
        html`<div
        id=${leaving ? undefined : "composer-options"}
        class=${`commands ${shown}-options`}
        role="listbox"
        aria-label=${OPTION_LABELS[shown]}
        onCancel=${onCancel}
        data-state=${leaving ? "closing" : undefined}
        inert=${leaving}
        ref=${list}
    >${rows.current}</div>`
    );
}

function wordHits(line, query) {
    const lower = line.toLowerCase();
    const hits = [];

    for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
        for (let at = lower.indexOf(word); at !== -1; at = lower.indexOf(word, at + word.length)) {
            for (let index = at; index < at + word.length; index++) {
                hits.push(index);
            }
        }
    }

    return hits;
}

/** Sent messages longer than this are not kept for ↑: a long paste would crowd out the rest. */
const REMEMBER_CHARS = 20_000;

/**
 * The saved widgets an @ offers, shaped as the file rows are: only ones with a word that starts as typed, so that a
 * bare @ or a path stays about files.
 */
function suggestWidgets(query) {
    const needle = query.toLowerCase();

    return (widgetList() ?? [])
        .filter((item) => needle !== "" && ` ${item.name.toLowerCase()}`.includes(` ${needle}`))
        .slice(0, 3)
        .map((item) => ({
            widget: item,
            path: item.id,
            name: item.name,
            parent: "widget",
            nameHits: [],
            parentHits: [],
        }));
}

/** An @mention of a file (with a dot or a slash, unlike a person's name), for the Send files chip. */
const MENTIONS_FILE = /(?:^|[\s([{])@(?:"[^"\n]+"|[^\s"]*[./][^\s"]*)/;
const INLINE_KEY = "pocket.inlineFiles";

/**
 * The subagents a waiting message carries reports from (`extensions/subagents.ts`), as the server reads them from its
 * whole text: the queue gets only the start. Null for any other message, such as a person's, which has who sent it.
 */
const queuedReports = (item) => item.reports ?? null;

/** What Interrupt does to a message waiting in the queue: the others there stay queued. */
const QUEUED_INTERRUPT_HINT = "Stop the run now and send this; other queued messages stay queued.";

/**
 * Whether a queued message's Interrupt asks first: the first tap reads "Interrupt now?", a second within 4 s sends it.
 * Set to false to send it on the first tap.
 */
const CONFIRM_INTERRUPT = true;

/** What kind of message waits for Pi: a steer, one queued for after its answer, a note, or subagents' reports. */
function queuedMode(item) {
    const names = queuedReports(item);

    if (names) {
        return names.length === 1 ? "Report" : "Reports";
    }

    return item.mode === "steer" ? "Steer" : item.mode === "followUp" ? "Queue" : "Note";
}

/** What a waiting message says (its row names who sent it); subagents' reports say whose, as their text is long. */
function queuedText(item) {
    // An input an extension presents: its label and summary, as the transcript shows it, never its body.
    if (typeof item.label === "string" && item.label !== "") {
        return html`<span class="presented-label">${item.label}</span>${
            typeof item.summary === "string" &&
            item.summary !== "" &&
            html`<span class="presented-summary"> · ${item.summary}</span>`
        }`;
    }

    const names = queuedReports(item);

    if (!names) {
        return (item.text ?? "").replace(FROM, "");
    }

    return `from ${names.join(", ")}, on ${names.length === 1 ? "its" : "their"} way to Pi`;
}

// A session switch replaces the textarea. Keep the last 32 positions in this tab, not copies of the drafts.
let draftPositions = new Map();

addEventListener("pocket:signedOut", () => {
    draftPositions = null;
});

// Even if another tab sends and then types the same words, that is a new draft.
addEventListener("storage", ({ key }) => {
    const draft = key?.match(/:draft\.(\d+)$/);

    if (key === null) {
        draftPositions?.clear();
    } else if (draft) {
        draftPositions?.delete(Number(draft[1]));
    }
});

function savePosition(id, element, top) {
    const { me } = store.state;

    if (!draftPositions || !me || !canSteer() || onTheWay.has(id)) {
        return;
    }

    const { value, selectionStart, selectionEnd, selectionDirection } = element;

    if (!value || (selectionStart === value.length && !top)) {
        return;
    }

    const range = [selectionStart, selectionEnd, selectionDirection];

    draftPositions.set(id, { me, what: fingerprint(value), range, top });

    if (draftPositions.size > 32) {
        draftPositions.delete(draftPositions.keys().next().value);
    }
}

function restorePosition(id, element) {
    const saved = draftPositions?.get(id);

    draftPositions?.delete(id);

    // A change of account or role replaces `me`. An edit in another tab can replace the draft.
    if (
        saved &&
        saved.me === store.state.me &&
        !onTheWay.has(id) &&
        saved.what === fingerprint(element.value)
    ) {
        element.setSelectionRange(...saved.range);

        if (saved.top) {
            element.scrollTop = saved.top;
        }
    }
}

// File mentions on a quoted line do not count, even when the person typed the quote (`outsideQuotes`).
const onQuoteLine = (text, at) =>
    /^ {0,3}>/.test(text.slice(text.slice(0, at).lastIndexOf("\n") + 1));

/** The file viewer's Mention adds a path after a selection, never in place of it. At an unsafe boundary, append. */
function placeMention(draft, at, mention, blocks) {
    if (at === draft.length || /^[!/]/.test(draft)) {
        return null;
    }

    const left = draft.slice(0, at);
    const right = draft.slice(at);

    if (
        (/\S$/.test(left) && /^\S/.test(right)) ||
        onQuoteLine(draft, at) ||
        blocks.some((block) => at >= block.start && at <= block.end) ||
        mentionAt(draft, at)?.end > at ||
        [...draft.matchAll(PASTED)].some((m) => at > m.index && at < m.index + m[0].length)
    ) {
        return null;
    }

    // Mention already ends in a space. Reuse the one after the caret if there is one.
    const inserted = `${left}${/\S$/.test(left) ? " " : ""}${mention}`;

    return { text: inserted + right.replace(/^ /, ""), at: inserted.length };
}

export function Composer({ focusOnOpen = true }) {
    const { view, conversationId } = store.state;
    const personId = store.state.me?.id ?? null;
    const historyScope = { person: store.state.me?.id, conversation: conversationId };
    const [text, setText] = useState(() => drafts.get(conversationId));
    const [files, setFiles] = useState(() => loadAttached(conversationId));
    // How a message goes while Pi works: "steer", "followUp" (Queue), or "interrupt" (stop the run, then send).
    const [sendMode, setSendMode] = useState("steer");
    // The queued message tapped open, wrapped: one line each until then. The queue holds only a message's start.
    const [reading, setReading] = useState(null);
    // The queued message whose Interrupt was tapped once (`CONFIRM_INTERRUPT`).
    const [interrupting, setInterrupting] = useState(null);
    // Slash command suggestions: the highlighted one, and whether Escape hid the list.
    const [pick, setPick] = useState(0);
    const [hideCommands, setHideCommands] = useState(false);
    // File mentions: where the caret is, and the mention Escape hid (by where it starts).
    const [caret, setCaret] = useState(() => drafts.get(conversationId).length);
    const [hiddenMention, setHiddenMention] = useState(null);
    const [pastes, setPastes] = useState(() => loadPastes(conversationId));
    // The quotes Reply put in the box (`loadPieces`), and the one a first Backspace under it marked, by its start.
    const [pieces, setPieces] = useState(() => loadPieces(conversationId));
    // The pieces as the last edit left them, before a render shows them; and those an edit of the box took out, which
    // its undo puts back as they were.
    const piecesNow = useRef(pieces);
    const removed = useRef([]);
    const [marked, setMarked] = useState(null);
    // The passages Reply put in strips over the box instead (`loadStrips`).
    const [strips, setStrips] = useState(() => loadStrips(conversationId));
    // ↑ through what was sent before: where in that list, and the draft ↓ comes back to, with its pieces. Ctrl+R
    // searches it.
    const [browsing, setBrowsing] = useState(null);
    /** No one types: on a large touch screen the empty box is one row (touch-layout.css). */
    const [resting, setResting] = useState(true);
    const rest = useRef(0);
    const [searching, setSearching] = useState(null);
    const searchingNow = useRef(false);

    searchingNow.current = searching !== null;
    const searchQuery = searching?.query ?? null;
    const boxText = searchQuery ?? text;
    const [inlineFiles, setInlineFiles] = useState(() => localStorage.getItem(INLINE_KEY) === "1");
    const box = useRef(null);

    // While the box makes an edit of its own (`rewrite`), its `beforeinput` is not checked again.
    const rewriting = useRef(false);
    // The box as it comes and goes (taking the wheel shows it, with the draft in it): fitted to its text at once, and
    // again when its width changes, which can come after the window's resize (the Peek column becoming a strip).
    const [setBox] = useState(() => {
        let width = -1;
        let height = 0;
        let following = true;
        let top = 0;
        let composing = false;
        let pending = false;
        let refocus = false;
        const atEnd = (element) =>
            element.scrollHeight - element.scrollTop <= element.clientHeight + 8;

        // A paste and the keyboard can resize the box in one frame. A scroll event may already
        // see the new size before the observer does. Do not mistake it for scrolling up to read.
        const scroll = ({ currentTarget: element }) => {
            top = element.scrollTop;

            if (element.clientHeight === height && element.clientWidth === width) {
                following = atEnd(element);
            }
        };

        const follow = (element) => {
            if (
                height &&
                following &&
                document.activeElement === element &&
                element.selectionStart === element.value.length
            ) {
                element.scrollTop = element.scrollHeight;
            }

            following = atEnd(element);
        };

        // Let the input method finish with the selection before following a resize.
        const composition = ({ type, currentTarget }) => {
            composing = type === "compositionstart";

            if (!composing && pending) {
                pending = false;
                follow(currentTarget);
            }
        };

        const observer = new ResizeObserver(([{ target: element }]) => {
            if (composing) {
                pending = true;
            } else {
                follow(element);
            }

            height = element.clientHeight;

            if (element.clientWidth !== width) {
                width = element.clientWidth;
                requestAnimationFrame(() => fitBox(box.current));
            }
        });

        // A landscape keyboard can leave room for only the box and status (about 100px),
        // not another 46px row. Measure the pane after the rail, not the layout viewport.
        // The editor's width already excludes the safe insets. Leave at least 286px for
        // the field, the 6px grid gap and 112px for the list.
        let paneHeight = 0;
        let editorWidth = 0;
        const room = new ResizeObserver((entries) => {
            for (const { target, contentRect } of entries) {
                if (target.matches(".pane")) {
                    paneHeight = contentRect.height;
                } else {
                    editorWidth = contentRect.width;
                }
            }

            const edit = box.current?.closest(".composer-edit");

            edit?.toggleAttribute("data-side-options", paneHeight < 146 && editorWidth >= 404);
            // On a short screen keep at least a column of 180px for files and the rest for the quote.
            edit?.toggleAttribute("data-tight", paneHeight < 380);
            edit?.toggleAttribute("data-side-extras", paneHeight < 380 && editorWidth >= 460);
        });

        return (element) => {
            // A live change of layout can move the field to a new parent. Keep its focus only across that swap,
            // never when the person opened a sheet or lost the turn.
            if (box.current && document.activeElement === box.current) {
                refocus = true;
                // A moved part may mount again in the host's post-commit check, not the first render.
                requestAnimationFrame(() => (refocus = false));
            }

            if (box.current && !composing && !searchingNow.current) {
                savePosition(conversationId, box.current, top);
            }

            box.current?.removeEventListener("scroll", scroll);
            box.current?.removeEventListener("compositionstart", composition);
            box.current?.removeEventListener("compositionend", composition);
            box.current = element;
            following = true;
            top = 0;
            composing = false;
            pending = false;
            // A frame later, not now: measuring in the middle of a render lays the whole page out early, and again for
            // the frame, which on a phone made opening a session freeze longer. Still before the frame is painted.
            requestAnimationFrame(() => fitBox(element));
            observer.disconnect();
            room.disconnect();
            width = -1;
            height = 0;

            if (element) {
                // Before focus or any edit, never in a later frame that could override them.
                restorePosition(conversationId, element);

                if (refocus && document.activeElement === document.body && !store.state.sheet) {
                    element.focus({ preventScroll: true });
                }

                refocus = false;

                element.addEventListener("scroll", scroll);
                element.addEventListener("compositionstart", composition);
                element.addEventListener("compositionend", composition);
                // The keyboard can change only the padding of a one-line field.
                observer.observe(element, { box: "border-box" });

                const pane = coarse && element.closest(".pane");
                const editor = pane && element.closest(".composer-edit");

                if (editor) {
                    room.observe(pane);
                    room.observe(editor);
                }
            }
        };
    });
    // Dictation writes into the box as typing does, so the draft keeps what was heard.
    const dictation = useDictation(
        box,
        (value, at) => {
            if (searching) {
                setSearching((current) => current && { ...current, query: value });
                setPick(0);

                return;
            }

            setBrowsing(null);
            edit(value, at);
        },
        {
            place: (value, start, end) => (searching ? null : writeAt(value, start, end, " ")),
            conversation: conversationId,
        },
    );
    // What is above the message box, and how it shares the room with the conversation (`dock.js`).
    const dock = useRef(null);
    const picker = useRef(null);
    const busy = view.live.busy;
    const agent = view.agent;
    // The message on its way from here (`onTheWay`): the box holds it, read only, until it went.
    const going = onTheWay.get(conversationId);
    const sending = going !== undefined;
    // The receipt usually beats the room update. Keep the space a long draft or files gave up
    // until the row takes it, so the conversation does not jump down and straight back up.
    const [release, setRelease] = useState(null);

    useEffect(() => {
        if (!release) {
            return;
        }

        const timer = setTimeout(() => setRelease(null), 300);

        return () => clearTimeout(timer);
    }, [release]);
    // How Reply's quotes show (Appearance): in the box's text, drawn as Fade, Tint, or Ghost; or in strips over it.
    const quoteStyle = quoteStyleOf(prefs());

    // An Interrupt is for the run it was chosen in: when Pi stops working, an unused one goes back to Steer, so it does
    // not stop the next run. Steer and Queue stay as the person chose.
    useEffect(() => {
        if (!busy) {
            setSendMode((mode) => (mode === "interrupt" ? "steer" : mode));
        }
    }, [busy]);
    // A queued message's Interrupt asks for a second tap for a few seconds only, as Undo in a diff does.
    useEffect(() => {
        if (interrupting === null) {
            return;
        }

        const timer = setTimeout(() => setInterrupting(null), 4000);

        return () => clearTimeout(timer);
    }, [interrupting]);
    // A cached box can render before /api/me and run its effects after it. Its empty
    // file list is not a removal. Only save files drawn for the current person.
    useEffect(() => {
        if (personId !== null && personId === store.state.me?.id) {
            saveAttached(conversationId, files);
        }
    }, [files]);
    useEffect(() => {
        const clear = () => setFiles([]);

        addEventListener("pocket:signedOut", clear);

        return () => removeEventListener("pocket:signedOut", clear);
    }, []);
    // A message from here went (sent by this box, or by the one before it showed again): it leaves the box.
    useEffect(() => {
        const went = (id, record) => {
            if (id !== conversationId) {
                return;
            }

            setBrowsing(null);
            setSearching(null);
            update(drafts.get(id));
            setPastes(loadPastes(id));
            keepPieces(loadPieces(id), id);
            setStrips(loadStrips(id));
            setFiles((current) => {
                const gone = current.filter((file) => record.files.includes(file.attachment?.path));

                forget(gone);

                return current.filter((file) => !gone.includes(file));
            });
        };

        sentListeners.add(went);

        return () => sentListeners.delete(went);
    }, [conversationId]);
    // The request id kept for the box's words: a change ends the wait of what was taken back.
    const request = keptRequest(conversationId)?.requestId;

    // What the person typed or attached in this box, as the last render has it: not the textarea, which an update made in
    // an effect does not change until the next render.
    const sinceDrawn = useRef({ text, files });
    // The box was drawn before the person was known (the device's copy of the session shows first on a reload), so it
    // read nothing from the person's storage, which is theirs only once /api/me says who they are.
    const drawnUnknown = useRef(personId === null);

    sinceDrawn.current = { text, files };

    // The queued messages of this conversation taken back (`keepBack`) go before the box's words,
    // once no send is on its way. When the person becomes known, what the device keeps for the box (draft, files, pasted
    // text, quotes) is read first, in this one pass, unless something was typed or attached meanwhile, and the taken-back
    // messages go on top of it.
    useEffect(() => {
        if (personId === null) {
            return;
        }

        const fresh =
            drawnUnknown.current &&
            sinceDrawn.current.text === "" &&
            sinceDrawn.current.files.length === 0;
        let words = sinceDrawn.current.text;
        let chips = [];

        drawnUnknown.current = false;

        if (fresh) {
            words = drafts.get(conversationId);
            chips = loadAttached(conversationId);
            setPastes(loadPastes(conversationId));
            keepPieces(loadPieces(conversationId), conversationId, words);
            setStrips(loadStrips(conversationId));
        }

        // Read now, not at the render: a send can begin between the two.
        const all = onTheWay.has(conversationId) ? [] : keptBack(conversationId);
        const now = keptRequest(conversationId)?.requestId;
        const ready = (back) => !back.after || back.after !== now || ended.has(back.after);
        const list = all.filter(ready);

        if (list.length === 0) {
            if (fresh) {
                setText(words);
                setCaret(words.length);
                setFiles(chips);
            }

            return;
        }

        const waiting = all.filter((back) => !ready(back));

        personStorage.set(
            backKey(conversationId),
            waiting.length === 0 ? null : JSON.stringify(waiting),
        );
        words = fresh ? words : drafts.get(conversationId);

        for (const back of list) {
            words = words.trim() === "" ? back.text : `${back.text}\n${words}`;
            chips = [...back.attachments.map(chipOf), ...chips];
        }

        const at = list.at(-1).text.length;

        setReading(null);
        setSearching(null);
        update(words, at);
        setFiles((current) => [...chips, ...current]);
        requestAnimationFrame(() => {
            box.current?.focus();
            box.current?.setSelectionRange(at, at);
        });
    }, [conversationId, sending, takenBack, request, personId]);
    useEffect(() => {
        // The pass above restores the whole draft once known. Reading just its text
        // here would look like an edit and prevent the files from coming back.
        if (personId === null) {
            return;
        }

        const draft = drafts.get(conversationId);

        dictation.stop(true);
        setText(draft);
        setCaret(box.current?.value === draft ? box.current.selectionStart : draft.length);
        setPastes(loadPastes(conversationId));
        keepPieces(loadPieces(conversationId), conversationId, draft);
        removed.current = [];
        setMarked(null);
        setStrips(loadStrips(conversationId));
        setBrowsing(null);
        setSearching(null);
    }, [conversationId]);
    // A session opens with the caret in its message box, ready to type: not on a touch screen, where the keyboard would
    // come up over the conversation, nor after Alt+Up/Down on an Apple keyboard (`openingByAlt`), nor while another text
    // field has the focus (the docked chat a mention opened, the session search): words typed there stay there.
    useEffect(() => {
        const byAlt = openedByAlt === conversationId;
        const active = document.activeElement;
        const typingElsewhere =
            active instanceof HTMLElement &&
            active !== box.current &&
            (active.isContentEditable || /^(INPUT|TEXTAREA)$/.test(active.tagName));

        openedByAlt = null;

        if (focusOnOpen && !coarse && !byAlt && !typingElsewhere) {
            box.current?.focus({ preventScroll: true });
        }
    }, []);
    // Text sent here from the chat, the notes ("Send to Pi"), or another app (Share) goes after whatever is in the box,
    // once: the message box is made again for every session, and must not add the same text there. Shared files are
    // attached the same way.
    const insert = store.state.composerInsert;
    const lastInsert = useRef(insert);

    useEffect(() => {
        // A new box or a send that just ended must not lend a waiting mention its caret.
        const immediate = insert?.fileMention && insert !== lastInsert.current;

        lastInsert.current = insert;

        if (!insert || sending) {
            return;
        }

        const draft = drafts.get(conversationId);
        const stale = immediate && box.current?.value !== draft;
        const blocks = piecesIn(draft, stale ? loadPieces(conversationId) : piecesNow.current);
        const underQuote =
            blocks.some((piece) => draft.slice(piece.end).trim() === "") ||
            (immediate && onQuoteLine(draft, draft.trimEnd().length));
        const taken = takeInsert(draft, conversationId, underQuote);

        if (taken?.files.length > 0) {
            addFiles(taken.files);
        }

        if (!taken?.text) {
            return;
        }

        // Another tab changed the draft. Its quotes and pastes belong with its text, not with the old caret.
        if (stale) {
            keepPieces(blocks, conversationId, draft);
            setPastes(loadPastes(conversationId));
            setStrips(loadStrips(conversationId));
        }

        const placed =
            immediate && !stale && taken.mention
                ? placeMention(draft, box.current.selectionEnd, taken.mention, blocks)
                : null;

        setSearching(null);
        update(placed?.text ?? taken.text, placed?.at);
        requestAnimationFrame(() => {
            const element = box.current;

            if (!element || (placed && element.value !== placed.text)) {
                return;
            }

            if (placed) {
                // Focus scrolls the textarea to its caret. The new value initially puts it at the end.
                element.setSelectionRange(placed.at, placed.at);
                element.focus();
            } else {
                element.focus();
                element.setSelectionRange(element.value.length, element.value.length);
            }
        });
    }, [insert?.n, sending, conversationId]);
    // A passage Reply quoted goes into the box after what is there, as a piece, with the caret on the line under it; or,
    // in Separate, into a strip over the box, after the others. It waits while a send is on its way, and under PiP's
    // board, where this box does not show.
    const replying = store.state.replyQuotes;

    useEffect(() => {
        if (replying.length === 0 || sending) {
            return;
        }

        replying.forEach(dropQuote);

        if (quoteStyle === "separate") {
            const next = [...loadStrips(conversationId), ...replying.map((each) => each.text)];

            setStrips(next);
            saveStrips(conversationId, next);

            return;
        }

        let words = drafts.get(conversationId);
        let at = words.length;
        const added = [];

        for (const each of replying) {
            const quoted = insertQuote(words, each.text);

            words = quoted.text;
            at = quoted.at;
            added.push({ start: quoted.start, end: quoted.end, text: quoted.block });
        }

        // The pieces there move with the edit (`update`), and the new ones join them.
        setSearching(null);
        recall(words, at);
        keepPieces([...piecesNow.current, ...added], conversationId, words);
        requestAnimationFrame(() => {
            const element = box.current;

            // The new line under it comes into view, above the keyboard on a phone too.
            if (element) {
                element.scrollTop = element.scrollHeight;
            }
        });
    }, [replying, sending, conversationId]);
    useEffect(() => {
        const fit = () => fitBox(box.current);

        fit();
        addEventListener("resize", fit);
        // A theme's font wraps the text another way, once its stylesheets or the font itself have loaded.
        document.addEventListener("pocket:theme", fit);
        document.fonts?.addEventListener("loadingdone", fit);

        return () => {
            removeEventListener("resize", fit);
            document.removeEventListener("pocket:theme", fit);
            document.fonts?.removeEventListener("loadingdone", fit);
        };
    }, [boxText]);

    /** The quotes that are pieces, saved with the draft of `id` (this box's own by default), each still in `words`. */
    const keepPieces = (next, id = conversationId, words = drafts.get(id)) => {
        const kept = piecesIn(words, next);

        piecesNow.current = kept;
        setPieces(kept);
        savePieces(id, kept);
    };

    const update = (value, at = value.length) => {
        const before = drafts.get(conversationId);

        // Each piece moves with the edit, by where it was; one the edit changed is plain text from now on, and kept as it
        // was (`removed`), so that undo, which puts its words back there, makes it a piece again.
        if (piecesNow.current.length > 0) {
            const { kept, lost } = movedPieces(before, value, at, piecesNow.current);

            removed.current = [...removed.current, ...lost].slice(-20);
            keepPieces(kept, conversationId, value);
        }

        setText(value);
        setMarked(null);
        setCaret(at);
        drafts.set(conversationId, value);
        setPick(0);

        if (!value.startsWith("/") || value === "/") {
            setHideCommands(false);
        }

        if (value.startsWith("/")) {
            loadTemplates();
        }

        // A command is not a message to Pi: no "typing to Pi" for it.
        typing(value.trim() === "" || value.startsWith("/") ? null : "pi");
    };

    /**
     * The box's own change of its words (typing, dictation, history, a suggestion, a module's key): none while they are
     * on their way (`onItsWay`). What comes from elsewhere (`insertIntoComposer`, Edit on a queued message) goes in, once
     * they went or did not.
     */
    const edit = (value, at) => {
        if (onTheWay.has(conversationId)) {
            return;
        }

        // Changed words are a new message, also when typed again the same: not one sent again
        // after a lost answer.
        if (value !== text && keptRequest(conversationId)) {
            personStorage.set(requestKey(conversationId), null);
        }

        update(value, at);
    };

    // Ctrl+R: what was sent before that has the words in the box.
    const recalled = searching ? searchHistory(searchQuery, historyScope) : [];
    const chosenRecall = recalled[Math.min(pick, recalled.length - 1)];
    const suggestions = hideCommands || searching ? [] : suggestCommands(text);
    const chosen = suggestions[Math.min(pick, suggestions.length - 1)];
    const parsed = searching ? null : parseCommand(text);
    const template = parsed || searching ? null : parseTemplate(text);
    const unknownCommand =
        !parsed && !template && !searching && !hideCommands && templatesKnown()
            ? /^\/([\w:-]+)(?:\s|$)/.exec(text)?.[1]
            : undefined;
    const offTitle = unknownCommand && offFeature(unknownCommand);
    // `!command` runs in the session's folder and Pi sees it; `!!command`, only the people here.
    const shell =
        !searching && text.startsWith("!")
            ? { context: !text.startsWith("!!"), command: text.replace(/^!!?/, "").trim() }
            : null;
    // A file named in a quote is the passage's: only one in the person's own words goes along.
    const mentionsFiles =
        !searching && !shell && !parsed && MENTIONS_FILE.test(outsideQuotes(text));
    const pasted = !searching && PASTED.test(text);

    PASTED.lastIndex = 0;
    // The @path being typed at the caret, and the files that match it. Slash command names come first.
    // The quotes of the box that are pieces: drawn under its text, and each kept whole. An @ in one is the passage's.
    const quoted = searching ? [] : piecesIn(text, pieces);
    const inQuote = quoted.some((block) => caret > block.start && caret <= block.end);
    const typed =
        suggestions.length === 0 && !searching && !shell && !inQuote
            ? mentionAt(text, caret)
            : null;
    const mention = typed && typed.start !== hiddenMention ? typed : null;
    const found = mention ? suggestFiles(mention.query) : null;
    // Extensions' sources get only the words after this @, and not while ↑ shows an older message.
    const asked = mention && browsing === null && !sending ? mention.query : "";
    const sources = asked.trim() ? mentionSources() : [];
    const askKey =
        sources.length > 0
            ? JSON.stringify([conversationId, mention.start, asked, sources.map(({ id }) => id)])
            : "";
    const [answers, setAnswers] = useState({ key: "", rows: [] });

    useEffect(() => {
        if (askKey) {
            const stop = searchMentions(sources, asked, (rows) =>
                setAnswers({ key: askKey, rows }),
            );

            return () => {
                stop();
                setAnswers({ key: "", rows: [] });
            };
        }
    }, [askKey]);
    // Saved widgets come before files: at most 3, by name. Sources' rows go below both, once the files are listed.
    const matches = [
        ...(mention ? suggestWidgets(mention.query) : []),
        ...(found?.items ?? []),
        ...(answers.key === askKey && !found?.loading ? answers.rows : []),
    ];
    const heldRow = useRef(null);
    const fileAt = chosenIndex(matches, heldRow.current, pick);
    const chosenFile = matches[fileAt];
    const optionCount = recalled.length || suggestions.length || matches.length;
    const optionKind = searching
        ? "history"
        : suggestions.length
          ? "slash"
          : matches.length || found?.loading
            ? "file"
            : null;
    const chosenAt = optionKind === "file" ? fileAt : Math.min(pick, optionCount - 1);

    useLayoutEffect(() => {
        heldRow.current = chosenFile?.source ? chosenFile : null;

        if (heldRow.current && fileAt !== pick) {
            setPick(fileAt);
        }
    });

    // A new mention checks the folder's list again, in the background; a hidden one shows again once it is gone.
    useEffect(() => {
        if (mention) {
            loadFiles();

            if (widgetsAvailable()) {
                loadWidgets()?.catch(() => {});
            }
        }
    }, [mention?.start, conversationId]);
    useEffect(() => {
        if (!typed && hiddenMention !== null) {
            setHiddenMention(null);
        }
    }, [typed === null]);

    const focusEnd = () =>
        requestAnimationFrame(() => {
            const element = box.current;

            if (!element) {
                return;
            }

            element.focus();
            element.setSelectionRange(element.value.length, element.value.length);
        });

    /** Run a slash command. The text goes away once it worked; attached files stay for the next message. */
    const runCommand = async ({ command, arg }, sent) => {
        // Only an extension's command runs on the server, which finds a first run by its request id.
        const record = beginSend(
            conversationId,
            { text, files: [] },
            command.extension ? ["command", command.id, sent] : null,
        );

        if (!record) {
            return;
        }

        const ok = await attempt(async () => {
            await command.run(arg, record.requestId);

            return true;
        });

        endSend(conversationId, record, Boolean(ok));
    };

    /**
     * A picked file goes into the box in place of what was typed, with a space after it. A folder goes in with its "/",
     * and its own files show next.
     */
    const chooseFile = (item) => {
        const written =
            item.text ?? (item.widget ? widgetMention(item.widget) : mentionText(item.path));
        const rest = text.slice(mention.end);
        const space = item.dir || /^\s/.test(rest) ? "" : " ";
        const at = mention.start + written.length + (item.dir ? 0 : 1);

        edit(`${text.slice(0, mention.start)}${written}${space}${rest}`, at);
        requestAnimationFrame(() => {
            const element = box.current;

            if (!element) {
                return;
            }

            element.focus();
            element.setSelectionRange(at, at);
        });
    };

    /** A tapped suggestion: commands that take text, and prompt templates, fill the box; the others run at once unless `completeOnly`. */
    const choose = (command, { completeOnly = false } = {}) => {
        if (completeOnly || command.args || command.template) {
            const space = command.args || command.template ? " " : "";

            edit(`/${command.name}${space}`);
            focusEnd();
        } else if (strips.length > 0 || quoted.length > 0) {
            notify("info", "A quote cannot go with a command. Remove the quotes to run it.");
        } else {
            runCommand({ command, arg: "" }, `/${command.name}`);
        }
    };

    const forget = (list) => {
        for (const file of list) {
            if (file.preview) {
                URL.revokeObjectURL(file.preview);
            }
        }
    };

    // Something in the box: on a phone while Pi works, Send takes the mic's place (style.css).
    const filled = boxText.trim() !== "" || strips.length > 0 || files.length > 0;
    const uploading = files.some((file) => file.state === "uploading");
    const failed = files.find((file) => file.state === "failed");
    const fileList = useRef(null);

    // A short keyboard viewport can show just one row. Reveal a new file there,
    // or the first failed upload that prevents sending.
    const showFile = () => {
        const list = fileList.current;
        const chip = list?.querySelector(".chip.failed") ?? list?.lastElementChild;

        if (chip && list.scrollHeight > list.clientHeight) {
            // Scroll only the chips. Moving the pane here could hide the keyboard's text field.
            const row = chip.getBoundingClientRect();
            const view = list.getBoundingClientRect();

            list.scrollTop +=
                Math.min(0, row.top - view.top) + Math.max(0, row.bottom - view.bottom);
        }
    };

    useLayoutEffect(() => {
        if (
            (failed || files.at(-1)?.state === "uploading") &&
            !fileList.current?.contains(document.activeElement)
        ) {
            showFile();
        }
    }, [failed, files.length]);

    const canSend =
        store.state.me != null &&
        !sending &&
        !uploading &&
        (boxText.trim() !== "" || strips.length > 0 || files.some((file) => file.state === "done"));

    /** Take strip `index` away, or all of them. */
    const dropStrips = (index = null) => {
        const next = index === null ? [] : strips.filter((_, each) => each !== index);

        setStrips(next);
        saveStrips(conversationId, next);
    };

    /** What went out stays for ↑. */
    const sent = (full) => {
        if (full.length <= REMEMBER_CHARS) {
            remember(full, historyScope);
        }
    };

    /** Run `!command` in the session's folder. Its entry shows once it is done; until then, a row says it runs. */
    const runShell = async (full) => {
        const command = full.replace(/^!!?/, "").trim();

        if (command === "") {
            return notify("info", "Say which command to run, such as !git status.");
        }

        if (store.state.connection === "closed") {
            store.reconnectNow?.();
            notify("error", "You appear to be offline — reconnecting. Try again in a moment.");

            return;
        }

        const record = beginSend(conversationId, { text, files: [] }, ["shell", full]);

        if (!record) {
            return;
        }

        const started = await attempt(() =>
            actions.shell(command, !full.startsWith("!!"), record.requestId),
        );

        endSend(conversationId, record, Boolean(started));

        if (!started) {
            return;
        }

        store.set((state) => ({
            pendingShells: [
                ...state.pendingShells,
                { taskId: started.taskId, command, conversationId, at: Date.now() },
            ],
        }));
        sent(full);
    };

    // `other`: Ctrl/⌘+Enter, which sends the other way round (Steer and Queue swap; Interrupt stays).
    const send = async (other = false) => {
        if (!canSend) {
            return;
        }

        if (failed) {
            showFile();
            notify("error", `${failed.name} did not upload. Retry it or remove it first.`);

            return;
        }

        // While searching, the box holds the search words, not a message.
        if (searching) {
            if (chosenRecall !== undefined) {
                useRecall(chosenRecall);
            }

            return;
        }

        // A command runs or expands only as it is: a quote with it, in strips that go first or in its own text, would
        // stop it or become part of it (a "> …" line is a redirection to a shell). A piece an edit made plain text, its
        // words still where they were (`removed`), counts too: what put them back or joined its line may have lost it.
        const quoteIn = [...piecesNow.current, ...removed.current].some((piece) =>
            text.startsWith(piece.text, piece.start),
        );

        if (
            (strips.length > 0 || quoted.length > 0 || quoteIn) &&
            (parsed || shell || template || text.trimStart().startsWith("/skill:"))
        ) {
            return notify("info", "A quote cannot go with a command. Remove the quotes to run it.");
        }

        // An input method's edit can cut a placeholder that `pasteEdit` could not hold back.
        const broken = brokenPastes(text, pastes);

        if (broken.length > 0) {
            return notify(
                "error",
                `Pasted text #${broken[0]} lost part of its placeholder, so it would not go. Undo or remove it first.`,
            );
        }

        // What shows is what goes: words still coming would land in the emptied box.
        dictation.stop(true);
        // Each quote goes as a paragraph of its own, as written: a placeholder in one is the passage's words.
        const full = messageText(text, quoted, (words) => expandPastes(words, pastes));

        if (parsed) {
            if (full.length <= REMEMBER_CHARS) {
                remember(full, historyScope);
            }

            return runCommand(parseCommand(full) ?? parsed, full);
        }

        if (shell) {
            return runShell(full);
        }

        if (store.state.connection === "closed") {
            store.reconnectNow?.();
            notify("error", "You appear to be offline — reconnecting. Try again in a moment.");

            return;
        }

        const attachments = files
            .filter((file) => file.state === "done")
            .map((file) => file.attachment);
        const paths = attachments.map((attachment) => attachment.path);
        // The message is its quote strips, its words (its quotes in them), and files, which a reload keeps.
        const message = withQuotes(strips, full);
        const record = beginSend(conversationId, { text, strips, files: paths }, [
            "message",
            message,
            paths,
        ]);

        if (!record) {
            return;
        }

        if (attachments.length) {
            box.current
                ?.closest(".composer")
                ?.querySelectorAll(".chip-thumb[data-upload]")
                .forEach(rememberPreview);
        }

        const ok = await attempt(() =>
            actions
                .submit(
                    message,
                    attachments,
                    busy
                        ? other === true && sendMode !== "interrupt"
                            ? sendMode === "steer"
                                ? "followUp"
                                : "steer"
                            : sendMode
                        : "followUp",
                    inlineFiles && mentionsFiles,
                    record.requestId,
                )
                .catch((error) => {
                    if (error.message !== "Pick a model for this conversation first.") {
                        throw error;
                    }

                    // The person must choose: the message opens the list.
                    const pick = () => openSheet({ type: "model" });

                    notify("error", error.message, pick, "Choose model");
                }),
        );

        const editor = box.current?.closest(".composer-edit");

        if (ok && editor && !document.hidden) {
            setRelease({
                id: ok.submissionId,
                order: view.order,
                inbox: view.inbox,
                height: editor.getBoundingClientRect().height,
            });
        }

        // Files pasted while it went stay for the next message.
        endSend(conversationId, record, Boolean(ok));

        if (ok) {
            // Interrupting stops the run: do not let the next message stop one by habit.
            if (sendMode === "interrupt") {
                setSendMode("steer");
            }

            sent(full);

            if (!coarse) {
                box.current?.focus();
            }
        }
    };

    // Edit on a queued message: it comes back for this conversation, also when another shows by
    // then (another session, PiP's board), and waits there (`keepBack`).
    const editQueued = async (item) => {
        if (takingBack.has(item.id)) {
            return;
        }

        takingBack.add(item.id);
        const back = await attempt(() => actions.editQueued(item.id, conversationId));

        takingBack.delete(item.id);

        if (back) {
            keepBack(conversationId, back);
        }
    };

    // Edit on a held message: the same, for one a Stop held.
    const editHeld = async (item) => {
        if (takingBack.has(item.key)) {
            return;
        }

        takingBack.add(item.key);
        const back = await attempt(() => actions.editHeld(item.key, conversationId));

        takingBack.delete(item.key);

        if (back) {
            keepBack(conversationId, back);
        }
    };

    // Withdraw a queued message; for the user's own text message, offer a one-tap restore into the box.
    const withdrawQueued = async (item) => {
        const ownText =
            item.by === me?.id && !queuedReports(item)
                ? (item.text ?? "").replace(FROM, "").trim()
                : "";
        const ok = await attempt(() => actions.withdraw(item.id));

        if (ok && ownText !== "") {
            notify("info", "Withdrew queued message. Tap to put it back in the box.", () =>
                insertIntoComposer(ownText),
            );
        }
    };

    /** Put a message sent before into the box, to send again or change. */
    const recall = (value, at = value.length) => {
        edit(value, at);
        requestAnimationFrame(() => box.current?.setSelectionRange(at, at));
    };

    const openSearch = () => {
        if (onTheWay.has(conversationId)) {
            return;
        }

        const kept = browsing ?? { draft: text, pieces: piecesNow.current };

        setBrowsing(null);
        setSearching({
            query: "",
            draft: kept.draft,
            pieces: kept.pieces,
            replaced: browsing ? text : null,
        });
        setPick(0);
        requestAnimationFrame(() => box.current?.setSelectionRange(0, 0));
    };

    const closeSearch = () => {
        const kept = searching;

        setSearching(null);

        if (!kept) {
            return;
        }

        const at = kept.draft.length;

        setCaret(at);

        // If Ctrl+R opened while ↑-browsing, restore the original draft to the box, and to storage
        // only when no other tab changed the saved draft since.
        if (kept.replaced !== null) {
            setText(kept.draft);
            piecesNow.current = kept.pieces;
            setPieces(kept.pieces);

            if (drafts.get(conversationId) === kept.replaced) {
                drafts.set(conversationId, kept.draft);
                savePieces(conversationId, kept.pieces);
            }
        }

        requestAnimationFrame(() => box.current?.setSelectionRange(at, at));
    };

    const useRecall = (value) => {
        const kept = searching;
        const index = sentHistory(historyScope).lastIndexOf(value);

        setSearching(null);
        keepPieces([], conversationId, "");
        recall(value);

        if (kept) {
            setBrowsing({ index, draft: kept.draft, pieces: kept.pieces });
        }
    };

    /**
     * ↑ in an empty box, or a deliberate (non-repeat) press at caret 0, goes back through what was sent; once going
     * back, ↑ on the first line goes further and ↓ on the last line comes forward, then to the draft. Holding ↑ to
     * walk up a multi-line draft stops at caret 0 without wiping the draft.
     */
    const browseHistory = (event) => {
        const element = event.currentTarget;

        if (element.selectionStart !== element.selectionEnd) {
            return false;
        }

        const list = sentHistory(historyScope);

        if (event.key === "ArrowUp") {
            const starts =
                text === "" ||
                (element.selectionStart === 0 && !event.repeat) ||
                (browsing !== null && !text.slice(0, element.selectionStart).includes("\n"));

            if (!starts) {
                return false;
            }

            const index = (browsing?.index ?? list.length) - 1;

            if (index < 0) {
                return false;
            }

            // The draft keeps its quotes, pieces again when ↓ brings it back.
            setBrowsing({
                index,
                draft: browsing?.draft ?? text,
                pieces: browsing?.pieces ?? piecesNow.current,
            });
            recall(list[index]);

            return true;
        }

        if (browsing === null || text.slice(element.selectionEnd).includes("\n")) {
            return false;
        }

        const index = browsing.index + 1;

        if (index < list.length) {
            setBrowsing({ ...browsing, index });
            recall(list[index]);
        } else {
            setBrowsing(null);
            recall(browsing.draft);
            keepPieces(browsing.pieces);
        }

        return true;
    };

    const onKey = (event) => {
        // Some IMEs clear isComposing before the Enter that accepts the candidate.
        if (event.isComposing || event.keyCode === 229) {
            return;
        }

        // A quote marked by a first Backspace waits only for the second.
        if (event.key !== "Backspace" && !/^(Shift|Control|Alt|Meta)$/.test(event.key)) {
            setMarked(null);
        }

        // A module's key (`pocket.composerKey`) comes first: it may take any key, the box's own too.
        const keyed = keyBox(event.currentTarget, "session", (value, start, end) => {
            if (searching) {
                setSearching((current) => current && { ...current, query: value });
                setPick(0);
            } else {
                edit(value, start);
            }

            requestAnimationFrame(() => box.current?.setSelectionRange(start, end));
        });

        if (boxKey(event, keyed)) {
            event.preventDefault();

            return;
        }

        if (
            event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "r"
        ) {
            event.preventDefault();
            setPick(0);

            if (searching) {
                closeSearch();
            } else {
                openSearch();
            }

            return;
        }

        // While searching, these keys are the search's: with nothing found, Enter must not send the search words.
        if (searching) {
            const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

            if (move !== undefined) {
                event.preventDefault();

                if (recalled.length > 0) {
                    setPick(
                        (Math.min(pick, recalled.length - 1) + move + recalled.length) %
                            recalled.length,
                    );
                }

                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();
                closeSearch();

                return;
            }

            if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
                event.preventDefault();

                if (chosenRecall !== undefined) {
                    useRecall(chosenRecall);
                }

                return;
            }
        }

        // A source can still be searching when no files match. Escape must also dismiss its late answer.
        if (event.key === "Escape" && (matches.length > 0 || askKey)) {
            event.preventDefault();
            setHiddenMention(mention.start);

            return;
        }

        if (matches.length > 0) {
            const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

            if (move !== undefined) {
                event.preventDefault();
                heldRow.current = null;
                setPick((fileAt + move + matches.length) % matches.length);

                return;
            }

            // Tab completes; Enter completes too, unless the file's path is typed out already, which sends.
            const typedOut = !chosenFile.dir && mention.query === chosenFile.path;

            if (
                event.key === "Tab" ||
                (event.key === "Enter" && !event.shiftKey && !coarse && !typedOut)
            ) {
                event.preventDefault();
                chooseFile(chosenFile);

                return;
            }
        }

        if (suggestions.length > 0) {
            const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

            if (move !== undefined) {
                event.preventDefault();
                setPick(
                    (Math.min(pick, suggestions.length - 1) + move + suggestions.length) %
                        suggestions.length,
                );

                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();
                setHideCommands(true);

                return;
            }

            // Tab always completes into the box without executing; Enter executes unless still completing.
            if (event.key === "Tab") {
                event.preventDefault();
                choose(chosen, { completeOnly: true });

                return;
            }

            const typedOut = parsed && text.trim() === `/${chosen.name}`;

            if (event.key === "Enter" && !event.shiftKey && !coarse && !typedOut) {
                event.preventDefault();
                choose(chosen);

                return;
            }
        }

        if (
            (event.key === "ArrowUp" || event.key === "ArrowDown") &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
        ) {
            if (browseHistory(event)) {
                event.preventDefault();
            }

            return;
        }

        const chord = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;

        if (event.key === "Enter" && (chord || (!event.shiftKey && !coarse))) {
            event.preventDefault();
            send(chord);
        }
    };

    const upload = (key, file) => {
        actions.upload(file).then(
            (attachment) =>
                setFiles((current) =>
                    current.map((each) =>
                        each.key === key
                            ? {
                                  ...each,
                                  state: "done",
                                  attachment,
                                  file: undefined,
                                  error: undefined,
                              }
                            : each,
                    ),
                ),
            (error) => {
                notify("error", `Could not upload ${file.name}: ${error.message}`);
                setFiles((current) =>
                    current.map((each) =>
                        each.key === key
                            ? { ...each, state: "failed", error: error.message }
                            : each,
                    ),
                );
            },
        );
    };

    const retry = (chip) => {
        setFiles((current) =>
            current.map((each) =>
                each.key === chip.key ? { ...each, state: "uploading", error: undefined } : each,
            ),
        );
        upload(chip.key, chip.file);
    };

    const addFiles = (list) => {
        for (const file of list) {
            const key = uid();
            const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;

            setFiles((current) => [
                ...current,
                { key, name: file.name, size: file.size, state: "uploading", preview, file },
            ]);
            upload(key, file);
        }
    };

    const onPaste = (event) => {
        const pastedFiles = [...(event.clipboardData?.files ?? [])];

        if (pastedFiles.length > 0) {
            event.preventDefault();
            addFiles(pastedFiles);

            return;
        }

        // A long paste goes in as a placeholder, so the box stays readable; the message goes out with the text.
        const value = event.clipboardData?.getData("text/plain") ?? "";
        const lines = value.replace(/\n$/, "").split("\n").length;

        if (sending || searching || (lines <= PASTE_LINES && value.length <= PASTE_CHARS)) {
            return;
        }

        event.preventDefault();
        const n = Math.max(0, ...Object.keys(pastes).map(Number)) + 1;
        const label = pasteLabel(n, value);
        const next = { ...pastes, [n]: value };

        const element = event.currentTarget;
        const outside = outsidePastes(text, element.selectionStart, element.selectionEnd);
        // Like any edit, it does not write inside a quote: it goes on the line under it.
        const place = writeAt(text, outside.start, outside.end, label);

        if (!place) {
            return;
        }

        setPastes(next);
        savePastes(conversationId, next);
        rewrite(
            `${place.text.slice(0, place.start)}${label}${place.text.slice(place.end)}`,
            place.start + label.length,
        );
        tellRemoved(outside.removed);
    };

    const tellRemoved = (tokens) => {
        if (tokens.length > 0) {
            notify(
                "info",
                `Pasted text #${tokens[0].n} taken out of the message. Undo (${APPLE ? "⌘" : "Ctrl+"}Z) puts it back.`,
            );
        }
    };

    const outsidePastes = (value, start, end) => {
        const tokens = pasteTokens(value, pastes);

        if (start === end) {
            const inside = tokens.find((token) => start > token.start && start < token.end);

            return inside
                ? { start: inside.end, end: inside.end, removed: [] }
                : { start, end, removed: [] };
        }

        const touched = tokens.filter((token) => token.start < end && token.end > start);

        return {
            start: Math.min(start, ...touched.map((token) => token.start)),
            end: Math.max(end, ...touched.map((token) => token.end)),
            removed: touched,
        };
    };

    const pasteEdit = (event) => {
        const element = event.currentTarget;
        const type = event.inputType ?? "";
        const deleting = type.startsWith("delete");
        let start = element.selectionStart;
        let end = element.selectionEnd;

        if (!event.cancelable || !(deleting || type.startsWith("insert"))) {
            return false;
        }

        // A word delete takes the spaces at the caret and at least one character past them.
        if (deleting && start === end) {
            const word = type.startsWith("deleteWord");

            if (type.endsWith("Backward")) {
                start -= word ? /\s*$/.exec(element.value.slice(0, start))[0].length : 0;
                start = Math.max(0, start - 1);
            } else {
                end += (word ? /^\s*/.exec(element.value.slice(end))[0].length : 0) + 1;
            }
        }

        const outside = outsidePastes(element.value, start, end);

        if (outside.start === start && outside.end === end && outside.removed.length === 0) {
            return false;
        }

        event.preventDefault();
        const put = deleting
            ? ""
            : /^insert(LineBreak|Paragraph)$/.test(type)
              ? "\n"
              : (event.data ?? event.dataTransfer?.getData("text/plain") ?? "");

        rewrite(
            `${element.value.slice(0, outside.start)}${put}${element.value.slice(outside.end)}`,
            outside.start + put.length,
        );
        tellRemoved(outside.removed);

        return true;
    };

    /**
     * Change the box's text to `value`, the caret at `at`, as an edit of its own: through the browser's editing while the
     * box has the focus, so that undo takes it back like typing; set directly otherwise. Our own edit skips `quoteStep`.
     */
    const rewrite = (value, at) => {
        const element = box.current;

        if (element && document.activeElement === element) {
            const change = changedRange(element.value, value, at);

            element.setSelectionRange(change.from, change.to);
            rewriting.current = true;

            try {
                const done =
                    change.insert === ""
                        ? change.from === change.to || document.execCommand("delete")
                        : document.execCommand("insertText", false, change.insert);

                if (done && element.value === value) {
                    element.setSelectionRange(at, at);
                    // Its input event may come only after this edit's own ends: the box's state follows now, so a
                    // render meanwhile does not put the old text back.
                    edit(value, at);

                    return;
                }
            } finally {
                rewriting.current = false;
            }
        }

        recall(value, at);
    };

    /** Take quotes `blocks` out of the box, each with its line; undo puts them back, pieces again (`update`). */
    const removeQuotes = (blocks) => {
        let words = text;
        let at = text.length;

        for (const block of [...blocks].sort((a, b) => b.start - a.start)) {
            ({ text: words, at } = withoutQuote(words, block));
        }

        // Through the box's own editing, so that undo has it: with the focus, unless that brings up a phone's keyboard.
        if (!coarse) {
            box.current?.focus();
        }

        rewrite(words, blocks.length === 1 ? at : words.length);
    };

    /**
     * Undo or redo in the box (`input` of a `history` type) brought back text: a piece it took out, where it was, is one
     * again, and the caret goes to the end of what came back rather than selecting it (a key would type over it).
     */
    const afterHistory = (element) => {
        const back = [];

        for (const piece of removed.current) {
            if (
                isPiece(element.value, piece) &&
                ![...piecesNow.current, ...back].some((each) => each.start === piece.start)
            ) {
                back.push(piece);
            }
        }

        if (back.length > 0) {
            keepPieces([...piecesNow.current, ...back], conversationId, element.value);
        }

        if (element.selectionStart !== element.selectionEnd) {
            const end = element.selectionEnd;

            element.setSelectionRange(end, end);
            setCaret(end);
        }
    };

    /** Where text written over `start`..`end` of `value` goes so that no quote changes: there, under a quote, or nowhere. */
    const writeAt = (value, start, end, written) => {
        const step = quoteStep(
            value,
            piecesIn(value, piecesNow.current),
            start,
            end,
            "insertFromPaste",
            written,
            null,
        );

        if (!step) {
            return { text: value, start, end };
        }

        if (!step.under) {
            return null;
        }

        const under = lineUnder(value, step.under);

        return { text: under.text, start: under.at, end: under.at };
    };

    /** An edit about to change the box (`beforeinput`): what it does to a quote, as `quoteStep` says. */
    const onBeforeInput = (event) => {
        if (searching || rewriting.current || pasteEdit(event)) {
            return;
        }

        const element = event.currentTarget;
        const value = element.value;
        const step = quoteStep(
            value,
            piecesIn(value, piecesNow.current),
            element.selectionStart,
            element.selectionEnd,
            event.inputType,
            event.data,
            marked,
        );

        // One the browser makes anyway (a phone keyboard's): doing ours too would edit twice. The quote it changes is
        // plain text from then on (`update`), its words all kept.
        if (!step || !event.cancelable || onTheWay.has(conversationId)) {
            return;
        }

        event.preventDefault();

        if (step.mark !== undefined) {
            setMarked(step.mark);
        } else if (step.remove) {
            removeQuotes([step.remove]);
        } else if (step.open !== undefined) {
            rewrite(`${value.slice(0, step.open)}\n${value.slice(step.open)}`, step.open);
        } else if (step.under) {
            // What was written into the quote (typed, pasted, dropped, a keyboard's correction) goes on the line under it
            // instead, so nothing is lost. A new line there only moves the caret under it.
            const under = lineUnder(value, step.under);
            const written = /^insert(LineBreak|Paragraph)$/.test(event.inputType)
                ? ""
                : (event.data ?? event.dataTransfer?.getData("text/plain") ?? "");

            rewrite(
                `${under.text.slice(0, under.at)}${written}${under.text.slice(under.at)}`,
                under.at + written.length,
            );
        }
    };

    const placeholder = dictation.listening
        ? "Listening…"
        : busy
          ? sendMode === "steer"
              ? "Steer the current run…"
              : sendMode === "interrupt"
                ? "Stop the run and send this now…"
                : "Queue a message for after this run…"
          : "Ask Pi anything…";
    const inbox = view.inbox ?? [];
    const released = release && !filled;
    const reserve = released && release.order === view.order && release.inbox === view.inbox;
    const { me, users } = store.state;
    const queuedBy = (item) =>
        item.by === undefined
            ? ""
            : item.by === me?.id
              ? " · you"
              : ` · ${users.find((user) => user.id === item.by)?.name ?? "someone"}`;

    useDock(dock);
    const unavailable = view.workspaceUnavailable ?? null;
    const releasedWorktree = worktreeReleasedOf(conversationId);
    // View only now, unavailable workspace, released worktree, or someone else took the wheel: the box goes, and dictation with it.
    const writes =
        unavailable === null &&
        releasedWorktree === null &&
        (!collab() || (canSteer() && !(view.turns?.on && view.turns.driver !== me?.id)));

    useEffect(() => {
        if (!writes) {
            dictation.stop(true);
        }
    }, [writes]);

    if (unavailable !== null) {
        const archived =
            store.state.sessions.find((session) => session.id === conversationId)?.archived ===
            true;

        return html`<footer class="composer-wrap" data-part="composer">
            <div class="dock" data-part="dock" ref=${dock}>
                <${TypingLine} where="pi" />
                <${TeamBar} />
            </div>
            <${ParentSessionButton} />
            <div class="view-only workspace-unavailable" data-part="workspace-unavailable">
                <span><strong>Read-only.</strong> ${unavailable}</span>
                ${
                    !archived &&
                    canSteer() &&
                    html`<button
                        class="button small"
                        onClick=${() =>
                            attempt(() =>
                                actions.updateSession(conversationId, { archived: true }),
                            )}
                    >
                        Archive session
                    </button>`
                }
            </div>
            <${StatusLine} />
        </footer>`;
    }

    if (releasedWorktree !== null) {
        return html`<footer class="composer-wrap" data-part="composer">
            <div class="dock" data-part="dock" ref=${dock}>
                <${TypingLine} where="pi" />
                <${TeamBar} />
            </div>
            <${ParentSessionButton} />
            <div
                class="view-only worktree-released-bar"
                role="status"
                data-part="worktree-released"
            >
                <span>
                    <strong>Read-only · Worktree released.</strong> Branch <span class="mono">${releasedWorktree.branch}</span> and this conversation stay in history. Start a new session or worker to continue.
                </span>
                ${
                    collab() &&
                    !canSteer() &&
                    html`<button class="button small" onClick=${() => openSheet({ type: "chat" })}>
                        <${Icon} name="chat" size=${15} /> Chat
                    </button>`
                }
            </div>
            <${ReleasedDraft} conversationId=${conversationId} />
            <${StatusLine} />
        </footer>`;
    }

    if (collab() && !canSteer()) {
        return html`<footer class="composer-wrap" data-part="composer">
            <div class="dock" data-part="dock" ref=${dock}>
                <${TypingLine} where="pi" />
                ${
                    inbox.length > 0 &&
                    html`<div class="queue-count">
                        ${inbox.length} ${inbox.length === 1 ? "message" : "messages"} waiting for Pi
                    </div>`
                }
                <${PlanBar} blocked=${true} />
                <${FolderWaitBar} />
                <${GoalBar} />
                <${WatchBar} />
                <${TeamBar} />
            </div>
            <${ParentSessionButton} />
            <div class="view-only">
                <span>
                    <strong>View only.</strong> You can read along and chat here.
                </span>
                <button class="button small" onClick=${() => openSheet({ type: "chat" })}>
                    <${Icon} name="chat" size=${15} /> Chat
                </button>
            </div>
            <${StatusLine} />
        </footer>`;
    }

    const turns = view.turns;
    const blocked = collab() && turns?.on && turns.driver !== me?.id;
    const level =
        agent?.thinkingLevel && agent.thinkingLevel !== "off" && agent.reasoning
            ? agent.thinkingLevel
            : null;

    // A view action may outlive this draw. Check the live session and writer before reaching the field. Inserting
    // adds words after the selection, never deletes it, and respects both quote pieces and long-paste placeholders.
    const writable = () => {
        const now = store.state;
        const current = now.view;

        return (
            now.conversationId === conversationId &&
            current.conversation?.id === conversationId &&
            !now.missing &&
            me &&
            now.me?.id === me.id &&
            canSteer() &&
            (!current.turns?.on || current.turns.driver === now.me?.id) &&
            current.workspaceUnavailable == null &&
            worktreeReleasedOf(conversationId) === null &&
            box.current?.isConnected
        );
    };

    const viewActions = {
        focus() {
            if (writable()) {
                box.current.focus({ preventScroll: true });
            }
        },
        chooseModel() {
            if (writable()) {
                openSheet({ type: "model" });
            }
        },
        insert(words) {
            const element = box.current;

            if (
                typeof words !== "string" ||
                !words ||
                !writable() ||
                searchingNow.current ||
                onTheWay.has(conversationId) ||
                drafts.get(conversationId) !== element.value
            ) {
                return;
            }

            const end = element.selectionEnd;
            const { start } = outsidePastes(element.value, end, end);
            const point = writeAt(element.value, start, start, words);

            if (point) {
                const value =
                    point.text.slice(0, point.start) + words + point.text.slice(point.end);

                setBrowsing(null);
                element.focus({ preventScroll: true });
                rewrite(value, point.start + words.length);
            }
        },
    };
    const mod = APPLE ? "⌘" : "Ctrl+";
    const sendLabel = sending
        ? "Sending"
        : shell
          ? shell.context
              ? "Run in the folder"
              : "Run in the folder, hidden from Pi"
          : !busy
            ? "Send"
            : sendMode === "interrupt"
              ? "Interrupt and send"
              : sendMode === "followUp"
                ? "Send to queue"
                : "Send to steer";
    const sendTitle =
        coarse || sending
            ? sendLabel
            : !busy || shell || sendMode === "interrupt"
              ? `${sendLabel} (Enter)`
              : sendMode === "followUp"
                ? `Queue (Enter · ${mod}Enter to steer)`
                : `Steer (Enter · ${mod}Enter to queue)`;

    return html`<footer class="composer-wrap" data-part="composer">
        <div class="dock" data-part="dock" ref=${dock}>
            <${TypingLine} where="pi" />
            <${HeldBar} blocked=${blocked} onEdit=${editHeld} />
            ${
                // How many wait: shown when the queue does not show them all (`dock.js`).
                inbox.length > 0 &&
                html`<div class="inbox-count">
                    ${inbox.length} ${inbox.length === 1 ? "message" : "messages"} waiting for Pi
                </div>`
            }
            ${
                inbox.length > 0 &&
                html`<div class="inbox">
                    ${inbox.map((item) => {
                        const mine =
                            item.by !== undefined &&
                            item.by === me?.id &&
                            canSteer() &&
                            !blocked &&
                            (item.mode === "steer" || item.mode === "followUp");

                        return html`<div
                            class=${`queued ${release?.id === item.id ? "received" : ""}`}
                            key=${item.id}
                        >
                            <span class="queued-mode">
                                ${queuedMode(item)}
                                <span class="muted">${queuedBy(item)}</span>
                            </span>
                            <button
                                class=${`queued-text ${reading === item.id ? "open" : ""}`}
                                aria-expanded=${reading === item.id}
                                onClick=${() => setReading(reading === item.id ? null : item.id)}
                            >
                                <span class="queued-words">${queuedText(item)}</span>
                                ${
                                    mine &&
                                    html`<${Icon}
                                        name="chevron"
                                        size=${12}
                                        class=${`queued-chev ${reading === item.id ? "open" : ""}`}
                                    />`
                                }
                            </button>
                            ${
                                mine &&
                                reading !== item.id &&
                                html`<button
                                    class="link small queued-edit"
                                    title="Take it back into the message box to change it"
                                    onClick=${() => editQueued(item)}
                                >
                                    Edit
                                </button>`
                            }
                            ${
                                canSteer() &&
                                (!blocked || item.by === me?.id) &&
                                html`<button
                                    class="icon-button small queued-remove"
                                    aria-label=${queuedReports(item) ? "Discard these reports" : "Withdraw"}
                                    title=${queuedReports(item) ? "Discard these reports: Pi will not get them" : "Withdraw"}
                                    onClick=${() => void withdrawQueued(item)}
                                >
                                    <${Icon} name="close" size=${13} />
                                </button>`
                            }
                            ${
                                // Tapped open, one's own message: move it, or send it now. Only its sender can.
                                reading === item.id &&
                                mine &&
                                html`<div class="queued-actions">
                                    <button
                                        class="button small"
                                        title="Take it back into the message box to change it"
                                        onClick=${() => editQueued(item)}
                                    >
                                        Edit
                                    </button>
                                    <button
                                        class="button small"
                                        title=${modeHint(item.mode === "steer" ? "followUp" : "steer")}
                                        onClick=${() =>
                                            attempt(() =>
                                                actions.move(
                                                    item.id,
                                                    item.mode === "steer" ? "followUp" : "steer",
                                                ),
                                            )}
                                    >
                                        ${item.mode === "steer" ? "Move to queue" : "Steer now"}
                                    </button>
                                    <button
                                        class=${`button small ${interrupting === item.id ? "danger" : ""}`}
                                        title=${
                                            interrupting === item.id
                                                ? "Tap again to stop the run and send now."
                                                : QUEUED_INTERRUPT_HINT
                                        }
                                        onClick=${() => {
                                            if (CONFIRM_INTERRUPT && interrupting !== item.id) {
                                                setInterrupting(item.id);

                                                return;
                                            }

                                            // A third quick tap must not send it again.
                                            setInterrupting(null);
                                            void attempt(() => actions.move(item.id, "interrupt"));
                                        }}
                                    >
                                        ${interrupting === item.id ? "Interrupt now?" : "Interrupt now"}
                                    </button>
                                </div>`
                            }
                        </div>`;
                    })}
                </div>`
            }
            ${collab() && html`<${DriverBar} />`}
            <${PlanBar} blocked=${blocked} />
            <${FolderWaitBar} />
            <${GoalBar} />
            <${WatchBar} />
            <${TeamBar} />
            <${TrustBar} />
        </div>
        <${ParentSessionButton} />
        ${
            blocked
                ? html`${
                      busy &&
                      html`<div class="composer-row stop-only">
                          <span class="muted small grow">Pi is working…</span>
                          <${StopButton} />
                      </div>`
                  }`
                : html`<div
                    class=${`composer-edit ${released ? "released" : ""}`}
                    style=${reserve ? { height: `${release.height}px` } : undefined}
                >
                <${Options}
                    kind=${optionKind}
                    pick=${chosenAt}
                    count=${optionCount}
                    onCancel=${() => {
                        if (optionKind === "slash") {
                            setHideCommands(true);
                        } else if (optionKind === "file") {
                            setHiddenMention(mention.start);
                        }
                    }}
                >
                    ${
                        optionKind === "history" &&
                        html`
                          <div class="file-note">
                              ${
                                  searchQuery.trim()
                                      ? `History · “${searchQuery.trim()}” · Enter to use · Esc for your draft`
                                      : "History · type to search · Esc for your draft"
                              }
                          </div>
                          ${recalled.map(
                              (each, index) => html`<button
                                  id=${`composer-option-${index}`}
                                  class=${`command ${each === chosenRecall ? "on" : ""}`}
                                  role="option"
                                  aria-selected=${each === chosenRecall}
                                  onMouseDown=${(event) => event.preventDefault()}
                                  onClick=${() => useRecall(each)}
                              >
                                  <span class="command-description history-text">
                                      <${Marked}
                                          text=${each.replace(/\s+/g, " ")}
                                          hits=${wordHits(each.replace(/\s+/g, " "), searchQuery)}
                                      />
                                  </span>
                              </button>`,
                          )}
                          ${
                              recalled.length === 0 &&
                              html`<div class="file-note">
                                  No matching messages from this browser.
                              </div>`
                          }
                    `
                    }
                    ${
                        optionKind === "file" &&
                        html`
                        ${matches.map(
                            (item, index) => html`<button
                                key=${item.path}
                                id=${`composer-option-${index}`}
                                class=${`command file-option ${item === chosenFile ? "on" : ""}`}
                                data-widget=${item.widget?.id}
                                title=${item.title}
                                role="option"
                                aria-selected=${item === chosenFile}
                                onMouseDown=${(event) => event.preventDefault()}
                                onClick=${() => chooseFile(item)}
                            >
                                <${Icon}
                                    name=${item.widget ? "widget" : item.dir ? "folder" : "file"}
                                    path=${item.iconPath}
                                    size=${14}
                                    class="file-icon"
                                />
                                <span class="file-name">
                                    <${Marked} text=${item.name} hits=${item.nameHits} />
                                    ${item.dir ? "/" : ""}
                                </span>
                                <span class="command-description">
                                    <${Marked} text=${item.parent} hits=${item.parentHits} />
                                </span>
                            </button>`,
                        )}
                        ${matches.length === 0 && html`<div class="file-note">Finding files…</div>`}
                        ${
                            found.truncated &&
                            html`<div class="file-note">
                                Large folder — incomplete list, favoring files nearer the project root.
                            </div>`
                        }
                    `
                    }
                    ${
                        optionKind === "slash" &&
                        html`
                        ${suggestions.map(
                            (command, index) => html`<button
                                id=${`composer-option-${index}`}
                                class=${`command ${command === chosen ? "on" : ""}`}
                                role="option"
                                aria-selected=${command === chosen}
                                onMouseDown=${(event) => event.preventDefault()}
                                onClick=${() => choose(command)}
                            >
                                <span class="command-name">/${command.name}</span>
                                ${
                                    command.args &&
                                    html`<span class="command-args">${command.args}</span>`
                                }
                                <span class="command-description">${command.description}</span>
                            </button>`,
                        )}
                    `
                    }
                <//>
                ${
                    browsing !== null &&
                    !searching &&
                    html`<div class="command-hint history-hint" data-part="history-hint">
                        <span class="muted">History · ↓</span>
                        ${" "}
                        <button
                            type="button"
                            class="link small"
                            onMouseDown=${(event) => event.preventDefault()}
                            onClick=${() => {
                                const { draft, pieces: saved } = browsing;

                                setBrowsing(null);
                                recall(draft);
                                keepPieces(saved);
                            }}
                        >
                            Back to draft
                        </button>
                    </div>`
                }
                ${
                    shell &&
                    html`<div class="command-hint">
                        <span class="command-name">${shell.context ? "!" : "!!"}</span> <span class="muted">· runs in folder · ${shell.context ? "Pi sees output (!! hides from Pi)" : "hidden from Pi"}</span>
                    </div>`
                }
                ${
                    dictation.listening &&
                    html`<div class="command-hint wraps muted dictation-hint" role="status">
                        <span class="listening-dot" aria-hidden="true"></span>
                        Listening. The last words can still change. The mic stops it.
                    </div>`
                }
                ${
                    pasted &&
                    !shell &&
                    html`<div class="command-hint muted">
                        Pasted text goes out in full where its placeholder is.
                    </div>`
                }
                ${
                    mentionsFiles &&
                    !mention &&
                    !searching &&
                    html`<div class="command-hint wraps">
                        <span class="muted">
                            ${inlineFiles ? "Mentioned files go with the message." : "Pi reads the files you mention."}
                        </span>
                        ${" "}
                        <button
                            class="link small"
                            onMouseDown=${(event) => event.preventDefault()}
                            onClick=${() => {
                                localStorage.setItem(INLINE_KEY, inlineFiles ? "0" : "1");
                                setInlineFiles(!inlineFiles);
                            }}
                        >
                            ${inlineFiles ? "Let Pi read them" : "Send them along"}
                        </button>
                    </div>`
                }
                ${
                    mention &&
                    matches.length === 0 &&
                    !found.loading &&
                    html`<div class="command-hint wraps muted" role="status">
                        ${
                            mention.query
                                ? `No file matches “${mention.query}”: the @ goes as typed.`
                                : "No files here: the @ goes as typed."
                        }
                    </div>`
                }
                ${
                    suggestions.length === 0 &&
                    parsed &&
                    html`<div class="command-hint">
                        <span class="command-name">/${parsed.command.name}</span>
                        ${
                            parsed.command.args &&
                            html` <span class="command-args">${parsed.command.args}</span>`
                        } <span class="muted">· ${parsed.command.description} · not sent to Pi</span>
                    </div>`
                }
                ${
                    suggestions.length === 0 &&
                    unknownCommand &&
                    html`<div class="command-hint wraps muted" role="status">
                        ${
                            offTitle
                                ? `${offTitle} is off, so /${unknownCommand} goes to Pi as words. ${
                                      store.state.me?.role === "owner"
                                          ? "Turn it on in Tools → Extensions."
                                          : "The owner can turn it on."
                                  }`
                                : `No command /${unknownCommand}: it goes to Pi as words.`
                        }
                    </div>`
                }
                ${
                    suggestions.length === 0 &&
                    template &&
                    html`<div class="command-hint">
                        <span class="command-name">/${template.name}</span>
                        ${
                            template.args &&
                            html` <span class="command-args">${template.args}</span>`
                        } <span class="muted">· ${template.skill ? "skill" : "prompt template"}</span>
                    </div>`
                }
                <${ComposerLayout}
                    class=${`composer ${busy ? "busy" : ""} ${filled ? "filled" : ""} ${sending ? "sending" : ""} ${quoted.length > 0 ? "quoting" : ""} ${resting && boxText === "" && !filled && !busy && !dictation.listening ? "resting" : ""}`}
                    data-quote-style=${quoteStyle === "separate" ? undefined : quoteStyle}
                    data-part="message-box"
                    aria-busy=${sending ? "true" : undefined}
                    onFocusIn=${(event) => {
                        clearTimeout(rest.current);

                        // Not for a button, which would move from under the tap.
                        if (event.target === box.current) {
                            setResting(false);
                        }
                    }}
                    onFocusOut=${() => {
                        // Nor may the box move what the tap that leaves it lands on.
                        clearTimeout(rest.current);
                        rest.current = setTimeout(() => setResting(true), 300);
                    }}
                    onClick=${(event) => {
                        // The box is one target: a tap on its edge, around the files sent along, between its buttons,
                        // or on Send with nothing to send (a disabled button takes no taps), goes to the text.
                        if (
                            event.target === event.currentTarget ||
                            event.target.classList.contains("composer-row") ||
                            event.target.classList.contains("files")
                        ) {
                            box.current?.focus();
                        }
                    }}
                    onDragOver=${(event) => event.preventDefault()}
                    onDrop=${(event) => {
                        event.preventDefault();
                        addFiles([...(event.dataTransfer?.files ?? [])]);
                    }}
                    actions=${viewActions}
                    sending=${sending}
                    context=${{ picker, agent, level, view, dictation, busy, filled }}
                    fits=${`${busy}|${filled}|${dictation.listening}|${sendMode}|${shortModel(agent)}|${level}|${agent?.available}`}
                    delivery=${(narrow) => html`<input
                            ref=${picker}
                            type="file"
                            multiple
                            hidden
                            onChange=${(event) => {
                                addFiles([...event.currentTarget.files]);
                                event.currentTarget.value = "";
                            }}
                        />
                        <span class="grow"></span>
                        ${busy && html`<${ModeSwitch} mode=${sendMode} onPick=${setSendMode} />`}
                        ${busy && html`<${ModePick} mode=${sendMode} onPick=${setSendMode} />`}
                        ${busy && !narrow && html`<${StopButton} />`}
                        <${MicButton}
                            dictation=${dictation}
                            class="composer-mic"
                            part="composer-button"
                            disabled=${sending}
                        />
                        <button
                            class=${`send-button ${canSend ? "ready" : ""} ${busy && sendMode === "interrupt" ? "interrupt" : ""} ${shell ? "run" : ""}`}
                            data-part="send-button"
                            data-state=${canSend ? "ready" : undefined}
                            aria-label=${sendLabel}
                            title=${sendTitle}
                            disabled=${!canSend}
                            onClick=${send}
                        >
                            <${Icon}
                                key=${shell ? "terminal" : "send"}
                                name=${shell ? "terminal" : "send"}
                                size=${16}
                                stroke=${shell ? 2.2 : 2.4}
                            />
                            ${sending && html`<${Spinner} />`}
                        </button>
                        ${busy && narrow && html`<${StopButton} />`}`}
                >
                    ${
                        files.length > 0 &&
                        html`<div
                            class="files"
                            ref=${fileList}
                            data-no-swipe
                            aria-busy=${uploading}
                            onClickCapture=${(event) => {
                                // Retry and Remove can detach the focused button before the click bubbles.
                                if (
                                    event.detail === 0 &&
                                    event.currentTarget.contains(document.activeElement)
                                ) {
                                    box.current?.focus({ preventScroll: true });
                                }
                            }}
                        >
                            ${files.map(
                                (file) => html`<span
                                    key=${file.key}
                                    class=${`chip ${file.preview ? "with-thumb" : ""} ${file.state === "failed" ? "failed" : ""}`}
                                    title=${file.state === "failed" ? `${file.name} did not upload: ${file.error}` : file.state === "uploading" ? `Uploading ${file.name}…` : undefined}
                                >
                                    ${
                                        file.preview &&
                                        html`<img
                                            class="chip-thumb"
                                            data-upload=${file.attachment?.path}
                                            src=${file.preview}
                                            alt=""
                                            onError=${() => {
                                                // A browser that cannot decode the photo (HEIC in Chromium)
                                                // shows the file's chip instead of a broken image.
                                                URL.revokeObjectURL(file.preview);
                                                setFiles((current) =>
                                                    current.map((each) =>
                                                        each.key === file.key
                                                            ? { ...each, preview: null }
                                                            : each,
                                                    ),
                                                );
                                            }}
                                        />`
                                    }
                                    ${!file.preview && html`<${Icon} name="clip" size=${13} />`}
                                    <span class="chip-name" title=${file.name}>${file.name}</span>
                                    ${
                                        file.state === "failed"
                                            ? html`<span class="chip-failed">Failed</span>
                                                  <button
                                                      type="button"
                                                      class="link small chip-retry"
                                                      aria-label=${`Retry ${file.name}`}
                                                      onClick=${() => retry(file)}
                                                  >
                                                      Retry
                                                  </button>`
                                            : html`<span class="chip-size muted">
                                                  <span aria-hidden=${file.state === "uploading"}>${formatBytes(file.size)}</span>
                                                  ${file.state === "uploading" && html`<${Spinner} label="Uploading" />`}
                                              </span>`
                                    }
                                    <button
                                        class="icon-button small"
                                        aria-label=${`Remove ${file.name}`}
                                        disabled=${onItsWay(going?.files, file.attachment?.path)}
                                        onClick=${() => {
                                            forget([file]);
                                            setFiles((current) =>
                                                current.filter((each) => each.key !== file.key),
                                            );
                                        }}
                                    >
                                        <${Icon} name="close" size=${12} />
                                    </button>
                                </span>`,
                            )}
                        </div>`
                    }
                    ${
                        strips.length > 0 &&
                        html`<div class="quote-strips" data-no-swipe>
                            ${strips.map(
                                (strip, index) =>
                                    html`<div class="quote-strip" data-part="quote-strip">
                                        <${Icon} name="reply" size=${13} />
                                        <span class="quote-strip-text">${strip}</span>
                                        <button
                                            type="button"
                                            class="icon-button small"
                                            aria-label="Remove the quote"
                                            disabled=${sending}
                                            onClick=${() => dropStrips(index)}
                                        >
                                            <${Icon} name="close" size=${12} />
                                        </button>
                                    </div>`,
                            )}
                            ${
                                strips.length > 1 &&
                                html`<button
                                    type="button"
                                    class="link quote-strips-clear"
                                    disabled=${sending}
                                    onClick=${() => dropStrips()}
                                >
                                    Clear quotes
                                </button>`
                            }
                        </div>`
                    }
                    ${
                        quoted.length > 0 &&
                        html`<div class="quote-count" data-part="quote-count">
                            <${Icon} name="reply" size=${13} />
                            <span>
                                <strong>${quoted.length}</strong>
                                ${quoted.length === 1 ? " quote" : " quotes"}
                            </span>
                            <span class="grow"></span>
                            <button
                                type="button"
                                class="link"
                                disabled=${sending}
                                onPointerDown=${(event) => event.preventDefault()}
                                onClick=${() => removeQuotes(quoted)}
                            >
                                ${quoted.length === 1 ? "Remove quote" : "Clear quotes"}
                            </button>
                        </div>`
                    }
                    ${
                        quoted.length > 0 &&
                        html`<${QuoteLayer}
                            box=${box}
                            text=${text}
                            blocks=${quoted}
                            marked=${marked}
                            locked=${sending}
                            onRemove=${(block) => removeQuotes([block])}
                        />`
                    }
                    <textarea
                        ref=${setBox}
                        rows="1"
                        value=${boxText}
                        readonly=${sending}
                        aria-label="Message to Pi"
                        aria-autocomplete="list"
                        aria-controls=${optionCount ? "composer-options" : undefined}
                        aria-activedescendant=${
                            optionCount ? `composer-option-${chosenAt}` : undefined
                        }
                        placeholder=${placeholder}
                        onInput=${(event) => {
                            if (searching) {
                                setSearching(
                                    (current) =>
                                        current && { ...current, query: event.currentTarget.value },
                                );
                                setPick(0);

                                return;
                            }

                            setBrowsing(null);
                            edit(event.currentTarget.value, event.currentTarget.selectionStart);

                            if (event.inputType?.startsWith("history")) {
                                afterHistory(event.currentTarget);
                            }
                        }}
                        onBeforeInput=${onBeforeInput}
                        onKeyDown=${onKey}
                        onKeyUp=${(event) => setCaret(event.currentTarget.selectionStart)}
                        onClick=${(event) => {
                            setCaret(event.currentTarget.selectionStart);
                            setMarked(null);
                        }}
                        onFocus=${() => loadFiles({ ifMissing: true })}
                        onPaste=${onPaste}
                        enterkeyhint=${coarse ? "enter" : "send"}
                    ></textarea>
                <//>
            </div>`
        }
        <${StatusLine} />
    </footer>`;
}

// The buttons on the left of the message box's row: the app's own items of the `composer` slot (slots.js), which a
// person can hide and reorder in Appearance, with extensions' after them. Each gets what the box knows: its file
// picker, the model and thinking level, and the session's view. Send, Stop, the mic, and Steer and Queue stay on the
// right, always.
defineItem("composer", {
    id: "core:places",
    label: "Places (phones)",
    order: 100,
    render: () => html`<${PlacesButton} />`,
});
defineItem("composer", {
    id: "core:attach",
    label: "Attach files",
    order: 200,
    // Where the model's name would be cut short, in a box up to 480px wide, it folds into ⋯ (`composer-more.js`).
    fold: 2,
    more: ({ picker }) => ({
        name: "Attach files",
        icon: "clip",
        run: () => picker.current?.click(),
    }),
    render: ({ picker }) =>
        html`<button
            class="icon-button attach-button"
            data-part="composer-button"
            aria-label="Attach files"
            title="Attach files"
            onClick=${() => picker.current?.click()}
        >
            <${Icon} name="clip" size=${17} />
        </button>`,
});
defineItem("composer", {
    id: "core:model",
    label: "Model",
    order: 300,
    render: ({ agent, level }) =>
        html`<button
            class=${`model-chip ${agent?.available === false ? "warn" : ""}`}
            data-part="model-chip"
            aria-label=${`Model: ${modelLabel(agent)}${level ? `, thinking ${level}` : ""}${agent?.available === false ? ", unavailable" : ""}`}
            title=${`Model and thinking: ${modelLabel(agent)}${level ? `, ${level}` : ""}${agent?.available === false ? " (unavailable)" : ""}`}
            onClick=${() => openSheet({ type: "model" })}
        >
            <${Icon} name="sparkle" size=${12} class="model-spark" />
            <span class="model-name">${shortModel(agent)}</span>
            ${
                agent?.available === false
                    ? html`<span class="model-off">unavailable</span>`
                    : level && html`<span class="model-level">${level}</span>`
            }
            <${Icon} name="chevron" size=${12} stroke=${2.2} class="model-caret" />
        </button>`,
});
defineItem("composer", {
    id: "core:plan",
    label: "Plan",
    available: planAvailable,
    order: 400,
    // In a box up to 480px wide, in the row's ⋯ menu (`composer-more.js`).
    fold: 1,
    more: ({ view }) =>
        planShown(view) && {
            name: "Plan",
            icon: "plan",
            toggle: true,
            on: view.plan?.on === true,
            run: () => attempt(() => actions.setPlan(!view.plan?.on)),
        },
    render: ({ view }) =>
        planShown(view) &&
        html`<button
            class=${`plan-chip ${view.plan?.on ? "on" : ""}`}
            data-part="composer-button plan-chip"
            aria-pressed=${view.plan?.on === true}
            title="Plan mode: Pi reads and proposes, and changes nothing until you approve"
            onMouseDown=${(event) => event.preventDefault()}
            onClick=${() => attempt(() => actions.setPlan(!view.plan?.on))}
        >
            Plan
        </button>`,
});

/** Whether Plan shows in a session's message box: not in a subagent's. */
const planShown = (view) => view.conversation?.kind !== "subagent";

/** The browser sizes the message box to its text itself (`field-sizing` in style.css): nothing to measure. */
const SIZES_ITSELF = globalThis.CSS?.supports?.("field-sizing", "content") ?? false;

/**
 * Browsers without `field-sizing` measure the text here. CSS limits the height to the room above the keyboard.
 */
function fitBox(element) {
    if (!element || SIZES_ITSELF || !element.isConnected) {
        return;
    }

    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
}

/** A model's short name for the message box: "opus 4.5" for "Claude Opus 4.5". */
export const shortModel = (agent) => shortModelName(modelLabel(agent));

function ModeSwitch({ mode, onPick }) {
    const group = useRef(null);
    const thumb = useSlide(group, "button.on", "x", mode);

    const onKey = (event) => {
        if (!/^Arrow(Left|Right|Up|Down)$/.test(event.key)) {
            return;
        }

        const step = /^Arrow(Left|Up)$/.test(event.key) ? -1 : 1;
        const index = SEND_MODES.findIndex(([value]) => value === mode);
        const next = (index + step + SEND_MODES.length) % SEND_MODES.length;

        event.preventDefault();
        onPick(SEND_MODES[next][0]);
        group.current.querySelectorAll("button")[next].focus({ preventScroll: true });
    };

    return html`<div
        ref=${group}
        class="mode-switch"
        data-part="composer-button mode-switch"
        role="radiogroup"
        aria-label="Send as"
        onKeyDown=${onKey}
    >
        ${thumb?.size > 0 && html`<${Slide} box=${thumb} axis="x" />`}
        ${SEND_MODES.map(
            ([value, label, tip]) => html`<button
                role="radio"
                aria-checked=${mode === value ? "true" : "false"}
                tabindex=${mode === value ? "0" : "-1"}
                class=${`${mode === value ? "on" : ""} ${value === "interrupt" ? "interrupt" : ""}`}
                title=${tip}
                onMouseDown=${(event) => event.preventDefault()}
                onClick=${() => onPick(value)}
            >
                ${label}
            </button>`,
        )}
    </div>`;
}

/** Stop the run: a square in the failure color. */
function StopButton() {
    return html`<button
        class="stop-button"
        data-part="composer-button stop-button"
        aria-label="Stop"
        title="Stop (Esc twice). Queued messages are held until someone sends them"
        onClick=${() => attempt(actions.abort)}
    >
        <span class="stop-square" aria-hidden="true"></span>
    </button>`;
}

/**
 * Phones: the session's places (Files, Changes, the browser…) from beside the message box, where a thumb reaches; the
 * top bar's buttons are a stretch with one hand. A dot when the chat has news or a page is open.
 */
function PlacesButton() {
    const { browser } = store.state;
    const names = [
        ...(filesAvailable() ? ["Files", "Changes"] : []),
        ...(browserAvailable() ? ["Browser"] : []),
    ];
    const news =
        (collab() && chatUnread() > 0) ||
        (browserAvailable() &&
            browser?.open &&
            browser.url !== "" &&
            browser.url !== "about:blank");

    return html`<button
        class="icon-button places-button badge-host"
        data-part="composer-button"
        aria-label=${names.length > 0 ? `Places: ${names.join(", ")}, and more` : "Places"}
        title="Places (or swipe up here)"
        onClick=${() => openSheet({ type: "places" })}
    >
        <${Icon} name="grid" />
        ${news && html`<span class="browser-dot" aria-hidden="true"></span>`}
    </button>`;
}
