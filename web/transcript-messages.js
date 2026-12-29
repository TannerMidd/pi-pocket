// A message in the transcript: a person's (with its mentions, quotes, attachments, and presentation), or one the app
// or another session sent for them, shown as its own card.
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
import { quoteParts } from "./quote-text.js";
import { Highlighted } from "./rich.js";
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
import { clock, openTranscriptEntry, settledFor, unrolling } from "./transcript-shared.js";
import { personalPrompt, promptText, SKILL } from "./transcript-views.js";
import { renderView } from "./views.js";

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

        parts.push(
            html`<${MentionedText} text=${text.slice(last, match.index).replace(/\n$/, "")} />`,
        );
        parts.push(html`<div class="fenced-data">
            <div class="fenced-label">${label}</div>
            <pre>${readable(match[3])}</pre>
        </div>`);
        last = match.index + match[0].length;
    }

    parts.push(html`<${MentionedText} text=${text.slice(last).replace(/^\n\n?/, "")} />`);

    return parts;
}

/** An @mention of a file or folder in a message, as the message box writes it. */
const MENTION = /(^|[\s([{])@(?:"([^"\n]+)"|([^\s"]+))/g;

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

/** How a message names a widget (`widgetMention`): shown as its name, which opens it. */
const WIDGET_LINK = /\[([^\]\n]{1,80})\]\(\/\?widget=(thg_[0-9a-f-]{36})\)/g;

/** A message's text with the widgets it names as buttons that open them, and the rest as `FileMentions`. */
function MentionedText({ text }) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(WIDGET_LINK)) {
        parts.push(html`<${FileMentions} text=${text.slice(last, match.index)} />`);
        parts.push(
            html`<button class="file-mention" onClick=${() => openThisWidget(match[2])}>
                ${match[1]}
            </button>`,
        );
        last = match.index + match[0].length;
    }

    parts.push(html`<${FileMentions} text=${text.slice(last)} />`);

    return parts;
}

/** A message's text with its @mentions of files as buttons that open them. Mentions of people stay text. */
function FileMentions({ text }) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(MENTION)) {
        const quoted = match[2] !== undefined;
        const path = quoted ? match[2] : match[3].replace(/[.,;:!?)\]}'`]+$/, "");

        if (!quoted && !/[./]/.test(path)) {
            continue;
        }

        const at = match.index + match[1].length;
        const written = quoted ? `@"${path}"` : `@${path}`;

        parts.push(text.slice(last, at));
        parts.push(
            html`<button
                class="file-mention"
                title=${`Open ${path}`}
                onClick=${() => openFile(path)}
            >
                ${written}
            </button>`,
        );
        last = at + written.length;
    }

    parts.push(text.slice(last));

    return parts;
}

/**
 * Code in a person's message, as Markdown writes it: a ``` fence on lines of its own (with an optional language), or a
 * span on one line, closed by as many backticks as opened it (`a`, ``a ` b``). Only code: the rest of the message
 * stays as typed, so a `*` or a `#` never changes what it says. A fence or a span left open stays text.
 */
const CODE =
    /(^|\n)```([\w+#.-]*)[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)|(?<!`)(`+)(?!`)(.+?)(?<!`)\4(?!`)/g;

/** A person's message with its code shown as code, colored when a fence names its language; the rest as `MentionedText`. */
function CodedText({ text }) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(CODE)) {
        const block = match[4] === undefined;
        // As Markdown does, a span drops one space at each end when it has both: `` `a` `` shows `a`.
        const span = block ? "" : match[5].replace(/^ (.*[^ ].*) $/, "$1");

        if (!block && span.trim() === "") {
            continue;
        }

        // A block is a line of its own: the line breaks around its fence would only add a blank line.
        parts.push(html`<${MentionedText} text=${text.slice(last, match.index)} />`);
        parts.push(
            block
                ? html`<${Highlighted} class="user-code" text=${match[3]} lang=${match[2]} />`
                : html`<code>${span}</code>`,
        );
        last = match.index + match[0].length;

        if (block && text[last] === "\n") {
            last += 1;
        }
    }

    parts.push(html`<${MentionedText} text=${text.slice(last)} />`);

    return parts;
}

