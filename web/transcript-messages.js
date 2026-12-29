// A person's message, as the facts and sealed pieces that its view gets, and a plain one for when no module draws it.
// What an agent or the app sent is its own card here, and so is an input that a module presents.
import { openThisWidget } from "./widget-open.js";
import { useEffect, useRef, useState } from "preact/hooks";
import { AgentCard } from "./agent-card.js";
import { agyViewer, openAgyRun } from "./agy-links.js";
import { parseAgentMessage } from "./agent-messages.js";
import { previewSize } from "./composer-drafts.js";
import {
    onPresentationMode,
    onRevealed,
    presentationDraw,
    presentationLine,
    presentationMode,
    wasRevealed,
} from "./entry-presentation.js";
import { avatarSrc, initials, personColor } from "./avatar.js";
import { actions, attempt, navigate, openSheet, store } from "./store.js";
import { openSubagent } from "./subagents.js";
import {
    attachedPictureSrc,
    entryImageUrl,
    html,
    Icon,
    openFile,
    readable,
    splitAttachments,
    Thumb,
} from "./ui.js";
import {
    clock,
    inSession,
    installedPoint,
    openTranscriptEntry,
    settledFor,
    unrolling,
} from "./transcript-shared.js";
import { personalPrompt, promptText, SKILL } from "./transcript-views.js";
import { renderDefault, renderView } from "./views.js";

/** A message the app sent for a person, and what sent it: PiP, a PR watch, a webhook (`submit` in src/server/commands.ts). */
const VIA = /^\[via ([^\]\n]{1,300})\] /;
/** What came from outside in such a message, fenced as data for Pi: a check's log, a webhook's post, GitHub's events. */
const FENCED =
    /<(ci-log|webhook-payload|github-event)((?: [a-z]+="[^"\n]*")*)>\n([\s\S]*?)\n<\/\1>/g;
const FENCE_LABELS = { "webhook-payload": "What was posted", "github-event": "On GitHub" };

/** A message from the app with what it fenced for Pi shown as blocks of its own, named after what each is. */
function FencedText({ text }) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(FENCED)) {
        const name = /"([^"]*)"/.exec(match[2])?.[1];
        const label =
            match[1] === "ci-log"
                ? `Log of ${name ?? "a check"}`
                : match[1] === "github-event"
                  ? `On GitHub${name ? `: ${name}` : ""}`
                  : (name ?? FENCE_LABELS[match[1]]);

        parts.push(html`<${Words} text=${text.slice(last, match.index).replace(/\n$/, "")} />`);
        parts.push(html`<div class="fenced-data">
            <div class="fenced-label">${label}</div>
            <pre>${readable(match[3])}</pre>
        </div>`);
        last = match.index + match[0].length;
    }

    parts.push(html`<${Words} text=${text.slice(last).replace(/^\n\n?/, "")} />`);

    return parts;
}

/** One line of the attachment list the server adds: `- path (name, mime, size bytes)`, then an optional note. */
const ATTACHED = /^- (.*) \(([^,]*), ([^,]*), (\d+) bytes\)( \[Image: .*)?$/;

function parseAttachments(block) {
    return block
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
            const match = ATTACHED.exec(line);

            return match
                ? {
                      path: match[1],
                      name: match[2],
                      mime: match[3],
                      size: Number(match[4]),
                      noted: match[5] !== undefined,
                  }
                : { name: line.replace(/^- /, ""), mime: "" };
        });
}

export function EntryImages({ entryId, count, label }) {
    return html`<div class="thumbs">
        ${Array.from(
            { length: count },
            (_, index) => html`<${Thumb}
                src=${entryImageUrl(entryId, index)}
                alt=${`${label} ${index + 1}`}
            />`,
        )}
    </div>`;
}

/**
 * What a message carries besides its words: files sent along by name, attached pictures as thumbnails, other
 * attachments as chips, and images in the message. `attachments` is the block `splitAttachments` cut off.
 */
