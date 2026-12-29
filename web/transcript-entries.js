// The transcript's other rows: Pi's answers, as the facts and controls that their view gets (the app's own items of the
// `reply` slot), a turn that failed and how to recover, dividers, the cards of extensions' commands and of `!` commands
// (also those still running), and `EntryView`, which draws a stored entry that is not Pi's answer.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { jumpToHistoricalEntry } from "./chat.js";
import { resendable } from "./entry-presentation.js";
import { setSummaryOpen, summaryOpen } from "./open-summaries.js";
import { fromServer } from "./seen.js";
import { defineItem, layoutItems, slotItems } from "./slots.js";
import { actions, attempt, canSteer, collab, discuss, notify, openSheet, store } from "./store.js";
import { says } from "./turns.js";
import {
    copyText,
    html,
    Icon,
    Markdown,
    plainText,
    replyText,
    Spinner,
    usePresence,
    writtenText,
} from "./ui.js";
import { clock, inSession, openTranscriptEntry } from "./transcript-shared.js";
import { runText } from "./transcript-views.js";
import { renderDefault, renderView } from "./views.js";
import { UserEntry } from "./transcript-messages.js";
import { openWidget } from "./widget-target.js";

// ─── Pi's words ───────────────────────────────────────────────────────────────────────

// The actions under Pi's answers, after its reactions: the app's own items of the `reply` slot (slots.js), which a
// person can hide and reorder in Appearance, with extensions' before More, which stays last. Each gets the answer
// (`entry`, its `text`), whether it is pinned, and the reaction picker's state.
defineItem("reply", {
    id: "core:time",
    label: "Message time",
    order: 0,
    render: ({ entry }) => {
        if (!entry.at) {
            return null;
        }

        const at = new Date(fromServer(entry.at));

        return html`<time class="muted" dateTime=${at.toISOString()} title=${at.toLocaleString()}>
            ${clock(entry.at)}
        </time>`;
    },
});

function ReactionPicker({ open, trigger, dismiss, react }) {
    const [shown, leaving] = usePresence(open || null, 140);
    const picker = useRef(null);

    useBack(open, () => {
        if (picker.current?.contains(document.activeElement)) {
            trigger.current.focus({ preventScroll: true });
        }

        dismiss(false);
    });
    useLayoutEffect(() => {
        if (!open) {
            return;
        }

        const menu = picker.current;
        const button = trigger.current;
        const chat = button.closest(".scroller");

        const outside = (event) => {
            if (!button.parentElement.contains(event.target)) {
                dismiss(false);
            }
        };

        const place = () => {
            const parent = menu.offsetParent;

            if (!parent) {
                dismiss(false);

                return;
            }

            const box = chat.getBoundingClientRect();
            const host = parent.getBoundingClientRect();
            const anchor = button.getBoundingClientRect();
            const left = box.left + chat.clientLeft + 8;
            const right = left + chat.clientWidth - 16;
            const top = Math.max(0, box.top) + 4;
            const bottom = Math.min(innerHeight, box.bottom) - 4;

            if (anchor.bottom <= top || anchor.top >= bottom) {
                dismiss(false);

                return;
            }

            menu.style.maxWidth = `${right - left}px`;
            const width = menu.offsetWidth;
            const height = menu.offsetHeight;
            const above = anchor.top - 6 - height;
            const below = anchor.bottom + 6;
            let x = anchor.left;
            let y = above;
            let side = "above";

            if (above < top) {
                if (below + height > bottom && anchor.right + 6 + width <= right) {
                    x = anchor.right + 6;
                    y = anchor.top + (anchor.height - height) / 2;
                    side = "beside";
                } else {
                    y = below;
                    side = "below";
                }
            }

            menu.dataset.placement = side;
            menu.style.left = `${Math.max(left, Math.min(x, right - width)) - host.left}px`;
            menu.style.top = `${Math.max(top, Math.min(y, bottom - height)) - host.top}px`;
        };

        const observer = new ResizeObserver(place);

        place();
        observer.observe(chat);
        observer.observe(menu);
        observer.observe(button.closest(".answer-actions"));
        chat.addEventListener("scroll", place, { passive: true });
        document.addEventListener("pointerdown", outside, true);

        return () => {
            observer.disconnect();
            chat.removeEventListener("scroll", place);
            document.removeEventListener("pointerdown", outside, true);
        };
    }, [open]);

    return (
        shown &&
        html`<span
        class="reaction-picker"
        ref=${picker}
        role="group"
        aria-label="Choose a reaction"
        data-state=${leaving ? "closing" : undefined}
        inert=${leaving}
    >
        ${(store.state.server?.reactions ?? []).map(
            (emoji) => html`<button onClick=${(event) => react(emoji, event)}>${emoji}</button>`,
        )}
    </span>`
    );
}

