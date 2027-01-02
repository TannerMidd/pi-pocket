// People working together beside Pi: who is here, who is typing, and a side panel Pi does not see, with the chat,
// pinned messages, and shared notes.

import { Component } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Avatar, personColor } from "./avatar.js";
import { notesDrafts } from "./notes-drafts.js";
import { isLiveChat } from "./people-state.js";
import {
    actions,
    attempt,
    canSteer,
    canToggleTurns,
    chatLogShown,
    closePeople,
    closeSheet,
    collab,
    drafts,
    insertIntoComposer,
    isLoaded,
    isRow,
    loadEarlier,
    loadedFrom,
    markChatRead,
    notify,
    openSheet,
    peopleDocked,
    revealEntry,
    store,
    typing,
    uid,
} from "./store.js";
import {
    clockTime,
    Collapse,
    copyText,
    html,
    Icon,
    Loader,
    Sheet,
    SheetInfo,
    Slide,
    Spinner,
    ResetView,
    timeAgo,
    usePresence,
    useSlide,
} from "./ui.js";
import { screenBody } from "./screen-view.js";
import { screenInfo } from "./screens.js";

const coarse = matchMedia("(pointer: coarse)").matches;

/** Chat messages from others that this browser has not seen yet. Activity lines do not count. */
export function chatUnread(state = store.state) {
    return state.chat.filter(
        (message) =>
            message.kind !== "event" &&
            message.userId !== state.me?.id &&
            message.at > state.chatRead,
    ).length;
}

function whereIs(user, presence) {
    const seen = presence.find((person) => person.id === user.id);

    return !seen ? "" : seen.away ? "away" : "here";
}

/** The current name of whoever sent a message, or the name they had when they sent it. */
function senderName(message, users) {
    return users.find((user) => user.id === message.userId)?.name ?? message.name;
}

/** Top bar: the other people in this session, and the chat with its unread count. Shows and hides the People panel. */
export function PeopleButton() {
    const { presence, me, server } = store.state;

    if (!server?.chat) {
        return null;
    }

    const others = presence.filter((person) => person.id !== me?.id);
    // The one shown: someone looking now, if anyone is.
    const shown = others.find((person) => !person.away) ?? others[0];
    const unread = chatUnread();
    const docked = peopleDocked();
    const label =
        others.length === 0
            ? "Chat"
            : `Chat with ${others.map((person) => person.name).join(", ")}`;

    // Quiet with no one else here and nothing unread, unless the panel is open: the menu has the chat.
    return html`<button
        class=${`people-button badge-host ${docked ? "on" : ""} ${others.length === 0 && unread === 0 && !docked ? "quiet" : ""}`}
        aria-label=${label}
        aria-pressed=${docked}
        title=${label}
        onClick=${() => (docked ? closePeople() : openSheet({ type: "chat" }))}
    >
        ${
            others.length === 0
                ? html`<${Icon} name="chat" />`
                : html`<span class="people-here">
                      <${Avatar} person=${shown} size=${22} />
                      <span
                          class=${`online-mark ${shown.away ? "away" : ""}`}
                          aria-hidden="true"
                      ></span>
                      ${unread > 0 && html`<span class="badge">${unread}</span>`}
                  </span>
                  ${others.length > 1 && html`<span class="people-more">+${others.length - 1}</span>`}`
        }
        ${others.length === 0 && unread > 0 && html`<span class="badge">${unread}</span>`}
    </button>`;
}

function typingText(people, where, me) {
    const names = people
        .filter((person) => person.typing === where && person.id !== me?.id)
        .map((person) => person.name);

    if (names.length === 0) {
        return null;
    }

    const who =
        names.length === 1
            ? names[0]
            : names.length === 2
              ? `${names[0]} and ${names[1]}`
              : `${names.length} people`;

    return `${who} ${names.length === 1 ? "is" : "are"} ${where === "pi" ? "writing to Pi" : "typing"}…`;
}

/** "Alex is writing to Pi…" above the message box, or "Alex is typing…" in the chat. */
export function TypingLine({ where }) {
    const { presence, me } = store.state;
    const text = typingText(presence, where, me);
    const [shown, leaving] = usePresence(text, 140);

    if (!shown) {
        return null;
    }

    return html`<div
        class=${`typing-line ${leaving ? "leaving" : ""}`}
        aria-live="polite"
        aria-hidden=${leaving ? "true" : undefined}
    >
        <span class="typing-dots"><span></span><span></span><span></span></span>
        ${shown}
    </div>`;
}

const clock = (at) => clockTime(new Date(at));

export function ago(at) {
    const short = timeAgo(at);

    return short === "now" ? "just now" : /^\d+[mhd]$/.test(short) ? `${short} ago` : short;
}

/** The newest jump: an earlier one still loading gives way to it. */
let jumps = 0;

// A provider can replace the rows or the entire scroller during a jump. Keep its destination only
// for this window of history, until the reader takes over. It is not part of a saved session.
export const archiveJumps = new WeakMap();

/**
 * Close the sheet and scroll the transcript to a message, briefly highlighted. The docked People panel stays. Resolves
 * true once it shows, false when it cannot: not in the session's transcript, the session changed, or a newer jump came.
 * `quiet` leaves the "earlier history" notice to the caller (`pocket.reveal`).
 */
export function jumpToEntry(entryId, { quiet = false } = {}) {
    closeSheet();
    const jump = ++jumps;
    const { view, conversationId, history } = store.state;

    archiveJumps.delete(history);
    const current = () => jump === jumps && store.state.conversationId === conversationId;

    // In the session but not loaded yet (a view brings only the newest): load back to it first.
    if (view.order.includes(entryId) && !isLoaded(view, entryId)) {
        return loadEarlier({ from: entryId }).then(
            () => current() && isLoaded(store.state.view, entryId) && show(entryId, jump, quiet),
            (error) => {
                notify("error", error.message ?? String(error));

                return false;
            },
        );
    }

    return show(entryId, jump, quiet);
}

function missingWhy(entryId) {
    const { view } = store.state;
    const first = view.entries.get(view.order[0]);

    return view.order.includes(entryId) || first?.kind === "compaction" || first?.kind === "reset"
        ? "That message is in earlier history: use “Show earlier messages” at the top."
        : "That message is no longer in this conversation.";
}