function MessageExtras({ entry, attachments }) {
    const files = attachments ? parseAttachments(attachments) : [];
    const pictures = files.flatMap((file) => {
        const src = attachedPictureSrc(file, files, entry);

        return src === null ? [] : [{ file, src }];
    });
    const others = files.filter((file) => !pictures.some((picture) => picture.file === file));

    return html`
        ${
            entry.files?.length > 0 &&
            html`<div class="attachments">
                ${entry.files.map(
                    (path) =>
                        html`<button
                            class="chip"
                            title=${`Sent with the message: ${path}`}
                            onClick=${() => openFile(path)}
                        >
                            📄 ${path.split("/").pop()}
                        </button>`,
                )}
            </div>`
        }
        ${
            pictures.length > 0 &&
            html`<div class="thumbs">
                ${pictures.map(
                    ({ file, src }) => html`<${Thumb}
                        src=${src}
                        alt=${file.name}
                        size=${previewSize(file.path)}
                    />`,
                )}
            </div>`
        }
        ${
            others.length > 0 &&
            html`<div class="attachments">
                ${others.map((file) => html`<span class="chip">📎 ${file.name}</span>`)}
            </div>`
        }
        ${
            entry.images > 0 &&
            !attachments &&
            html`<${EntryImages} entryId=${entry.id} count=${entry.images} label="Image" />`
        }
    `;
}

function authorName(entryId, view, users) {
    const userId = view.authors?.[entryId];

    if (userId) {
        const user = users.find((each) => each.id === userId);

        return user ? user.name : "Someone";
    }

    return undefined;
}

/** Tapping a message opens what can be done with it, unless the tap was on a link, an image, or a button in it, or ended a text selection. */
function openMessage(event, entryId) {
    if (event.target.closest("a, button") || getSelection()?.toString()) {
        return;
    }

    openSheet({ type: "message", entryId });
}

/** What a message's words lead to: only a file or a widget that they name. */
const named = (conversationId, text) => ({
    file: inSession(conversationId, (path) => {
        if (typeof path === "string" && path !== "" && text.includes(path)) {
            openFile(path);
        }
    }),
    widget: inSession(conversationId, (id) => {
        if (typeof id === "string" && id !== "" && text.includes(`](/?widget=${id})`)) {
            openThisWidget(id);
        }
    }),
});

/** Words in a card or a presented input, as the installed conversation draws them in a message. */
function Words({ text }) {
    return installedPoint("text", () => text, {
        text,
        actions: Object.freeze(named(store.state.conversationId, text)),
    });
}

/** Who sent a message, what they wrote, and the cards in it when an agent or the app sent it, or null. */
function readMessage(entry, view, users) {
    const authorId = view.authors?.[entry.id];
    const name =
        authorName(entry.id, view, users) ??
        entry.from ??
        (view.conversation?.kind === "subagent" ? "Main agent" : undefined);
    const [written, attachments] = splitAttachments(entry.text);
    // What an agent or the app sent is a card; nothing a person typed is, whatever it starts with.
    const cards = parseAgentMessage({
        text: entry.text,
        written,
        named: entry.from !== undefined,
        author: name,
        authored: authorId !== undefined,
    });

    return { authorId, name, written, attachments, cards: cards?.length ? cards : null };
}

/** Whether an entry is a message in the page's own frame (`Prompt`), not a row that the app seals (`UserEntry`). */
export const isPrompt = (entry, view, users) =>
    entry.kind === "user" &&
    entry.presentation === undefined &&
    readMessage(entry, view, users).cards === null;

/**
 * What an agent or the app sent, as cards, and an input a module presents: one line, or an anchor when this browser
 * hides it, until it is opened.
 */
export function UserEntry({ entry, view, users }) {
    if (entry.presentation !== undefined) {
        return html`<${PresentedUser} entry=${entry} view=${view} users=${users} />`;
    }

    return html`<${UserMessage} entry=${entry} view=${view} users=${users} />`;
}