defineItem("reply", {
    id: "core:react",
    label: "React",
    order: 100,
    render: ({ picking, setPicking, react, reactionButton }) =>
        html`<span
            class="reaction-host answer-tool"
            onKeyDown=${(event) => {
                if (picking && event.key === "Escape" && !event.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    setPicking(false);
                    reactionButton.current.focus({ preventScroll: true });
                }
            }}
            onBlurCapture=${(event) => {
                const next = event.relatedTarget;

                if (picking && next && !event.currentTarget.contains(next)) {
                    setPicking(false);
                }
            }}
        >
            <button
                ref=${reactionButton}
                class="reaction add"
                aria-label="React"
                aria-expanded=${Boolean(picking)}
                title="React"
                onClick=${() => setPicking(!picking)}
            >
                <${Icon}
                    size=${18}
                    path="M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 10h.01M15 10h.01M8 14a5 5 0 0 0 8 0"
                />
            </button>
            ${picking !== null && html`<${ReactionPicker} open=${picking} trigger=${reactionButton} dismiss=${setPicking} react=${react} />`}
        </span>`,
});
defineItem("reply", {
    id: "core:discuss",
    label: "Discuss",
    order: 200,
    render: ({ entry, text }) =>
        html`<button
            class="answer-tool"
            aria-label="Discuss"
            title="Discuss"
            onClick=${() => discuss(entry.id, plainText(text).replace(/\s+/g, " ").slice(0, 280))}
        >
            <${Icon} name="chat" size=${18} />
        </button>`,
});
defineItem("reply", {
    id: "core:pin",
    label: "Pin",
    order: 300,
    render: ({ entry, pinned }) =>
        html`<button
            class="answer-tool answer-pin"
            aria-label="Pin"
            aria-pressed=${pinned}
            title=${pinned ? "Unpin" : "Pin"}
            onClick=${() => attempt(() => actions.pin({ entryId: entry.id }))}
        >
            <${Icon} name="pin" size=${19} />
        </button>`,
});

function CopyAnswer({ text }) {
    const [copied, setCopied] = useState(false);
    const timer = useRef(null);

    useEffect(() => () => clearTimeout(timer.current), []);

    return html`<button
        class="answer-tool answer-copy"
        aria-label="Copy answer"
        title="Copy answer"
        data-copied=${copied || undefined}
        onClick=${() =>
            copyText(text).then(
                () => {
                    clearTimeout(timer.current);
                    setCopied(true);
                    timer.current = setTimeout(() => setCopied(false), 1500);
                },
                () => notify("error", "Could not copy."),
            )}
    >
        <${Icon} name=${copied ? "check" : "copy"} size=${16} />
        <span aria-live="polite">${copied ? "Copied" : "Copy"}</span>
    </button>`;
}

defineItem("reply", {
    id: "core:copy",
    label: "Copy",
    order: 400,
    render: ({ text }) => html`<${CopyAnswer} text=${text} />`,
});
defineItem("reply", {
    id: "core:more",
    label: "More",
    order: 1000,
    fixed: true,
    render: ({ entry }) =>
        html`<button
            class="answer-tool answer-more"
            aria-label="More"
            aria-haspopup="dialog"
            title="More: fork, retry"
            onClick=${() => openSheet({ type: "message", entryId: entry.id })}
        >
            <${Icon} name="more" size=${18} stroke=${3} />
            <span>More</span>
        </button>`,
});