/**
 * A person's message: a filled row with a prompt mark, the accent's for your own and the author's color for someone
 * else's, then who sent it and when, and what they wrote. An input a module presents is one line, or an anchor when
 * this browser hides it, until it is opened.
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
        ${written && html`<div class="user-text"><${MentionedText} text=${written} /></div>`}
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

/** A person's message, including one a module presents when this browser shows it open. */
function UserMessage({ entry, view, users }) {
    const authorId = view.authors?.[entry.id];
    // A late author lookup must not start a second entrance.
    const [arrival] = useState(() => {
        if (!settledFor || settledFor !== view.conversation?.id) {
            return "";
        }

        return authorId && authorId === store.state.me?.id ? "sent" : "enter";
    });
    const author =
        authorName(entry.id, view, users) ??
        entry.from ??
        (view.conversation?.kind === "subagent" ? "Main agent" : undefined);
    const [written, attachments] = splitAttachments(entry.text);
    // What an agent or the app sent is a card; nothing a person typed is, whatever it starts with.
    const cards = parseAgentMessage({
        text: entry.text,
        written,
        named: entry.from !== undefined,
        author,
        authored: authorId !== undefined,
    });

    if (cards !== null && cards.length > 0) {
        return html`<${AgentMessage}
            entry=${entry}
            view=${view}
            cards=${cards}
            attachments=${attachments}
            fresh=${arrival !== ""}
        />`;
    }

    // A message through a label that has no card (an unknown envelope): its label and its words as they came.
    const via = authorId === undefined ? VIA.exec(written) : null;
    const sent = via ? written.slice(via[0].length) : written;
    const body = sent;
    // `/skill:name request`: the skill by name, and the request.
    const skill = SKILL.exec(body);
    const name = author;
    // Your own messages take the accent; someone else's, their color; one from someone the app does not know (a name
    // the message carries, the main agent, Pi's own schedule), a quiet one.
    const mark =
        authorId === store.state.me?.id || (authorId === undefined && name === undefined)
            ? "var(--accent)"
            : authorId === undefined
              ? "var(--muted)"
              : personColor(authorId);

    const picture = avatarSrc({ id: authorId });
    const singleLine =
        !body.includes("\n") && !attachments && !entry.images && !entry.files?.length;

    // Who it is from, for themes: you, someone else, or no one the app knows (Pi's schedule, the main agent, a watch or a
    // webhook). A linked session's message is `linked` (`LinkedMessage`).
    const from =
        authorId === undefined ? "other" : authorId === store.state.me?.id ? "me" : "person";

    const header = () => html`<span class="prompt-head" data-part="prompt-head">
        <span
            class="prompt-avatar"
            data-part="author-mark"
            style=${`--who:${mark}`}
            aria-hidden="true"
        >
            ${picture ? html`<img src=${picture} alt="" />` : name ? initials(name) : "›"}
        </span>
        ${name && html`<b class="prompt-author" data-part="prompt-author">${name}</b>`}
        ${
            entry.presentation &&
            html`<span class="presented-tag" data-part="presented-tag">
                ${entry.presentation.label}
            </span>`
        }
        ${entry.at && html`<span class="prompt-time">${clock(entry.at)}</span>`}
        ${via && html`<span class="prompt-time">· via ${via[1]}</span>`}
    </span>`;
    const content = () => html`<div class="prompt-body" data-part="prompt-text">
        ${
            skill &&
            html`<button
                class="chip skill-chip"
                title=${skill[2]}
                onClick=${() => openFile(skill[2])}
            >
                ⚡ ${skill[1]}
            </button>`
        }
        ${
            (skill ? skill[3] : body) &&
            html`<div class="user-text">
                ${
                    via
                        ? html`<${FencedText} text=${body} />`
                        : html`<${QuotedText} text=${skill ? skill[3] : body} />`
                }
            </div>`
        }
        <${MessageExtras} entry=${entry} attachments=${attachments} />
    </div>`;
    const builtIn = () => html`<div
        class=${`prompt tappable ${singleLine ? "single-line" : ""}`}
        data-part="prompt"
        data-from=${from}
        title="Edit, send again, or copy"
        tabindex="0"
        onClick=${(event) => openMessage(event, entry.id)}
        onKeyDown=${(event) => {
            if (
                (event.key === "Enter" || event.key === " ") &&
                event.target === event.currentTarget
            ) {
                event.preventDefault();
                openMessage(event, entry.id);
            }
        }}
    >
        ${header()}
        ${content()}
    </div>`;
    const conversationId = view.conversation.id;
    const prompt = personalPrompt(entry, view.authors)
        ? renderView("message", builtIn, () => ({
              model: {
                  conversationId,
                  id: String(entry.id),
                  text: promptText(body, skill),
                  at: entry.at ?? null,
                  author: name ?? null,
                  mine: from === "me",
                  attached: Boolean(attachments || entry.images || entry.files?.length),
              },
              actions: { open: () => openTranscriptEntry(conversationId, entry.id) },
              parts: { Header: header, Body: content },
          }))
        : builtIn();

    return html`<div
        class=${`user-row ${arrival}`}
        data-part="prompt-row"
        data-entry-kind=${entry.presentation?.entryKind}
        id=${`entry-${entry.id}`}
    >
        ${prompt}
    </div>`;
}

/** A person's message with its quotes (Reply's, or typed as "> …") shown as quotes, each where it was written. */
function QuotedText({ text }) {
    const parts = quoteParts(text);

    if (!parts) {
        return html`<${CodedText} text=${text} />`;
    }

    return parts.map((part) =>
        part.quote === undefined
            ? html`<${CodedText} text=${part.text} />`
            : html`<blockquote class="reply-quote" data-part="reply-quote">${part.quote}</blockquote>`,
    );
}