/**
 * One presented input: the message, a card of one line (its label, summary, and time) that opens to the text as Pi's
 * groups do, or an anchor Find can still reach.
 */
function PresentedUser({ entry, view, users }) {
    const kind = entry.presentation.entryKind;
    const [fresh] = useState(() => settledFor !== null && settledFor === view.conversation?.id);
    const unrolled = useRef(-Infinity);
    const [mode, setMode] = useState(() => presentationMode(kind));
    const [opened, setOpened] = useState(() => wasRevealed(entry.id));
    const [text, setText] = useState(entry.text);
    const wantsText = mode === "open" || opened;

    // A new copy of the entry (the module changed, or its full text came): show that one.
    useEffect(() => setText(entry.text), [entry.text]);

    useEffect(
        () =>
            onPresentationMode((changed, next) => {
                if (changed !== kind) {
                    return;
                }

                setMode(next);
                setOpened(wasRevealed(entry.id));
            }),
        [kind, entry.id],
    );
    useEffect(
        () =>
            onRevealed((id) => {
                if (id === entry.id) {
                    setOpened(true);
                }
            }),
        [entry.id],
    );
    useEffect(() => {
        if (!wantsText || entry.presentation.clipped === undefined) {
            return;
        }

        let gone = false;

        attempt(async () => {
            const full = await actions.fullEntry(entry.id);

            if (!gone && full?.kind === "user") {
                setText(full.text);
            }
        });

        return () => {
            gone = true;
        };
    }, [wantsText, entry.id, entry.text, entry.presentation.clipped]);

    const draw = presentationDraw(mode, opened);
    const { label, summary } = entry.presentation;

    if (draw === "message") {
        return html`<${UserMessage} entry=${{ ...entry, text }} view=${view} users=${users} />`;
    }

    if (draw === "anchor") {
        return html`<span
            class="entry-anchor presented-hidden"
            id=${`entry-${entry.id}`}
            aria-hidden="true"
        ></span>`;
    }

    const openedText = draw === "text";
    const bodyId = `presented-${entry.id}`;

    return html`<div
        class="user-row"
        data-part="prompt-row"
        data-entry-kind=${kind}
        id=${`entry-${entry.id}`}
    >
        <div
            class=${`presented-input ${openedText ? "open" : ""} ${fresh ? "enter" : ""}`}
            data-part="presented-input"
            data-state=${openedText ? "open" : undefined}
        >
            <div class="presented-bar">
                <button
                    class="presented-head"
                    data-part="presented-head"
                    type="button"
                    aria-expanded=${openedText ? "true" : "false"}
                    aria-controls=${openedText ? bodyId : undefined}
                    title=${presentationLine(label, summary)}
                    onClick=${() => {
                        unrolled.current = openedText ? -Infinity : performance.now();
                        setOpened(!openedText);
                    }}
                >
                    <${Icon} name="chevron" size=${14} class="chev" part="presented-chevron" />
                    <span class="presented-line">
                        <span class="presented-label">${label}</span>
                        ${summary && html`<span class="presented-summary"> · ${summary}</span>`}
                    </span>
                    ${entry.at && html`<span class="presented-time">${clock(entry.at)}</span>`}
                </button>
                <button
                    class="presented-more"
                    data-part="presented-more"
                    type="button"
                    aria-label=${`${label}: show, fold, or hide, copy, and more`}
                    title="Show, fold, or hide inputs like this; copy, and more"
                    onClick=${() => openSheet({ type: "message", entryId: entry.id })}
                >
                    <${Icon} name="more" size=${16} />
                </button>
            </div>
            ${
                openedText &&
                html`<div
                    class=${`presented-body tappable ${unrolling(unrolled)}`}
                    id=${bodyId}
                    data-part="prompt-text"
                    onClick=${(event) => openMessage(event, entry.id)}
                >
                    <${PresentedText} entry=${entry} text=${text} />
                </div>`
            }
        </div>
    </div>`;
}