const CONTEXT_ERROR =
    /context|token limit|too long|maximum context|max_tokens|prompt is too long|exceeds.*limit/i;
const AUTH_ERROR =
    /auth|api[_ ]?key|unauthoriz|forbidden|\b401\b|\b403\b|sign[- ]?in|credential|invalid.*key/i;

/** The last resendable user message text in the active context, for Retry on a failed turn. */
function lastPromptText() {
    const { view } = store.state;

    for (let index = view.order.length - 1; index >= 0; index--) {
        const entry = view.entries.get(view.order[index]);

        if (entry?.kind === "user" && resendable(entry)) {
            const text = writtenText(entry).trim();

            if (text !== "") {
                return text;
            }
        }
    }

    return null;
}

/** Compact inline recovery buttons on the latest stopped or failed turn. */
export function TurnRecovery({ kind, errorText = "" }) {
    const { view, me } = store.state;
    const [working, setWorking] = useState(false);
    const blocked = collab() && view.turns?.on && view.turns.driver !== me?.id;

    if (!canSteer() || view.live?.busy || blocked) {
        return null;
    }

    const run = async (action) => {
        if (working) {
            return;
        }

        setWorking(true);
        await attempt(action);
        setWorking(false);
    };

    if (kind === "stopped") {
        return html`<div class="turn-recovery" data-part="turn-recovery">
            <button
                type="button"
                class="button small"
                disabled=${working}
                onClick=${() => void run(() => actions.submit("Continue", [], "followUp"))}
            >
                Continue <${Icon} name="chevron" size=${14} />
            </button>
        </div>`;
    }

    const retryText = lastPromptText();
    const wantsCompact = CONTEXT_ERROR.test(errorText);
    const wantsProviders = AUTH_ERROR.test(errorText);

    return html`<div class="turn-recovery" data-part="turn-recovery">
        ${
            retryText !== null &&
            html`<button
                type="button"
                class="button small"
                disabled=${working}
                title="Retry by resending the last available prompt text without attachments"
                onClick=${() => void run(() => actions.submit(retryText, [], "followUp"))}
            >
                Resend text only
            </button>`
        }
        <button
            type="button"
            class="button small"
            disabled=${working}
            title="Choose a model for this session without resending anything"
            onClick=${() => openSheet({ type: "model" })}
        >
            Switch model…
        </button>
        ${
            wantsCompact &&
            html`<button
                type="button"
                class="button small"
                disabled=${working}
                title="Ask the model to summarize older messages"
                onClick=${() => void run(() => actions.compact())}
            >
                Compact context
            </button>`
        }
        ${
            wantsProviders &&
            html`<button
                type="button"
                class="button small"
                disabled=${working}
                title="Open provider settings"
                onClick=${() => openSheet({ type: "providers" })}
            >
                Providers…
            </button>`
        }
    </div>`;
}

/** How one of Pi's answers ended, whatever draws it: a failed request or a stop, and what a person can do about it. */
function AnswerEnd({ entry, latest, busy }) {
    const errorText = entry.error || "The model request failed.";

    return html`${
        entry.stopReason === "error" &&
        html`<div class="error-box turn-failure">
            <strong>${entry.error ? "Model request failed" : errorText}</strong>
            ${entry.error && html`<div>${entry.error}</div>`}
            ${latest && !busy && html`<${TurnRecovery} kind="error" errorText=${errorText} />`}
        </div>`
    }
    ${
        entry.stopReason === "aborted" &&
        html`<div class="stopped-end">
            <span class="muted small">Stopped.</span>
            ${latest && !busy && html`<${TurnRecovery} kind="stopped" />`}
        </div>`
    }`;
}

const NO_ITEMS = Object.freeze([]);