/** The scroll and flash of a jump, once the entry is loaded. */
function show(entryId, jump, quiet) {
    // A message above the rows the transcript shows: show from it down. The render runs before the next frame.
    revealEntry(entryId);
    // An answer of only tool calls is a mark in a group of Pi's calls: the group opens (transcript.js).
    document.dispatchEvent(new CustomEvent("pocket:reveal", { detail: entryId }));

    return new Promise((resolve) =>
        requestAnimationFrame(() => {
            const found = document.getElementById(`entry-${entryId}`);

            if (jump !== jumps) {
                return resolve(false);
            }

            if (!found) {
                if (!quiet) {
                    notify("info", missingWhy(entryId));
                }

                return resolve(false);
            }

            // The mark has no size: its group's line is what shows.
            const element = found.classList.contains("entry-anchor")
                ? (found.closest(".activity")?.querySelector(".activity-head") ?? found)
                : found;

            // A long one from its top, where it starts: centered, its middle would show, and what was found may be above.
            const scroller = element.closest(".scroller");
            const still = document.documentElement.dataset.motion === "reduced";

            if (scroller) {
                const rect = element.getBoundingClientRect();
                const box = scroller.getBoundingClientRect();
                const tall = rect.height > box.height / 2;
                const offset = tall ? 16 : Math.max(16, (box.height - rect.height) / 2);
                const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                const target = Math.max(
                    0,
                    Math.min(max, scroller.scrollTop + (rect.top - box.top) - offset),
                );
                const distance = target - scroller.scrollTop;

                if (still) {
                    scroller.scrollTop = target;
                } else if (Math.abs(distance) > box.height * 1.5) {
                    // Long-distance jump: reposition beside the target first, then glide locally so the cue lands in view.
                    const local = Math.min(180, Math.round(box.height * 0.25));

                    scroller.scrollTop = Math.max(
                        0,
                        Math.min(max, target - Math.sign(distance) * local),
                    );
                    scroller.scrollTo({ top: target, behavior: "smooth" });
                } else {
                    scroller.scrollTo({ top: target, behavior: "smooth" });
                }
            } else {
                const tall = element.getBoundingClientRect().height > innerHeight / 2;

                element.scrollIntoView({
                    block: tall ? "start" : "center",
                    behavior: still ? "auto" : "smooth",
                });
            }

            for (const prior of (scroller ?? document).querySelectorAll(".flash:not(.step)")) {
                prior.classList.remove("flash");
            }

            void element.offsetWidth;
            element.classList.add("flash");
            resolve(true);
        }),
    );
}

/** How many entries a page of earlier history holds (`app.history`), and how many contiguous pages a jump tries before seeking directly. */
const HISTORY_PAGE = 400;

/**
 * Resolve a target entry id inside an ordered list of entries to a renderable transcript row id.
 * Tool results render inside their calling assistant entry, so they resolve to `{ rowId, callId, found: true }`.
 */
