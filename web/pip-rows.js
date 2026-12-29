// PiP's conversation as rows that a view can draw (`model.rows` of the view `pip`): what each one is, in words. What came
// from outside stays plain data, never Markdown. A message's files are a part of the app's (`files`), so no view needs
// their paths.
import { OUTCOME_NOTE, pipReport } from "./agent-messages.js";
import { linkPipSessions } from "./pip.js";
import { splitQuote } from "./quote-text.js";
import { isRow, store } from "./store.js";
import { itemsOf, says, summarize } from "./turns.js";
import {
    attachedPictureSrc,
    entryImageUrl,
    html,
    readable,
    splitAttachments,
    Thumb,
} from "./ui.js";

/** How many of PiP's newest rows the panel shows: it is for the moment, and the full conversation is a tap away. */
const ROWS = 80;
const REPORT = "[report] ";
const SCHEDULED = "[scheduled] ";
/**
 * What came from outside, as PiP gets it: a post to one of the person's webhooks (`hooks.ts`), or what happened on a
 * repository they watch (`repo-watches.ts`). Which one, then the instructions and what came.
 */
const WEBHOOK = /^\[via webhook ([^\]\n]{1,300})\] /;
const REPO_WATCH = /^\[via watch ([^\]\n]{1,300})\] /;
/** Who sent a message, as the server writes it at the start when several people use Pi (`FROM_PREFIX`). */
const FROM = /^\[from: [^\]\n]{1,60}\] /;

/**
 * A webhook's post or a watch's news for reading: the person's instructions, and what came as plain text (never
 * Markdown: it is anyone's), without the note to PiP about it.
 */
function post(text) {
    const body = text.replace(
        /\n?What came between <(?:webhook-payload|github-event)> tags[^\n]*$/,
        "",
    );
    const data = /<(webhook-payload|github-event)[^>]*>\n?([\s\S]*?)\n?<\/\1>/.exec(body);

    return data
        ? { text: body.slice(0, data.index).trim(), data: readable(data[2]) }
        : { text: body, data: null };
}

/**
 * A message's list of attached files (`splitAttachments`). Uploaded names can contain commas or parentheses: find the
 * name repeated at the end of its saved path.
 */