/** A presented input's opened text: its words, then what it carries, as a message shows them. */
function PresentedText({ entry, text }) {
    const [written, attachments] = splitAttachments(text);

    return html`
        ${written && html`<div class="user-text"><${Words} text=${written} /></div>`}
        <${MessageExtras} entry=${entry} attachments=${attachments} />
    `;
}

/**
 * A message from an agent or the app: a card for each report or task in it (`AgentCard`). A card names a linked
 * session by its title (`linkedPeers`, and the sessions this person sees), never its address, and opens it when this
 * person may; Show raw, and a tap, open the message sheet with the exact text Pi received.
 */
function AgentMessage({ entry, view, cards, attachments, fresh }) {
    const time = entry.at ? clock(entry.at) : undefined;
    const raw = () => openSheet({ type: "message", entryId: entry.id });

    const draw = (card, index) => {
        // A linked session is named by its title, from the view's `linkedPeers` and the sessions this person sees,
        // never by its address.
        const peer =
            card.address === undefined
                ? undefined
                : store.state.sessions.find((each) => each.id === view.linkedPeers?.[card.address]);
        const child =
            card.subagent === undefined
                ? undefined
                : view.subagents.find((agent) => agent.name === card.subagent);
        const title = peer ? (peer.title ?? "New session") : undefined;
        const go = peer
            ? { label: `Open ${title}`, run: () => navigate(peer.id) }
            : child
              ? {
                    label: `Open ${card.subagent}`,
                    run: () => openSubagent(child.conversationId),
                }
              : card.agyRun && agyViewer()
                ? {
                      label: card.agyHasReport
                          ? `Open the report of Antigravity run ${card.agyRun}`
                          : `Open Antigravity run ${card.agyRun}`,
                      text: card.agyHasReport ? "Open report" : "Open run",
                      run: () =>
                          openAgyRun(
                              view.conversation?.id,
                              card.agyRun,
                              card.agyHasReport ? "report" : undefined,
                          ),
                  }
                : undefined;

        return html`<${AgentCard}
            key=${index}
            card=${card}
            id=${`${entry.id}-${index}`}
            time=${time}
            who=${card.address === undefined ? card.name : (title ?? "A session you cannot open")}
            unknown=${card.address === undefined ? card.unknown : title === undefined}
            go=${go}
            extras=${
                index === 0
                    ? html`<${MessageExtras} entry=${entry} attachments=${attachments} />`
                    : undefined
            }
            onRaw=${raw}
            renderFenced=${(text) => html`<${FencedText} text=${text} />`}
        />`;
    };

    return html`<div
        class=${`user-row acard-row ${fresh ? "enter" : ""}`}
        data-part="prompt-row"
        data-entry-kind=${entry.presentation?.entryKind}
        id=${`entry-${entry.id}`}
    >
        ${
            cards.length === 1
                ? draw(cards[0], 0)
                : html`<div class="acard-group">${cards.map(draw)}</div>`
        }
    </div>`;
}

/** A message in a row of the app's own: its cards, or one that a module presents and this browser shows open. */
function UserMessage({ entry, view, users }) {
    const { authorId, attachments, cards } = readMessage(entry, view, users);
    // A late author lookup must not start a second entrance.
    const [arrival] = useState(() => {
        if (!settledFor || settledFor !== view.conversation?.id) {
            return "";
        }

        return authorId && authorId === store.state.me?.id ? "sent" : "enter";
    });

    if (cards !== null) {
        return html`<${AgentMessage}
            entry=${entry}
            view=${view}
            cards=${cards}
            attachments=${attachments}
            fresh=${arrival !== ""}
        />`;
    }

    return html`<div
        class=${`user-row ${arrival}`}
        data-part="prompt-row"
        data-entry-kind=${entry.presentation?.entryKind}
        id=${`entry-${entry.id}`}
    >
        <${Prompt} entry=${entry} view=${view} users=${users} />
    </div>`;
}