/**
 * A run of Pi's words inside its row: the view that this person chose for turns, or the installed one. It gets the
 * blocks, the reactions, and the actions under a finished answer in the person's order, each as a control of its own.
 * A failure or a stop, and the way on from it, show under any view.
 */
export function Answer({ item, conversationId, latest = false, busy = false }) {
    const { view, me, users, server } = store.state;
    const { entry, blocks } = item;
    // Do not install a presence timer or Back layer on every old reply. Null means never opened.
    const [picking, setPicking] = useState(null);
    const reactionButton = useRef(null);
    const ended = entry.stopReason === "error" || entry.stopReason === "aborted";
    // A final answer (not a step between tool calls) with something to say gets reactions and the discuss row.
    const finished =
        item.end && collab() && entry.stopReason !== "toolUse" && entry.blocks.some(says);
    const given = finished ? (view.reactions?.[entry.id] ?? {}) : {};
    const names = (ids) =>
        ids
            .map((id) =>
                id === me?.id ? "you" : (users.find((user) => user.id === id)?.name ?? "someone"),
            )
            .join(", ");

    const react = (emoji, fromPicker) => {
        if (fromPicker?.detail === 0) {
            reactionButton.current.focus({ preventScroll: true });
        }

        setPicking(false);
        attempt(() => actions.react(entry.id, emoji));
    };

    const context = finished && {
        entry,
        text: replyText(entry),
        pinned: (view.pins ?? []).some((pin) => pin.entryId === entry.id),
        picking,
        setPicking,
        react,
        reactionButton,
    };
    const items = finished ? slotItems("reply", context) : NO_ITEMS;
    const reactions = Object.freeze(
        Object.entries(given).map(([emoji, ids]) =>
            Object.freeze({
                emoji,
                count: ids.length,
                mine: ids.includes(me?.id),
                label: `${emoji} ${names(ids)}`,
            }),
        ),
    );

    const describe =
        (part = null) =>
        () => {
            // Under a failure or a stop, the actions come after what the app says of it, so not in the view.
            const under = finished && (!ended || part === "End");

            return {
                model: {
                    conversationId,
                    key: item.key,
                    id: entry.id == null ? null : String(entry.id),
                    part: part === "End" ? "Actions" : part,
                    text: runText(blocks),
                    blocks: Object.freeze(
                        blocks.map(({ block, growing }, index) =>
                            Object.freeze({ key: String(index), text: block.text, growing }),
                        ),
                    ),
                    at: entry.at ?? null,
                    streaming: entry.id == null,
                    latest,
                    end: item.end,
                    items: under ? Object.freeze(items.map(({ id }) => id)) : NO_ITEMS,
                    reactions: under ? reactions : NO_ITEMS,
                    picking: Boolean(picking),
                },
                actions: {
                    open: () => openTranscriptEntry(conversationId, entry.id),
                    react: inSession(conversationId, (emoji) => {
                        if (
                            finished &&
                            (Object.hasOwn(given, emoji) || server?.reactions?.includes(emoji))
                        ) {
                            react(emoji);
                        }
                    }),
                },
                parts: {
                    ...Object.fromEntries(items.map(({ id, node }) => [id, () => node])),
                    Text: () => renderDefault("turn", words, describe("Text")),
                    Actions: () => under && renderDefault("turn", more, describe("Actions")),
                },
                exclusive: items.map(({ id }) => ["Actions", id]),
            };
        };

    // Without a module: the words, and More, which leads to all that can be done with the answer.
    const words = () => html`<${Markdown}
        text=${runText(blocks)}
        class=${entry.id == null ? "streaming" : ""}
        cache=${entry.id != null}
    />`;

    const more = () => {
        const fixed = layoutItems("reply").filter(({ item: each }) => each.fixed);

        return (
            finished &&
            html`<div class="answer-actions" role="group" aria-label="Answer actions">
                ${fixed.map(({ item: each }) => each.render(context))}
            </div>`
        );
    };

    return html`${
        blocks.length > 0 && renderView("turn", () => [words(), !ended && more()], describe())
    }
    ${ended && item.end && html`<${AnswerEnd} entry=${entry} latest=${latest} busy=${busy} />`}
    ${finished && (ended || blocks.length === 0) && renderDefault("turn", more, describe("End"))}`;
}