function resolveTarget(entries, entryId) {
    const entry = entries.find((each) => each && each.id === entryId);

    if (!entry) {
        return { found: false };
    }

    if (entry.kind === "toolResult" && entry.callId) {
        const owner = entries.find(
            (each) =>
                each &&
                each.kind === "assistant" &&
                Array.isArray(each.blocks) &&
                each.blocks.some((block) => block.type === "toolCall" && block.id === entry.callId),
        );

        if (owner) {
            return { rowId: owner.id, callId: entry.callId, found: true };
        }

        return { found: false, needsOwner: true, callId: entry.callId };
    }

    if (isRow(entry)) {
        return { rowId: entry.id, found: true };
    }

    return { found: false };
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

const activeEntriesOf = (view) => view.order.map((id) => view.entries.get(id)).filter(Boolean);

const firstRowOf = (view) => activeEntriesOf(view).find((each) => isRow(each));

/**
 * Jump to any authorized historical or active entry in the current session, including `toolResult` entries,
 * with `GET /api/c/:id/history?around=<entryId>` for entries before the loaded transcript.
 */
export async function jumpToHistoricalEntry(entryId) {
    if (!Number.isInteger(entryId) || entryId <= 0) {
        return false;
    }

    closeSheet();
    const jump = ++jumps;
    const { conversationId } = store.state;
    const current = () => jump === jumps && store.state.conversationId === conversationId;

    const finish = async (rowId, callId) => {
        if (!current()) {
            return false;
        }

        if (callId !== undefined) {
            // Wait one frame after mounting new history/items so Preact's post-paint `useEffect`
            // listeners (`pocket:reveal-call`) are registered before dispatching.
            await nextFrame();

            if (!current()) {
                return false;
            }

            document.dispatchEvent(
                new CustomEvent("pocket:reveal-call", { detail: { entryId: rowId, callId } }),
            );
        }

        const pending = jumpToEntry(rowId);
        const afterJump = jumps;
        const { history } = store.state;

        if (history?.some((entry) => entry.id === rowId)) {
            archiveJumps.set(history, { rowId, callId });
        }

        const ok = await pending;

        if (
            ok &&
            callId !== undefined &&
            jumps === afterJump &&
            store.state.conversationId === conversationId
        ) {
            const findOpenStep = () =>
                [...document.querySelectorAll(".step.open[data-call-id]")].find(
                    (node) => node.dataset.callId === callId,
                );
            let step = findOpenStep();

            if (!step) {
                document.dispatchEvent(
                    new CustomEvent("pocket:reveal-call", { detail: { entryId: rowId, callId } }),
                );
                await nextFrame();
                await nextFrame();

                if (jumps !== afterJump || store.state.conversationId !== conversationId) {
                    return ok;
                }

                step =
                    findOpenStep() ??
                    [...document.querySelectorAll(".step[data-call-id]")].find(
                        (node) => node.dataset.callId === callId,
                    );
            }

            if (step) {
                const tall = step.getBoundingClientRect().height > innerHeight / 2;
                const still = document.documentElement.dataset.motion === "reduced";

                step.scrollIntoView({
                    block: tall ? "start" : "center",
                    behavior: still ? "auto" : "smooth",
                });
                step.classList.remove("flash");
                void step.offsetWidth;
                step.classList.add("flash");
            }
        }

        return ok;
    };

    try {
        // 1. Active context (`view.order` / `view.entries`).
        const { view } = store.state;

        if (view.order.includes(entryId)) {
            if (!isLoaded(view, entryId)) {
                await loadEarlier({ from: entryId });

                if (!current()) {
                    return false;
                }
            }

            let active = activeEntriesOf(store.state.view);
            let target = resolveTarget(active, entryId);

            if (target.needsOwner && loadedFrom(store.state.view) > 0) {
                await loadEarlier();

                if (!current()) {
                    return false;
                }

                active = activeEntriesOf(store.state.view);
                target = resolveTarget(active, entryId);
            }

            if (target.found) {
                return finish(target.rowId, target.callId);
            }
        }

        // 2. Already-loaded earlier history (`store.state.history`).
        const existingHistory = Array.isArray(store.state.history) ? store.state.history : [];

        if (existingHistory.length > 0) {
            const combined = [...existingHistory, ...activeEntriesOf(store.state.view)];
            const target = resolveTarget(combined, entryId);

            if (target.found) {
                if (loadedFrom(store.state.view) > 0) {
                    await loadEarlier();

                    if (!current()) {
                        return false;
                    }
                }

                const firstRow = firstRowOf(store.state.view);

                if (firstRow && store.state.transcriptFrom !== firstRow.id) {
                    store.set({ transcriptFrom: firstRow.id });
                    await nextFrame();
                }

                return finish(target.rowId, target.callId);
            }
        }

        // 3. A window around the entry. Within HISTORY_PAGE entries of the active context, it reaches that
        // context, so the transcript stays continuous; further back it is detached.
        const firstActiveId = store.state.view.order[0];

        // History mounts only above a fully loaded active context.
        if (firstActiveId !== undefined && loadedFrom(store.state.view) > 0) {
            await loadEarlier({ from: firstActiveId });

            if (!current()) {
                return false;
            }

            const target = resolveTarget(activeEntriesOf(store.state.view), entryId);

            if (target.found) {
                return finish(target.rowId, target.callId);
            }
        }

        const joined =
            firstActiveId !== undefined &&
            entryId < firstActiveId &&
            firstActiveId - entryId <= HISTORY_PAGE;
        let windowEntries = await actions.historyAround(
            entryId,
            joined ? firstActiveId : undefined,
        );

        if (!current()) {
            return false;
        }

        if (Array.isArray(windowEntries) && windowEntries.length > 0) {
            const active = activeEntriesOf(store.state.view);
            let target = resolveTarget([...windowEntries, ...active], entryId);

            // A tool result's assistant can lie just before the window: fetch one older page.
            if (target.needsOwner && windowEntries[0].id > 1) {
                const older = await actions.history(windowEntries[0].id);

                if (!current()) {
                    return false;
                }

                if (Array.isArray(older) && older.length > 0) {
                    windowEntries = [...older, ...windowEntries];
                    target = resolveTarget([...windowEntries, ...active], entryId);
                }
            }

            if (target.found) {
                const firstId = Math.min(target.rowId, entryId);
                const lastId = Math.max(target.rowId, entryId);
                const start = Math.max(
                    0,
                    windowEntries.findIndex((each) => each.id === firstId) - 15,
                );
                const lastIndex = windowEntries.findIndex((each) => each.id === lastId);
                const end = joined || lastIndex === -1 ? windowEntries.length : lastIndex + 25;
                const history = windowEntries.slice(start, end);
                const firstRow = firstRowOf(store.state.view);

                store.set({
                    history,
                    historyMeta: {
                        detached: !joined,
                        aroundEntryId: entryId,
                        hasOlder: (history[0]?.id ?? 0) > 1,
                    },
                    ...(firstRow ? { transcriptFrom: firstRow.id } : {}),
                });
                await nextFrame();

                return finish(target.rowId, target.callId);
            }
        }

        if (!current()) {
            return false;
        }

        notify("info", "That historical entry is not available in this session.");

        return false;
    } catch {
        if (!current()) {
            return false;
        }

        notify("info", "That historical entry is not available in this session.");

        return false;
    }
}

/** Chat text with `@Name` mentions of known people highlighted (and the reader's own name more so). */
function MessageText({ text, mentions, users, me }) {
    const named = users
        .filter((user) => mentions?.includes(user.id))
        .sort((a, b) => b.name.length - a.name.length);

    if (named.length === 0) {
        return text;
    }

    const parts = [];
    let rest = text;

    while (rest.length > 0) {
        const lower = rest.toLowerCase();
        let best = null;

        for (const user of named) {
            const at = lower.indexOf(`@${user.name.toLowerCase()}`);

            if (at !== -1 && (best === null || at < best.at)) {
                best = { at, user };
            }
        }

        if (best === null) {
            parts.push(rest);
            break;
        }

        parts.push(rest.slice(0, best.at));
        const length = best.user.name.length + 1;

        parts.push(
            html`<span class=${`mention ${best.user.id === me?.id ? "me" : ""}`}>
                ${rest.slice(best.at, best.at + length)}
            </span>`,
        );
        rest = rest.slice(best.at + length);
    }

    return parts;
}

/**
 * One line of the chat log. The whole app renders again on every update while Pi streams; a line renders again only
 * when something it shows changed, so a long chat stays light.
 */
class ChatLine extends Component {
    shouldComponentUpdate(next) {
        const now = this.props;

        return !["message", "grouped", "open", "pinned", "fresh", "users", "me", "steer"].every(
            (key) => now[key] === next[key],
        );
    }

    render({ message, grouped, open, pinned, fresh, users, me, steer, onSelect }) {
        if (message.kind === "event") {
            return html`<div class=${`chat-event ${fresh ? "chat-fresh" : ""}`}>
                <span style=${`color:${personColor(message.userId)}`}>${message.userId === me?.id ? "You" : senderName(message, users)}</span> ${message.text} · ${clock(message.at)}
            </div>`;
        }

        const mine = message.userId === me?.id;

        return html`<div
            data-chat=${message.id}
            class=${`chat-msg ${mine ? "mine" : ""} ${grouped ? "grouped" : ""} ${open ? "open" : ""} ${fresh ? "chat-fresh" : ""} ${message.mentions?.includes(me?.id) ? "mentions-me" : ""}`}
            style=${`--who:${personColor(message.userId)}`}
        >
            ${
                !grouped &&
                html`<div class="chat-meta">
                    <span class="chat-name">${mine ? "You" : senderName(message, users)}</span>
                    <span class="muted">${clock(message.at)}</span>
                    ${pinned && html`<${Icon} name="pin" size=${11} class="muted" />`}
                </div>`
            }
            ${
                message.quote &&
                html`<button class="chat-quote" onClick=${() => jumpToEntry(message.quote.entryId)}>
                    <span class="chat-quote-text">${message.quote.text}</span>
                </button>`
            }
            <div
                class="chat-text"
                role=${collab() ? "button" : undefined}
                tabindex=${collab() ? 0 : undefined}
                aria-expanded=${collab() ? open : undefined}
                onClick=${() => collab() && onSelect(open ? null : message.id)}
                onKeyDown=${(event) => {
                    if (!collab() || event.target !== event.currentTarget) {
                        return;
                    }

                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelect(open ? null : message.id);
                    } else if (event.key === "Escape" && open) {
                        event.stopPropagation();
                        onSelect(null);
                    }
                }}
            >
                <${MessageText}
                    text=${message.text}
                    mentions=${message.mentions}
                    users=${users}
                    me=${me}
                />
            </div>
            <${Collapse} open=${open} ms=${130} className="chat-actions-wrap">
                ${() => html`<div class="chat-actions">
                    ${
                        steer &&
                        html`<button
                            class="link small"
                            onClick=${() => insertIntoComposer(`> ${senderName(message, users)}: ${message.text.replace(/\n/g, "\n> ")}\n\n`)}
                        >
                            Send to Pi
                        </button>`
                    }
                    <button
                        class="link small"
                        onClick=${() => attempt(() => actions.pin({ chatId: message.id }))}
                    >
                        ${pinned ? "Unpin" : "Pin"}
                    </button>
                    <button
                        class="link small"
                        onClick=${() =>
                            copyText(message.text).then(
                                () => notify("info", "Copied."),
                                () => notify("error", "Could not copy."),
                            )}
                    >
                        Copy
                    </button>
                </div>`}
            <//>
        </div>`;
    }
}

/** The `@query` being typed right before the caret, if any. */
function mentionQuery(value, caret) {
    const before = value.slice(0, caret);
    const match = /(^|\s)@([^\s@]{0,30})$/.exec(before);

    return match ? { query: match[2], start: caret - match[2].length - 1 } : null;
}

// Leaving Chat and coming back must not lose a pending send, or an edit that replaced it with the same words.
const chatSends = new Map();
// A send that did not go, by its box: sent again with the same words and quote, it keeps its request id, so the server
// gives back the first one when its answer was lost on the way, instead of storing it twice.
const chatRequests = new Map();

/** The chat. `focus` puts the caret in its box on desktops: not when a reload brings back the People panel. */
function ChatTab({ highlight, focus, leaving = false }) {
    const { chat, me, users, conversationId, chatQuote, view, presence } = store.state;
    const draftKey = `chat-${conversationId}`;
    const sendKey = `${me?.id}:${conversationId}`;
    const [text, setText] = useState(() => drafts.get(draftKey));
    const [sending, setSending] = useState(() => chatSends.get(sendKey));
    const [selected, setSelected] = useState(highlight ?? null);
    const [mention, setMention] = useState(null);
    const [mentionPick, setMentionPick] = useState(0);
    const [hasNew, setHasNew] = useState(false);
    const [jumpShown, jumpLeaving] = usePresence(hasNew ? true : null, 150);
    const log = useRef(null);
    const box = useRef(null);
    const mentions = useRef(null);
    const pinned = new Set((view.pins ?? []).map((pin) => pin.chatId).filter(Boolean));

    // The newest message, not the count: the chat keeps its last 500, so the count stops changing.
    const newest = chat.at(-1)?.id;
    const seenNewest = useRef(newest);
    const highlighted = useRef(false);

    // A message that comes while the panel or sheet slides out stays new.
    useEffect(() => {
        if (!leaving) {
            markChatRead();
        }
    }, [newest, leaving]);
    useLayoutEffect(() => (leaving ? undefined : chatLogShown()), [leaving]);
    // Whether the log follows its newest message, and where it last put itself: a scroll to anywhere else is the reader's.
    const follow = useRef({ on: !highlight, at: -1 });

    const stick = () => {
        const element = log.current;

        if (element && follow.current.on) {
            element.scrollTop = element.scrollHeight;
            follow.current.at = element.scrollTop;
        }
    };

    useLayoutEffect(() => {
        const element = log.current;

        if (!element) {
            return;
        }

        const target =
            highlight &&
            !highlighted.current &&
            element.querySelector(`[data-chat="${CSS.escape(highlight)}"]`);

        if (target) {
            highlighted.current = true;
            follow.current.on = false;
            target.scrollIntoView({ block: "center" });
        } else if (follow.current.on) {
            stick();
        } else if (newest !== undefined && newest !== seenNewest.current) {
            setHasNew(true);
        }

        seenNewest.current = newest;
    }, [newest]);
    // Following, it stays at the bottom while things settle: the panel opening, a pin showing above it, the box under it
    // growing, a message taking its room.
    useEffect(() => {
        const element = log.current;

        if (!element) {
            return undefined;
        }

        const onScroll = () => {
            // Its own scroll, or the browser holding it at the end as the log grew: still following.
            if (Math.abs(element.scrollTop - follow.current.at) <= 1) {
                return;
            }

            const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24;

            follow.current.on = atBottom;

            if (atBottom) {
                setHasNew(false);
            }
        };

        const sizes = new ResizeObserver(stick);

        const watch = () => {
            for (const child of element.children) {
                sizes.observe(child);
            }

            stick();
        };

        const children = new MutationObserver(watch);

        element.addEventListener("scroll", onScroll, { passive: true });
        sizes.observe(element);
        children.observe(element, { childList: true });
        watch();

        return () => {
            element.removeEventListener("scroll", onScroll);
            sizes.disconnect();
            children.disconnect();
        };
    }, []);
    useEffect(() => {
        if (focus && !coarse) {
            box.current?.focus();
        }

        return () => typing(null);
    }, []);
    useEffect(() => {
        const element = box.current;

        if (!element) {
            return;
        }

        element.style.height = "auto";
        element.style.height = `${Math.min(element.scrollHeight, innerHeight * 0.3)}px`;
    }, [text]);

    const update = (value, caret = value.length) => {
        const pending = chatSends.get(sendKey);

        if (pending) {
            pending.edited = true;
        }

        setText(value);
        drafts.set(draftKey, value);
        typing(value.trim() === "" ? null : "chat");
        setMention(collab() ? mentionQuery(value, caret) : null);
        setMentionPick(0);
    };

    const candidates = mention
        ? users
              .filter(
                  (user) =>
                      user.id !== me?.id &&
                      user.name.toLowerCase().includes(mention.query.toLowerCase()),
              )
              .slice(0, 5)
        : [];
    const activeMention =
        candidates.length > 0 ? Math.max(0, Math.min(mentionPick, candidates.length - 1)) : 0;

    const listId = `chat-mentions-${conversationId}`;

    useLayoutEffect(() => {
        const list = mentions.current;

        if (!list) {
            return undefined;
        }

        // The roster can push the whole box offscreen. Keep it in view, then scroll just the choices.
        const panel = list.closest(".people-content");

        const reveal = () => {
            panel.scrollTop = panel.scrollHeight;
            list.children[activeMention]?.scrollIntoView({ block: "nearest" });
        };

        const resize = new ResizeObserver(reveal);

        resize.observe(panel);
        resize.observe(list);
        reveal();

        return () => resize.disconnect();
    }, [mention, activeMention, candidates.length]);

    const pick = (user) => {
        const element = box.current;
        const caret = element?.selectionStart ?? text.length;
        const value = `${text.slice(0, mention.start)}@${user.name} ${text.slice(caret)}`;

        update(value, mention.start + user.name.length + 2);
        setMention(null);
        requestAnimationFrame(() => {
            element?.focus();
            const at = mention.start + user.name.length + 2;

            element?.setSelectionRange(at, at);
        });
    };

    const send = async () => {
        if (text.trim() === "" || chatSends.has(sendKey)) {
            return;
        }

        const quoted = chatQuote?.entryId ?? null;
        const kept = chatRequests.get(sendKey);
        const request =
            kept?.text === text && kept.quoted === quoted ? kept : { text, quoted, id: uid() };

        chatRequests.set(sendKey, request);
        const pending = {
            text,
            edited: false,
            result: attempt(() => actions.chat(text, chatQuote, request.id)),
        };

        chatSends.set(sendKey, pending);
        setSending(pending);
        const ok = await pending.result;

        chatSends.delete(sendKey);

        if (ok && chatRequests.get(sendKey) === request) {
            chatRequests.delete(sendKey);
        }

        if (ok && store.state.me?.id === me?.id) {
            if (!pending.edited && drafts.get(draftKey) === text) {
                drafts.set(draftKey, "");
            }

            if (chatQuote && store.state.chatQuote === chatQuote) {
                store.set({ chatQuote: null });
            }
        }
    };

    // Only the box still showing this send should react to its answer.
    useLayoutEffect(() => {
        if (!sending) {
            return;
        }

        sending.result.then((ok) => {
            if (!box.current) {
                return;
            }

            setSending(undefined);

            if (!ok) {
                return;
            }

            follow.current.on = true;
            setHasNew(false);

            if (!sending.edited && text === sending.text) {
                setText("");
                setMention(null);
                typing(null);
            }

            if (!coarse && document.activeElement === document.body) {
                box.current.focus();
            }
        });
    }, [sending]);

    return html`<div class="chat-log" ref=${log}>
        ${
            chat.every((message) => message.kind === "event") &&
            html`<div class="people-empty">
                <${Icon} name="chat" size=${18} />
                <span>No messages yet</span>
                <p class="muted small">
                    Talk here with the people in this session. Pi does not see this chat.
                </p>
            </div>`
        }
        ${chat.map((message, index) => {
            const previous = chat[index - 1];
            const grouped =
                message.kind !== "event" &&
                previous?.kind !== "event" &&
                previous?.userId === message.userId &&
                message.at - previous.at < 5 * 60_000 &&
                !message.quote;

            return html`<${ChatLine}
                key=${message.id}
                message=${message}
                grouped=${grouped}
                open=${selected === message.id}
                pinned=${pinned.has(message.id)}
                fresh=${isLiveChat(conversationId, message.id)}
                users=${users}
                me=${me}
                steer=${canSteer()}
                onSelect=${setSelected}
            />`;
        })}
    </div>
    ${
        jumpShown &&
        html`<button
            type="button"
            class=${`chat-jump button small ${jumpLeaving ? "leaving" : ""}`}
            disabled=${jumpLeaving}
            inert=${jumpLeaving || undefined}
            onClick=${() => {
                follow.current.on = true;
                setHasNew(false);
                stick();
            }}
        >
            New messages ↓
        </button>`
    }
    <${TypingLine} where="chat" />
    <${Collapse} open=${Boolean(chatQuote)} ms=${140} animateOnMount=${false}>
        ${() =>
            chatQuote &&
            html`<div class="quote-draft">
                <span class="muted small">Discussing</span> <span class="quote-text">${chatQuote.text}</span>
                <button
                    class="icon-button small"
                    aria-label="Stop quoting"
                    onClick=${() => store.set({ chatQuote: null })}
                >
                    <${Icon} name="close" size=${12} />
                </button>
            </div>`}
    <//>
    <div class="chat-entry">
        ${
            mention &&
            candidates.length === 0 &&
            html`<div class="mention-list mention-none" role="status">
                No one matches “${mention.query}”.
            </div>`
        }
        ${
            candidates.length > 0 &&
            html`<div
                class="mention-list"
                id=${listId}
                role="listbox"
                aria-label="Mention someone"
                ref=${mentions}
            >
                ${candidates.map(
                    (user, index) =>
                        html`<button
                            key=${user.id}
                            id=${`${listId}-${index}`}
                            type="button"
                            role="option"
                            aria-selected=${index === activeMention}
                            class=${`list-item ${index === activeMention ? "on" : ""}`}
                            onMouseMove=${() => index !== activeMention && setMentionPick(index)}
                            onMouseDown=${(event) => event.preventDefault()}
                            onClick=${() => pick(user)}
                        >
                            <span>
                                <${Avatar} person=${user} size=${20} /> ${user.name}
                            </span>
                            <span class="muted small">${whereIs(user, presence)}</span>
                        </button>`,
                )}
            </div>`
        }
        <div class="chat-compose">
            <textarea
                ref=${box}
                rows="1"
                maxlength="4000"
                aria-controls=${candidates.length ? listId : undefined}
                aria-activedescendant=${candidates.length ? `${listId}-${activeMention}` : undefined}
                value=${text}
                placeholder=${collab() ? "Message… @ to mention" : "Message the people here…"}
                onInput=${(event) => update(event.currentTarget.value, event.currentTarget.selectionStart)}
                onKeyDown=${(event) => {
                    if (candidates.length > 0 && !event.isComposing) {
                        const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

                        if (move !== undefined) {
                            event.preventDefault();
                            setMentionPick(
                                (activeMention + move + candidates.length) % candidates.length,
                            );

                            return;
                        }

                        if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
                            event.preventDefault();
                            pick(candidates[activeMention]);

                            return;
                        }
                    }

                    if (event.key === "Escape" && mention) {
                        event.stopPropagation();
                        setMention(null);

                        return;
                    }

                    if (event.key === "Enter" && !event.shiftKey && !coarse && !event.isComposing) {
                        event.preventDefault();
                        send();
                    }
                }}
                enterkeyhint=${coarse ? "enter" : "send"}
            ></textarea>
            <button
                class="round send"
                aria-label="Send"
                disabled=${text.trim() === "" || Boolean(sending)}
                onClick=${send}
            >
                ${sending ? html`<${Spinner} />` : html`<${Icon} name="send" size=${18} />`}
            </button>
        </div>
    </div>`;
}

function PinsTab({ onShowChat }) {
    const { view, users } = store.state;
    const pins = [...(view.pins ?? [])].reverse();
    const by = (id) => users.find((user) => user.id === id)?.name ?? "someone";

    if (pins.length === 0) {
        return html`<div class="people-empty">
            <${Icon} name="pin" size=${18} />
            <span>Nothing pinned yet</span>
            <p class="muted small">Pin a reply or chat message to save it here.</p>
        </div>`;
    }

    return html`<div class="pin-list">
        ${pins.map(
            (pin) => html`<div class="pin" key=${pin.id}>
                <button
                    class="pin-main"
                    onClick=${() => (pin.entryId !== undefined ? jumpToEntry(pin.entryId) : onShowChat(pin.chatId))}
                >
                    <div class="pin-meta">
                        <span
                            class="chat-name"
                            style=${`--who:${pin.author === "Pi" ? "var(--brand)" : personColor(users.find((user) => user.name === pin.author)?.id ?? pin.author)}`}
                        >
                            ${pin.author}
                        </span>
                        <span class="muted">
                            ${pin.chatId ? "in chat" : "in the conversation"} · pinned by ${by(pin.by)} ${ago(pin.at)}
                        </span>
                    </div>
                    <div class="pin-text">${pin.text}</div>
                </button>
                <button
                    class="icon-button small"
                    title="Unpin"
                    aria-label="Unpin"
                    onClick=${() => attempt(() => actions.pin(pin.entryId !== undefined ? { entryId: pin.entryId } : { chatId: pin.chatId }))}
                >
                    <${Icon} name="close" size=${12} />
                </button>
            </div>`,
        )}
    </div>`;
}

const NOTES_WARNINGS = {
    clear: "This browser could not clear its kept notes draft. It may return after a reload.",
    write: "This browser cannot keep this draft after a reload. Save it before you reload.",
};

function NotesTab() {
    const { notes, users, me, conversationId } = store.state;
    const [, redraw] = useState(0);

    useLayoutEffect(() => notesDrafts.subscribe(() => redraw((value) => value + 1)), []);

    if (notes === null || !me?.id || conversationId === null) {
        return html`<${Loader} label="Loading notes" />`;
    }

    const { draft, saving, error } = notesDrafts.get(me.id, conversationId);
    const editing = draft !== null;
    const changedMeanwhile = editing && notes.rev !== draft.base;
    const by = notes.by ? (users.find((user) => user.id === notes.by)?.name ?? "someone") : null;
    const discard = () => notesDrafts.discard(me.id, conversationId);

    const save = async (rev) => {
        const submitted = notesDrafts.beginSave(me.id, conversationId);

        if (!submitted) {
            return;
        }

        // Keep this account, session, and draft until the answer: the panel can close meanwhile.
        const saved = await attempt(() => actions.saveNotes(submitted.text, rev ?? submitted.base));

        notesDrafts.finishSave(me.id, conversationId, submitted, Boolean(saved));
    };

    return html`<p class="muted small">
        Shared with everyone here. Pi doesn’t see this unless you send it.
    </p>
    ${error && html`<div class="error-box small" role="status">${NOTES_WARNINGS[error]}</div>`}
    <${Collapse} open=${changedMeanwhile} ms=${140}>
        ${() => html`<div class="error-box small notes-conflict" role="status">
            <span>${by ?? "Someone"} saved the notes while you were editing.</span>
            <span class="notes-conflict-actions">
                <button class="button small" disabled=${Boolean(saving)} onClick=${discard}>
                    Use theirs
                </button>
                <button
                    class="button small primary"
                    disabled=${Boolean(saving)}
                    onClick=${() => save(notes.rev)}
                >
                    Keep mine
                </button>
            </span>
        </div>`}
    <//>
    <textarea
        class="notes"
        rows="10"
        readOnly=${Boolean(saving)}
        value=${editing ? draft.text : notes.text}
        placeholder="Write the plan here…"
        onInput=${(event) =>
            notesDrafts.edit(me.id, conversationId, event.currentTarget.value, notes.rev)}
    ></textarea>
    <div class=${`row notes-actions${editing ? " editing" : ""}`}>
        <span class="muted small grow">
            ${by ? `Saved by ${by} ${ago(notes.at)}` : "Not saved yet"}
            ${editing ? " · unsaved changes" : ""}
        </span>
        ${
            canSteer() &&
            notes.text &&
            !editing &&
            html`<button
                class="button small"
                onClick=${() => insertIntoComposer(`Shared notes:\n\n${notes.text}\n\n`)}
            >
                Send to Pi
            </button>`
        }
        ${
            editing &&
            html`<button class="button small ghost" disabled=${Boolean(saving)} onClick=${discard}>
                Cancel
            </button>`
        }
        <button
            class=${`button small ${editing ? "primary" : ""}`}
            aria-disabled=${!editing || saving || changedMeanwhile ? "true" : null}
            onClick=${() => editing && !saving && !changedMeanwhile && save()}
        >
            ${saving ? "Saving…" : "Save"}
        </button>
    </div>`;
}

/** The session's people and the same take-turns shortcut as the menu, with its driver permissions. */
function PeopleRoster() {
    const { presence, users, me, view, conversationId } = store.state;
    const [open, setOpen] = useState(false);
    const turns = view.turns;
    const canToggle = canToggleTurns();
    const others = presence.filter((person) => person.id !== me?.id);
    const foldId = `people-fold-${conversationId}`;
    const names =
        others.length === 0
            ? "Only you"
            : others.length <= 2
              ? others.map((person) => person.name).join(", ")
              : `${others[0].name}, ${others[1].name} +${others.length - 2}`;

    return html`<button
        type="button"
        class="people-summary"
        aria-expanded=${open}
        aria-controls=${foldId}
        onClick=${() => setOpen(!open)}
    >
        <span class="people-stack" aria-hidden="true">
            ${presence
                .slice(0, 4)
                .map((person) => html`<${Avatar} key=${person.id} person=${person} size=${24} />`)}
        </span>
        <span class="people-summary-text">${names}</span>
        <span class="people-summary-hint">${open ? "Hide" : "Show"}</span>
        <${Icon} name="chevron" size=${12} stroke=${2.2} class="people-summary-caret" />
    </button>
    <div id=${foldId} class=${`people-fold ${open ? "open" : ""}`}>
        <div class="people-fold-slot people-fold-roster">
            <div class="people-fold-clip">
                ${PeopleList({ presence, users, me })}
            </div>
        </div>
        <div class=${`people-fold-slot people-fold-turns ${turns?.on ? "on" : ""}`}>
            <div class="people-fold-clip">
                ${PeopleTurns({ turns, presence, users, me, canToggle })}
            </div>
        </div>
    </div>`;
}

function PeopleList({ presence, users, me }) {
    return html`<div class="people-roster">
        ${presence.map((person) => {
            const role = users.find((user) => user.id === person.id)?.role;
            const writing = person.typing && person.id !== me?.id;
            const state = writing
                ? person.typing === "pi"
                    ? "writing to Pi…"
                    : "typing…"
                : person.away
                  ? "away"
                  : person.id === me?.id
                    ? "here · you"
                    : "here";
            const roleLabel =
                role === "owner" ? "owner" : role === "viewer" ? "view only" : "can steer";

            return html`<div class="people-person" key=${person.id}>
                <span class="people-here">
                    <${Avatar} person=${person} size=${28} />
                    <span
                        class=${`online-mark ${person.away ? "away" : ""}`}
                        aria-hidden="true"
                    ></span>
                </span>
                <span class="people-person-info">
                    <span class="people-person-name">${person.name}</span>
                    <span class=${`people-person-state ${writing ? "typing" : ""}`}>
                        ${state}
                    </span>
                </span>
                <span class="people-role">${roleLabel}</span>
            </div>`;
        })}
    </div>`;
}

function PeopleTurns({ turns, presence, users, me, canToggle }) {
    const name = (id) => users.find((person) => person.id === id)?.name ?? "someone";
    const mine = turns?.on && turns.driver === me?.id;
    const asks = turns?.on ? (turns.asks ?? []) : [];
    const alone = !turns?.on && !presence.some((person) => person.id !== me?.id);
    const driverHere = presence.some((person) => person.id === turns?.driver);
    const title = !turns?.on
        ? "Take turns"
        : mine
          ? "You're driving"
          : turns.driver === undefined
            ? "No one is driving"
            : `${name(turns.driver)} is driving${driverHere ? "" : " (away)"}`;
    // On a phone the sheet covers the composer's bar, which also shows the request.
    const ask = mine
        ? asks.length > 0 &&
          `${asks.map(name).join(", ")} ${asks.length === 1 ? "asks" : "ask"} to drive`
        : asks.includes(me?.id) && "You asked to drive";

    return (
        collab() &&
        html`<div class=${`people-turns ${turns?.on ? "on" : ""}`}>
            <span class="grow">
                <span class="people-turns-title">${title}</span>
                ${
                    ask
                        ? html`<span class="people-turns-ask" role="status">${ask}</span>`
                        : html`<span class="people-turns-hint">
                              ${
                                  turns?.on
                                      ? "Only the driver can send to Pi"
                                      : alone
                                        ? "When others are here, one person drives Pi at a time"
                                        : "One person drives Pi at a time"
                              }
                          </span>`
                }
            </span>
            ${
                ((mine && asks.length > 0) || (canToggle && !alone)) &&
                html`<span class="people-turns-actions">
                    ${
                        mine &&
                        asks.length > 0 &&
                        html`<button
                            class="button small primary"
                            aria-label=${`Hand over to ${name(asks[0])}`}
                            onClick=${() => attempt(() => actions.turns("handover", asks[0]))}
                        >
                            Hand over
                        </button>`
                    }
                    ${
                        canToggle &&
                        !alone &&
                        html`<button
                            class=${`button small ${turns?.on ? "" : "primary"}`}
                            onClick=${() => attempt(() => actions.turns(turns?.on ? "off" : "on"))}
                        >
                            ${turns?.on ? "Turn off" : "Start"}
                        </button>`
                    }
                </span>`
            }
        </div>`
    );
}

/** Chat, pinned, and notes: the People sheet's on phones, the People panel's on wide screens. `ask` picks what shows first. */
function PeopleTabs({ ask, focus, leaving = false }) {
    const { view, users } = store.state;
    const featured = view.pins?.at(-1);
    const pinnedBy = users.find((user) => user.id === featured?.by)?.name ?? "someone";
    const [tab, setTab] = useState(ask.tab ?? "chat");
    const [switched, setSwitched] = useState(false);
    const [highlight, setHighlight] = useState(ask.highlight ?? null);
    const tabsRef = useRef(null);
    const tabSlide = useSlide(tabsRef, "button.on", "x", tab);
    const pins = view.pins?.length ?? 0;
    // Messages arriving while another tab is open: the top bar's badge counts them, and so does the tab.
    const unread = tab === "chat" ? 0 : chatUnread();

    const pickTab = (next) => {
        if (next !== tab) {
            setSwitched(true);
            setTab(next);
        }
    };

    const tabs = collab()
        ? html`<div class="segmented tabs has-slide" ref=${tabsRef}>
            <${Slide} box=${tabSlide} axis="x" />
            <button
                class=${tab === "chat" ? "on" : ""}
                aria-label=${unread > 0 ? `Chat, ${unread} new` : null}
                onClick=${() => pickTab("chat")}
            >
                Chat${unread > 0 && html`<span class="tab-unread">${unread}</span>`}
            </button>
            <button class=${tab === "pins" ? "on" : ""} onClick=${() => pickTab("pins")}>
                Pinned${pins > 0 ? ` ${pins}` : ""}
            </button>
            <button class=${tab === "notes" ? "on" : ""} onClick=${() => pickTab("notes")}>
                Notes
            </button>
        </div>`
        : null;

    return html`<div class="people-content">
        <${PeopleRoster} />
        <div class="people-tabs-row">
            ${tabs}
            ${
                tab === "chat" &&
                html`<div class="chat-label">
                    <${Icon} name="eye" size=${12} />Side chat · hidden from Pi
                </div>`
            }
        </div>
        <${Collapse} open=${tab === "chat" && Boolean(featured)} ms=${140} animateOnMount=${false}>
            ${() =>
                featured &&
                html`<button
                    class="people-pin"
                    onClick=${() => (featured.entryId !== undefined ? jumpToEntry(featured.entryId) : setHighlight(featured.chatId))}
                >
                    <${Icon} name="pin" size=${13} />
                    <span><b>Pinned by ${pinnedBy}</b> · ${featured.text}</span>
                </button>`}
        <//>
        <div
            key=${tab}
            class=${`people-tab-stage ${switched ? "switched" : ""}`}
        >
            ${
                tab === "chat" &&
                html`<${ChatTab}
                    key=${highlight ?? "chat"}
                    highlight=${highlight}
                    focus=${focus}
                    leaving=${leaving}
                />`
            }
            ${
                tab === "pins" &&
                html`<${PinsTab}
                    onShowChat=${(chatId) => {
                        setHighlight(chatId);
                        pickTab("chat");
                    }}
                />`
            }
            ${tab === "notes" && html`<${NotesTab} />`}
        </div>
    </div>`;
}

export function ChatSheet() {
    // While the sheet animates out, the store has no sheet any more.
    const sheet = store.state.sheet ?? {};
    const closing = Boolean(useContext(SheetInfo)?.closing);

    return html`<${Sheet}
        title="People"
        className="people-sheet"
        size="list"
        onClose=${closeSheet}
        actions=${html`<span class="people-count">${store.state.presence.length}</span>`}
    >
        <${PeopleTabs} ask=${sheet} focus=${true} leaving=${closing} />
    <//>`;
}

// The panel's own controls go as it closes: the focus must not stay on them.
function focusOpener() {
    const opener = [
        ...document.querySelectorAll(".topbar .people-button, .topbar .navigation-trigger"),
    ].find((element) => element.offsetParent !== null);

    if (opener) {
        opener.focus();
    } else {
        document.activeElement?.blur();
    }
}

function closeFromPanel() {
    closePeople();
    requestAnimationFrame(focusOpener);
}

/** Esc in the panel never counts toward the two that stop Pi. */
function keepEscape(event) {
    if (event.key !== "Escape" || event.defaultPrevented) {
        return;
    }

    event.preventDefault();

    if (event.currentTarget.contains(document.activeElement)) {
        focusOpener();
    }
}

/** The last request to show the People panel that it answered. Outlives the panel: coming back to it is no request. */
let answeredAsk = 0;

/**
 * Wide screens: the People sheet as a window of its own beside the conversation, sliding in from the right. Each request
 * to show it (a pin, a link, Discuss) starts it afresh on what it asked for, with the caret in the chat; another session,
 * or the panel coming back after the home screen or a narrow window, starts it afresh too, but leaves the caret be.
 */
export function PeoplePanel({ leaving = false }) {
    const { peopleAsk, conversationId } = store.state;
    const focus = peopleAsk.n > answeredAsk;

    useEffect(() => {
        answeredAsk = peopleAsk.n;
    });

    // Docked or not, it is the one screen: a person's own frame around it shows in both.
    const screen = screenInfo("core", "sheet", "chat");
    const people = html`<${PeopleTabs}
        key=${`${conversationId}:${peopleAsk.n}`}
        ask=${peopleAsk}
        focus=${focus}
        leaving=${leaving}
    />`;

    return html`<section
        class=${`people window ${leaving ? "leaving" : ""}`}
        data-part="people-panel"
        data-state=${leaving ? "closing" : undefined}
        aria-label="People"
        inert=${leaving}
        onKeyDown=${keepEscape}
    >
        <header class="people-head">
            <h2>People</h2>
            <span class="people-count">${store.state.presence.length}</span>
            <${ResetView} type="chat" />
            <button
                class="icon-button"
                aria-label="Close the People panel"
                title="Close"
                onClick=${closeFromPanel}
            >
                <${Icon} name="close" />
            </button>
        </header>
        <div class="sheet-body">
            ${screenBody(screen, () => people, {
                module: "core",
                kind: "sheet",
                id: "chat",
                title: screen.title,
                close: closeFromPanel,
                instance: peopleAsk,
                current: () => store.state.peopleOpen && store.state.peopleAsk === peopleAsk,
            })}
        </div>
    </section>`;
}