/**
 * A message inside its row: the view that this person chose for messages, for one that a person wrote. For any other,
 * the installed one: a view of their own never gets words that someone else put in a person's place.
 */
export function Prompt({ entry, view, users }) {
    const { authorId, name, written, attachments } = readMessage(entry, view, users);
    const me = store.state.me?.id;
    const conversationId = view.conversation.id;
    // A message through a label that has no card (an unknown envelope): its label and its words as they came.
    const via = authorId === undefined ? VIA.exec(written) : null;
    const body = via ? written.slice(via[0].length) : written;
    const skill = SKILL.exec(body);
    const text = via ? "" : promptText(body, skill);

    const model = {
        conversationId,
        id: String(entry.id),
        text,
        at: entry.at ?? null,
        time: entry.at ? clock(entry.at) : null,
        author: name ?? null,
        mine: authorId !== undefined && authorId === me,
        // Who it is from, for themes: you, someone else, or no one the app knows (Pi's schedule, the main agent, a
        // watch or a webhook).
        from: authorId === undefined ? "other" : authorId === me ? "me" : "person",
        // Your own messages take the accent; someone else's, their color; one from someone the app does not know (a
        // name the message carries, the main agent, Pi's own schedule), a quiet one.
        color:
            authorId === me || (authorId === undefined && name === undefined)
                ? "var(--accent)"
                : authorId === undefined
                  ? "var(--muted)"
                  : personColor(authorId),
        initials: name ? initials(name) : null,
        picture: avatarSrc({ id: authorId }) ?? null,
        label: entry.presentation?.label ?? null,
        via: via?.[1] ?? null,
        skill: skill?.[1] ?? null,
        multiline: body.includes("\n"),
        attached: Boolean(attachments || entry.images || entry.files?.length),
    };
    const actions = {
        open: () => openTranscriptEntry(conversationId, entry.id),
        ...named(conversationId, text),
    };
    const files = () => html`<${MessageExtras} entry=${entry} attachments=${attachments} />`;
    // Sealed: a path, or what came from outside, stays out of the model.
    const sealed = {
        Files: files,
        Skill: () =>
            skill &&
            html`<button
                class="chip skill-chip"
                title=${skill[2]}
                onClick=${() => openFile(skill[2])}
            >
                ⚡ ${skill[1]}
            </button>`,
        Words: () => via && html`<${FencedText} text=${body} />`,
    };

    const describe =
        (part = null) =>
        () => ({
            model: { ...model, part },
            actions,
            parts: { Header: piece("Header"), Body: piece("Body"), ...sealed },
            exclusive: Object.keys(sealed).map((each) => ["Body", each]),
        });
    // The pieces that a view had before the app's message was a module, as the installed one draws them.
    const piece = (part) => () => renderDefault("message", () => plain(part), describe(part));

    /** Without a module: who wrote it, the words as they are, the files, and the way to the message's own sheet. */
    const plain = (part) => {
        const head = name && html`<b class="prompt-author">${name}</b>`;
        const content = html`<div class="prompt-body" data-part="prompt-text">
            <div class="user-text">${via ? body : text}</div>
            ${files()}
        </div>`;
        const tap = (event) => openMessage(event, entry.id);

        return part === "Header"
            ? head
            : part === "Body"
              ? content
              : html`<div
                    class="prompt tappable"
                    data-part="prompt"
                    data-from=${model.from}
                    tabindex="0"
                    onClick=${tap}
                    onKeyDown=${(event) => {
                        if (event.key === "Enter" && event.target === event.currentTarget) {
                            tap(event);
                        }
                    }}
                >
                    ${head}${content}
                </div>`;
    };

    const draw = personalPrompt(entry, view.authors) ? renderView : renderDefault;

    return draw("message", () => plain(), describe());
}