/**
 * Matches fenced code blocks, inline code spans, or canonical `[src: e#42, e#51 (clipped)]` citation tags.
 * Code blocks and inline code pass through untouched; citations become `#pocket-entry-<id>` links.
 */
const CODE_OR_CITATION =
    /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)|`[^`\n]+`|\[src:\s*((?:e#\d+(?:\s*\(clipped\))?(?:\s*,\s*e#\d+(?:\s*\(clipped\))?)*))\]/g;

const CITATION_ITEM = /^e#(\d+)(\s*\(clipped\))?$/;

/** Transform `[src: e#42, e#51 (clipped)]` citations in a compaction summary into tappable links. */
function linkCompactionCitations(summary) {
    if (typeof summary !== "string" || !summary.includes("[src:")) {
        return { text: summary ?? "", sources: [] };
    }

    const seen = new Map();
    const text = summary.replace(CODE_OR_CITATION, (full, _lead, _fence, group) => {
        if (group === undefined) {
            return full;
        }

        const links = [];

        for (const raw of group.split(",")) {
            const parsed = CITATION_ITEM.exec(raw.trim());

            if (!parsed) {
                continue;
            }

            const id = Number(parsed[1]);
            const clipped = Boolean(parsed[2]);

            if (!Number.isInteger(id) || id <= 0) {
                continue;
            }

            const existing = seen.get(id);

            if (existing === undefined) {
                seen.set(id, { id, clipped });
            } else if (clipped) {
                existing.clipped = true;
            }

            links.push(`[e#${id}${clipped ? " (clipped)" : ""}](#pocket-entry-${id})`);
        }

        return links.length > 0 ? links.join(" ") : full;
    });

    return { text, sources: [...seen.values()] };
}

// Left in, the opening `<summary>` tag starts an HTML block, and the first heading under it shows raw.
function unwrapSummary(summary) {
    return typeof summary === "string"
        ? summary.replace(/^[ \t]*<\/?summary>[ \t]*$/gm, "")
        : summary;
}

function Divider({ entry }) {
    const [, redraw] = useState(0);
    const open = summaryOpen(entry.id);
    const bodyRef = useRef(null);
    const cited = useMemo(
        () =>
            entry.kind === "compaction"
                ? linkCompactionCitations(unwrapSummary(entry.summary))
                : { text: "", sources: [] },
        [entry.kind, entry.summary],
    );

    useEffect(() => {
        if (!open || cited.sources.length === 0 || !bodyRef.current) {
            return;
        }

        for (const link of bodyRef.current.querySelectorAll('a[href^="#pocket-entry-"]')) {
            link.removeAttribute("target");
            link.removeAttribute("rel");
            link.setAttribute("role", "button");
        }
    }, [open, cited.text, cited.sources.length]);

    // A session continued from Pi in the terminal: what is above is Pi's, from that session's file.
    if (entry.kind === "fromPi") {
        return html`<div class="divider" id=${`entry-${entry.id}`}>
            <span>Continued from Pi in the terminal</span>
            <div class="muted small mono">${entry.file}</div>
        </div>`;
    }

    if (entry.kind === "reset") {
        return html`<div class="divider" id=${`entry-${entry.id}`}>
            <span>New context</span>
            ${entry.text && html`<div class="divider-body"><${Markdown} text=${entry.text} /></div>`}
        </div>`;
    }

    const activateCitation = (event) => {
        const link = event.target?.closest?.('a[href^="#pocket-entry-"]');

        if (!link) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        const id = Number(link.getAttribute("href").slice("#pocket-entry-".length));

        if (Number.isInteger(id) && id > 0) {
            void jumpToHistoricalEntry(id);
        }
    };

    const onBodyKeyDown = (event) => {
        if (event.key !== " ") {
            return;
        }

        activateCitation(event);
    };

    return html`<div class="divider" id=${`entry-${entry.id}`}>
        <button
            class="link"
            onClick=${() => {
                setSummaryOpen(entry.id, !open);
                redraw((count) => count + 1);
            }}
        >
            Context compacted ${open ? "▾" : "▸"}
        </button>
        ${
            open &&
            html`<div
                class="divider-body"
                ref=${bodyRef}
                onClick=${activateCitation}
                onKeyDown=${onBodyKeyDown}
            >
                <${Markdown} text=${cited.text} />
                ${
                    cited.sources.length > 0 &&
                    html`<div class="evidence-footer">
                        <div class="evidence-hint">
                            Cited sources (${cited.sources.length}) — tap any e#id to jump to the original turn
                        </div>
                        <div class="recall-sources">
                            ${cited.sources.map(
                                ({ id, clipped }) => html`<button
                                    type="button"
                                    class="evidence-chip"
                                    onClick=${() => void jumpToHistoricalEntry(id)}
                                >
                                    <span class="mono">e#${id}</span>
                                    ${clipped && html`<span class="evidence-badge">clipped</span>`}
                                </button>`,
                            )}
                        </div>
                    </div>`
                }
            </div>`
        }
    </div>`;
}

/** How a command someone ran ended, when that is worth saying. */
const SHELL_ENDS = {
    timeout: "timed out",
    failed: "could not run",
    interrupted: "cut off by a restart",
    stopped: "stopped",
};

/** How many of a command's last lines show before "Show all". */
const SHELL_LINES = 12;

/**
 * What a command printed, as a card: a `!` command's, or an extension command's card. A long output shows its last lines
 * until opened, and one the server cut short loads in full on a tap.
 */
function OutputCard({ entry, command, meta, failed = false, longCommand = false, copy = false }) {
    const [open, setOpen] = useState(false);
    const [full, setFull] = useState(null);
    const output = (full ?? entry.output).replace(/\s+$/, "");
    const lines = output.split("\n");
    const long = lines.length > SHELL_LINES;
    const clipped = entry.truncated && full === null;
    const whole = async () =>
        full ?? (entry.truncated ? (await actions.fullEntry(entry.id)).output : entry.output);

    return html`<div class="shell-row" id=${`entry-${entry.id}`}>
        <div class=${`shell-card ${failed ? "failed" : ""} ${open ? "open" : ""}`}>
            <div class="shell-head">
                <span class="mono shell-command">${command}</span>
                <span class="muted small">${meta}</span>
            </div>
            ${
                output !== "" &&
                html`<pre class="output">
                    ${long && !open ? `…\n${lines.slice(-SHELL_LINES).join("\n")}` : output}
                </pre>`
            }
            <div class="shell-actions">
                ${
                    (long || longCommand) &&
                    html`<button class="link small" onClick=${() => setOpen(!open)}>
                        ${open ? "Show less" : !long ? "Show all" : clipped ? `Show the last ${lines.length} lines` : `Show all ${lines.length} lines`}
                    </button>`
                }
                ${
                    clipped &&
                    html`<button
                        class="link small"
                        onClick=${() =>
                            attempt(async () => {
                                setFull(await whole());
                                setOpen(true);
                            })}
                    >
                        Load everything
                    </button>`
                }
                ${
                    copy &&
                    (output !== "" || entry.truncated) &&
                    html`<button
                        class="link small"
                        onClick=${() =>
                            attempt(async () => {
                                const text = await whole();

                                setFull(text);
                                await copyText(text);
                                notify("info", "Copied the output.");
                            })}
                    >
                        Copy output
                    </button>`
                }
            </div>
        </div>
    </div>`;
}

/** An extension command's card: text for the people here, never in Pi's context. */
function CommandEntry({ entry }) {
    return html`<${OutputCard}
        entry=${entry}
        command=${`/${entry.command}`}
        meta=${`${entry.name} · not shown to Pi${entry.clipped ? " · only the end is kept" : ""}`}
        copy=${true}
    />`;
}

/** A command someone ran with `!` (or `!!`, which Pi does not see): what it printed, and how it ended. */
function ShellEntry({ entry }) {
    // A long command (a paste in it, say) shows its first lines until opened.
    const longCommand = entry.command.split("\n").length > 3 || entry.command.length > 240;
    const end =
        entry.status === "done"
            ? entry.code === 0
                ? ""
                : `exit ${entry.code}`
            : SHELL_ENDS[entry.status];

    return html`<${OutputCard}
        entry=${entry}
        command=${`$ ${entry.command}`}
        meta=${`${entry.name}${end ? ` · ${end}` : ""}${entry.context ? "" : " · not shown to Pi"}`}
        failed=${Boolean(end)}
        longCommand=${longCommand}
        copy=${true}
    />`;
}

/** Something a person did that Pi was told about, such as undoing a file. */
function NoteEntry({ entry }) {
    return html`<div class="note-line" id=${`entry-${entry.id}`}>
        ${entry.name} ${entry.text}. <span class="muted">Pi was told.</span>
    </div>`;
}

/** An extension's note for Pi (`host.annotateTurns`), never the person's words. */
function TurnNoteEntry({ entry }) {
    const [open, setOpen] = useState(false);

    return html`<div class="note-line turn-note" id=${`entry-${entry.id}`}>
        <span class="muted">Note for Pi from ${entry.source}:</span>
        <button
            class=${`turn-note-text${open ? " open" : ""}`}
            aria-expanded=${open}
            onClick=${() => setOpen(!open)}
        >
            ${entry.text}
        </button>
    </div>`;
}

/** How long a `!` command's row may wait for its entry: past the server's limit for a command, something went wrong. */
export const PENDING_MS = 11 * 60_000;

/** `!` commands this tab started that have no entry yet: still running, or waiting for Pi to finish its turn. */
export function PendingShells({ conversationId, rows }) {
    const pending = store.state.pendingShells.filter(
        (each) =>
            each.conversationId === conversationId &&
            Date.now() - each.at < PENDING_MS &&
            !rows.some((row) => row.kind === "shell" && row.taskId === each.taskId),
    );

    return pending.map(
        (each) => html`<div class="shell-row pending" key=${each.taskId}>
            <div class="shell-card">
                <div class="shell-head">
                    <span class="mono shell-command">$ ${each.command}</span>
                    <span class="muted small"><${Spinner} /> running</span>
                    <button
                        class="button small shell-stop"
                        onClick=${() => attempt(() => actions.stopShell(each.taskId))}
                    >
                        Stop
                    </button>
                </div>
            </div>
        </div>`,
    );
}

export function EntryView({ entry }) {
    const { view, users } = store.state;

    if (entry.kind === "widgetSend") {
        return html`<article class="widget-transcript">
            <div class="widget-row">
                <strong class="grow">${entry.byName} sent from ${entry.name}</strong>
                ${entry.at && html`<span class="muted small">${clock(entry.at)}</span>`}
                <button
                    class="button"
                    onClick=${() => openWidget(entry.thing, entry.version)}
                >Open v${entry.version}</button>
            </div>
            <pre dir="ltr" tabindex="0">${entry.json}</pre>
        </article>`;
    }

    if (entry.kind === "shell") {
        return html`<${ShellEntry} entry=${entry} />`;
    }

    if (entry.kind === "command") {
        return html`<${CommandEntry} entry=${entry} />`;
    }

    if (entry.kind === "note") {
        return html`<${NoteEntry} entry=${entry} />`;
    }

    if (entry.kind === "turnNote") {
        return html`<${TurnNoteEntry} entry=${entry} />`;
    }

    if (entry.kind === "user") {
        return html`<${UserEntry} entry=${entry} view=${view} users=${users} />`;
    }

    if (entry.kind === "compaction" || entry.kind === "reset" || entry.kind === "fromPi") {
        return html`<${Divider} entry=${entry} />`;
    }

    return null;
}