function attachedFiles(block) {
    if (block === undefined) {
        return [];
    }

    return block.split("\n").flatMap((line) => {
        const suffix = /^- (.*), ([^,]*), (\d+) bytes\)( \[Image: .*)?$/.exec(line);

        if (!suffix) {
            return [];
        }

        const candidates = [...suffix[1].matchAll(/ \(/g)].map((separator) => ({
            path: suffix[1].slice(0, separator.index),
            name: suffix[1].slice(separator.index + 2),
            mime: suffix[2],
            size: Number(suffix[3]),
            noted: suffix[4] !== undefined,
        }));
        const file = candidates.find((candidate) => candidate.path.endsWith(candidate.name));

        return file ? [file] : [];
    });
}

/** What was attached to a message: null, or how to draw it. */
function attached(entry, block, conversationId) {
    // Uploaded pictures also remain readable when the chosen model cannot take inline images.
    const files = attachedFiles(block);
    // A browser cannot show a HEIC photo: it shows the JPEG the model got, or goes as a file.
    const pictures = files.flatMap((file) => {
        const src = attachedPictureSrc(file, files, entry, conversationId);

        return src === null ? [] : [{ file, src }];
    });
    const others = files.filter((file) => !pictures.some((picture) => picture.file === file));

    if (others.length === 0 && pictures.length === 0 && !(entry.images > 0)) {
        return null;
    }

    return () =>
        html`${
            others.length > 0 &&
            html`<div class="attachments">
                ${others.map((file) => html`<span class="chip">📎 ${file.name}</span>`)}
            </div>`
        }${
            (pictures.length > 0 || entry.images > 0) &&
            html`<div class="thumbs">
                ${
                    pictures.length > 0
                        ? pictures.map(
                              ({ file, src }) => html`<${Thumb} src=${src} alt=${file.name} />`,
                          )
                        : Array.from(
                              { length: entry.images },
                              (_, index) => html`<${Thumb}
                                  src=${entryImageUrl(entry.id, index, conversationId)}
                                  alt=${`Image ${index + 1}`}
                              />`,
                          )
                }
            </div>`
        }`;
}

/** What a person, or something on their behalf, sent to PiP. */
function sent(entry, conversationId) {
    // Reports, posts, and scheduled messages whole: what came from outside may hold anything, an attachment heading too,
    // and is read only as the plain data it is.
    const body = entry.text.replace(FROM, "");

    if (body.startsWith(REPORT)) {
        const { text, outcome } = pipReport(body.slice(REPORT.length));

        return {
            kind: "report",
            label: "Report",
            text: linkPipSessions(text),
            data: null,
            outcome: outcome
                ? Object.freeze({ id: outcome.key, label: outcome.label, note: OUTCOME_NOTE })
                : null,
        };
    }

    const hook = WEBHOOK.exec(body);
    const watched = hook ? null : REPO_WATCH.exec(body);
    const outside = hook ?? watched;

    if (outside) {
        const { text, data } = post(body.slice(outside[0].length));

        return {
            kind: "report",
            label: `${watched ? "GitHub" : "Webhook"}: ${outside[1]}`,
            text: linkPipSessions(text),
            data,
            outcome: null,
        };
    }

    if (body.startsWith(SCHEDULED)) {
        return { kind: "event", text: body.slice(SCHEDULED.length), scheduled: true };
    }

    const [text, block] = splitAttachments(body);
    // A passage asked about (Ask PiP) shows as a quote above the words, as in a session.
    const quote = splitQuote(text);

    return {
        kind: "message",
        text: quote ? quote.rest : text,
        quote: quote ? quote.passage : null,
        draw: attached(entry, block, conversationId),
    };
}

/** One of a conversation's items (`itemsOf`) as a row, or null when it says nothing here. */
function rowOf(item, live, conversationId) {
    if (item.type === "row") {
        const { entry } = item;

        if (entry.kind === "user") {
            return sent(entry, conversationId);
        }

        const line = {
            reset: "Fresh start",
            compaction: "Earlier messages summarized",
            note: `${entry.name} ${entry.text}`,
        }[entry.kind];

        return line === undefined ? null : { kind: "event", text: line, scheduled: false };
    }

    // A page it showed in a reply (an old `artifact_inline` call): in this panel, a line like its other work.
    if (item.type === "inline") {
        return { kind: "work", text: summarize([item.step], false), live: false };
    }

    if (item.type === "activity") {
        const last = item.steps.at(-1);
        const thinking = last?.streaming && last.block.type === "thinking";

        return { kind: "work", text: summarize(item.steps, thinking), live };
    }

    if (item.type === "reply") {
        const { entry, blocks } = item;

        return {
            kind: "answer",
            text: linkPipSessions(blocks.map((each) => each.block.text).join("\n\n")),
            growing: blocks.some((each) => each.growing),
            stopped: entry?.stopReason === "aborted",
            error:
                entry?.stopReason === "error" ? (entry.error ?? "The model request failed.") : null,
        };
    }

    return null;
}

/** When PiP takes a message that waits: a steer at its next pause, a queued one when it finishes its work. */
const waitsUntil = (item, busy) =>
    !busy
        ? "Waiting for PiP"
        : item.mode === "steer"
          ? "PiP reads this at its next pause"
          : "PiP reads this when it finishes";

/** Your messages in `view` (PiP's) that wait while PiP works: shown at once, as waiting, until PiP takes them. */
export function waitingRows(view, busy) {
    const me = store.state.me;

    return (view.inbox ?? [])
        .filter((item) => item.by === me?.id && (item.mode === "steer" || item.mode === "followUp"))
        .map((item) =>
            Object.freeze({
                key: `pending-${item.id}`,
                kind: "waiting",
                text:
                    typeof item.label === "string" && item.label !== ""
                        ? `▸ ${item.label}${item.summary ? `: ${item.summary}` : ""}`
                        : (item.text ?? "").replace(FROM, ""),
                note: waitsUntil(item, busy),
            }),
        );
}

/** The rows of PiP's conversation in `view`, oldest first, and the parts that draw a message's files, by name. */
export function pipRows(view, conversationId, busy) {
    const entries = view.order
        .map((id) => view.entries.get(id))
        .filter((entry) => entry && isRow(entry))
        .slice(-ROWS);
    const blocks = view.live.generation?.message?.blocks ?? [];
    const items = itemsOf(entries, blocks.length > 0 ? { kind: "assistant", blocks } : null);
    const parts = {};
    const rows = items.flatMap((item, index) => {
        const row = rowOf(item, busy && index === items.length - 1, conversationId);

        if (row === null) {
            return [];
        }

        const { draw, ...facts } = row;
        const key = String(item.key);

        if (facts.kind === "message") {
            facts.files = draw ? `files:${key}` : null;

            if (draw) {
                parts[facts.files] = draw;
            }
        }

        return [Object.freeze({ key, ...facts })];
    });

    if (busy && !blocks.some(says) && items.at(-1)?.type !== "activity") {
        rows.push(Object.freeze({ key: "thinking", kind: "work", text: "Thinking", live: true }));
    }

    return {
        /** Nothing was said since the last fresh start, and nothing is on its way. */
        empty: entries.length === 0 && !busy,
        stored: entries.length > 0,
        rows: Object.freeze([...rows, ...waitingRows(view, busy)]),
        parts,
    };
}
