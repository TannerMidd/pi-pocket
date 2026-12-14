// The transcript's other rows: the actions under Pi's answers (the app's own items of the `reply` slot), a turn that
// failed and how to recover, dividers, the cards of extensions' commands and of `!` commands (also those still running),
// and `EntryView`, which draws a stored entry that is not Pi's answer.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { jumpToHistoricalEntry } from "./chat.js";
import { resendable } from "./entry-presentation.js";
import { fromServer } from "./seen.js";
import { defineItem, slotItems } from "./slots.js";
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
import { clock, settledFor } from "./transcript-shared.js";
import { UserEntry } from "./transcript-messages.js";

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

/** Keep the choices in the conversation, including for a reply just under the top bar. */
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

/** Under Pi's answers: the message time, reactions, and ways to talk about it with the people here. */
function AnswerActions({ entry, latest }) {
    const { view, me, users } = store.state;
    // Do not install a presence timer or Back layer on every old reply. Null means never opened.
    const [picking, setPicking] = useState(null);
    const reactionButton = useRef(null);
    const reactions = Object.entries(view.reactions?.[entry.id] ?? {});
    const pinned = (view.pins ?? []).some((pin) => pin.entryId === entry.id);
    const text = replyText(entry);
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

    const items = slotItems("reply", {
        entry,
        text,
        pinned,
        picking,
        setPicking,
        react,
        reactionButton,
    });

    return html`<div
        class=${`answer-actions ${latest ? "latest" : ""} ${picking ? "picking" : ""}`}
        role="group"
        aria-label="Answer actions"
        data-part="reply-actions"
    >
        ${
            reactions.length > 0 &&
            html`<div class="answer-reactions">
                ${reactions.map(([emoji, ids]) => {
                    const mine = ids.includes(me?.id);
                    const label = `${emoji} ${names(ids)}`;

                    return html`<button
                        key=${emoji}
                        class=${`reaction ${mine ? "mine" : ""}`}
                        title=${label}
                        aria-label=${label}
                        aria-pressed=${mine}
                        onClick=${() => react(emoji)}
                    >
                        ${emoji} <span>${ids.length}</span>
                    </button>`;
                })}
            </div>`
        }
        ${items.map(({ node }) => node)}
    </div>`;
}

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

/** How one of Pi's answers ended, under its last words: a failed request, a stop, or the answer's actions. */
function AnswerEnd({ entry, latest = false, busy = false }) {
    // A final answer (not a step between tool calls) with something to say gets reactions and the discuss row.
    const answer = collab() && entry.stopReason !== "toolUse" && entry.blocks.some(says);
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
    }
    ${answer && html`<${AnswerActions} entry=${entry} latest=${latest} />`}`;
}

// A highlight paints a slice of a text node without splitting it or changing the selection.
// Keep overlapping arrivals separate even when they share a paragraph and a text node.
const fadeMs = 320;
const inks = [];

if (typeof Highlight === "function" && globalThis.CSS?.highlights && CSS.registerProperty) {
    for (const name of ["reply-ink", "reply-ink-1", "reply-ink-2", "reply-ink-3"]) {
        const marks = new Highlight();

        CSS.highlights.set(name, marks);
        inks.push({ name, marks });
    }
}

/** Markdown replaces the growing block. Put the fades on its new text nodes at their original ages. */
function reveal(md, length, bands, now) {
    const walker = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
    const active = [];
    let node = walker.lastChild();

    // Bound the walk even for a burst of syntax-colored code.
    for (let i = 0; node && length > bands[0].start && i < 32; i++) {
        const offset = length - node.length;

        for (const [index, band] of bands.entries()) {
            const start = Math.max(0, band.start - offset);
            const end = Math.min(node.length, band.end - offset);

            if (start >= end || !node.data.slice(start, end).trim()) {
                continue;
            }

            const parent = node.parentElement;

            if (parent.closest("button, .code-head")) {
                break;
            }

            const { name, marks } = inks[index];
            const range = new StaticRange({
                startContainer: node,
                startOffset: start,
                endContainer: node,
                endOffset: end,
            });
            const fade = parent.animate(
                {
                    [`--${name}`]: [
                        "color-mix(in srgb, currentColor 10%, transparent)",
                        "currentColor",
                    ],
                },
                { duration: fadeMs, easing: "cubic-bezier(0.25, 0.42, 0.34, 1)", fill: "both" },
            );

            const clear = () => {
                marks.delete(range);
                fade.cancel();
            };

            marks.add(range);
            fade.currentTime = now - band.at;
            fade.onfinish = clear;
            fade.oncancel = () => marks.delete(range);
            active.push(clear);
        }

        length = offset;
        node = walker.previousNode();
    }

    return () => {
        for (const clear of active) {
            clear();
        }
    };
}

/** A run of Pi's words: plain prose, and how the answer ended when they are its last. */
export function Reply({ item, conversationId, latest = false, busy = false }) {
    const fresh = settledFor !== null && settledFor === conversationId;
    const { entry, blocks } = item;
    const root = useRef(null);
    const previous = useRef(null);
    const { block, growing } = blocks.at(-1) ?? {};

    useLayoutEffect(() => {
        const before = previous.current;
        const { children } = root.current;
        const md = children[blocks.length - 1];
        const same = before?.count === blocks.length;
        const text = inks.length && (growing || (same && before.text)) ? md?.textContent : null;
        const shown = text?.trimEnd();
        const next = { count: children.length, text: growing && shown, bands: [] };

        // A partial opened from history is the baseline for the next live update.
        previous.current = next;

        if (!fresh) {
            return;
        }

        // A reply can arrive whole. Its actions can also arrive later, on their own.
        for (let i = before?.count ?? 0; i < children.length; i++) {
            if (children[i] === md && growing && inks.length) {
                continue;
            }

            if (children[i].matches(".md, .answer-actions")) {
                children[i].toggleAttribute("data-reply-arrive", true);
            }
        }

        if (!shown) {
            return;
        }

        const now = performance.now();
        const start = same ? before.text : "";

        // Do not fade old words when a closing Markdown delimiter reinterprets them.
        if (!shown.startsWith(start)) {
            return;
        }

        if (same) {
            next.bands = before.bands.filter((band) => now - band.at < fadeMs);
        }

        if (shown.length > start.length) {
            next.bands.push({ start: start.length, end: shown.length, at: now });
            next.bands = next.bands.slice(-inks.length);
        }

        if (next.bands.length) {
            return reveal(md, text.length, next.bands, now);
        }
    }, [blocks.length, block?.text, growing, item.end]);

    return html`<div
        ref=${root}
        class="reply"
        data-part="reply"
        id=${item.anchor ? `entry-${entry.id}` : undefined}
    >
        ${blocks.map(({ block, growing }, index) => {
            // The block still growing changes on every update: caching each version would only push out finished ones.
            return html`<${Markdown}
                key=${index}
                text=${block.text}
                class=${growing ? "streaming" : ""}
                cache=${!growing}
            />`;
        })}
        ${item.end && html`<${AnswerEnd} entry=${entry} latest=${latest} busy=${busy} />`}
    </div>`;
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
    const [open, setOpen] = useState(false);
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
        <button class="link" onClick=${() => setOpen(!open)}>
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
