// What Pi did: its thinking and tool calls, a line each on a timeline, folded into groups that open. It hears which
// answer a jump asked to see (`pocket:reveal`).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { activityOpen } from "./activity-fold.js";
import { agyRunOfCall, agyViewer, openAgyRun } from "./agy-links.js";
import { noteRevealed } from "./entry-presentation.js";
import { layoutItems } from "./slots.js";
import { argsText, callFacts, callView, describeCall, describersRevision } from "./calls.js";
import { jumpToHistoricalEntry } from "./chat.js";
import { DiffBlock } from "./diff.js";
import { fromServer } from "./seen.js";
import { Highlighted, InlineArtifact } from "./rich.js";
import { SurfaceCard } from "./surfaces.js";
import { WidgetCard } from "./widget-card.js";
import { actions, attempt, notify, openSheet, store } from "./store.js";
import { openSubagent, stateOf } from "./subagents.js";
import { prefs } from "./theme.js";
import {
    activityStep,
    diffCounts,
    lineCount,
    matchCount,
    plural,
    short,
    shortError,
    STOPPED,
    summarize,
    testOutcome,
    withoutNotes,
} from "./turns.js";
import { copyText, formatDuration, html, Icon, openFile, Spinner } from "./ui.js";
import { FoldedLessons, LessonCall, memoryAvailable, useMemory } from "./sheets/memory.js";
import { hasView, renderView } from "./views.js";
import { agentsKey, keep, Memo, settledFor, unrolling } from "./transcript-shared.js";
import { EntryImages } from "./transcript-messages.js";
import { AskAnswers, decided, pendingLabel } from "./transcript-approvals.js";

// ─── What Pi did: its thinking and tool calls, a line each on a timeline ───────────────

/** The tools that publish artifacts: `artifact_inline` (from before 0.28) is `artifact` with `inline: true`. */
const isArtifactCall = (name) => name === "artifact" || name === "artifact_inline";

/** Measure the visible end before Preact draws. After follow places it, uncover the new work
 * and move its neighbors from their old screen positions, without changing layout or scroll.
 * A composer resize alone moves every row by the same amount, known after follow (`offset`).
 * An old group opened by hand can be far from the end. Walk down from it instead. */
export function activityShift(column, previous, { offset = 0, sent = false, group = null } = {}) {
    if (!column) {
        return null;
    }

    const viewport = column.parentElement.getBoundingClientRect();
    const outside = (top, bottom) =>
        group ? top >= viewport.bottom : bottom < viewport.top - Math.max(0, offset);
    const next = (row) => (group ? row.nextElementSibling : row.previousElementSibling);
    const before = new Map();
    const topBefore = sent && column.getBoundingClientRect().top;
    let start;

    for (let row = group ?? column.lastElementChild; row; row = next(row)) {
        const { top, bottom, height } = row.getBoundingClientRect();

        if (outside(top, bottom)) {
            break;
        }

        if (!group && row.matches(".live-line, .live-thought, .approval")) {
            start = top;
        }

        before.set(row, { top: top + offset, height: height - (previous?.hidden(row) ?? 0) });
    }

    return () => {
        const moving = new Map();
        // The sent row and the first live line move with the previous turn. Do not slide
        // a whole screen of text into place for a long message.
        let above = sent ? topBefore - column.getBoundingClientRect().top : undefined;

        if (sent && Math.abs(above) > Math.min(260, column.parentElement.clientHeight / 2)) {
            return null;
        }

        // Do not move the tapped header, or sweep a screenful of content across the reader.
        if (group) {
            const old = before.get(group);
            const now = group.getBoundingClientRect();

            if (
                !old ||
                Math.abs(now.top - old.top) > 1 ||
                Math.abs(now.height - old.height) > Math.min(240, viewport.height / 2)
            ) {
                return null;
            }

            above = old.height - now.height;
        }

        const cancel = () => {
            for (const { animation } of moving.values()) {
                animation.onfinish = null;
                animation.cancel();
            }

            moving.clear();
            column.removeAttribute("data-shifting");
        };

        for (let row = group ?? column.lastElementChild; row; row = next(row)) {
            const old = before.get(row);
            const card = row.matches(".activity");
            const { top, bottom, height } = row.getBoundingClientRect();

            if (outside(top, bottom) && !old) {
                break;
            }

            const fresh = !group && card && !old && row.matches(".enter:not([data-arrived])");
            const from = old?.top ?? (fresh ? start : undefined);
            const distance = from === undefined ? (above ?? 0) : from - top;
            const cut = card && (old || fresh) ? Math.max(0, height - (old?.height ?? 0)) : 0;

            if (!group && old) {
                above = distance;
            }

            if (Math.abs(distance) < 1 && cut < 1) {
                continue;
            }

            const frames = { transform: [`translateY(${distance}px)`, "translateY(0)"] };

            if (cut > 0) {
                frames.clipPath = [
                    `inset(0 0 ${cut}px 0 round var(--r-card))`,
                    "inset(0 round var(--r-card))",
                ];
            }

            moving.set(row, { frames, cut });
        }

        // Read all row positions first. Starting a transform invalidates the next measurement.
        let first;

        for (const [row, step] of moving) {
            step.animation = row.animate(step.frames, {
                duration: group || offset || sent ? 190 : 290,
                easing: "cubic-bezier(0.24, 0.66, 0.25, 1)",
            });

            first ??= step.animation;
        }

        if (!first) {
            return null;
        }

        column.dataset.shifting = "";
        first.onfinish = cancel;

        return {
            cancel,
            // A second call can arrive before the first one has finished opening.
            hidden(row) {
                const step = moving.get(row);

                return (
                    step &&
                    step.cut * (1 - (step.animation.effect.getComputedTiming().progress ?? 1))
                );
            },
        };
    };
}

/** What a step's mark says, by how the call went. */
const MARKS = { done: "✓", error: "×", denied: "×", stopped: "–", approval: "!", running: "●" };

/**
 * The waiting and running calls' statuses as the mark's own look names: `approval` and `running` are also the card
 * classes in `style.css`, whose padding, border, and layout must not sit on the mark.
 */
const MARK_LOOKS = { approval: "asking", running: "spinning" };

/**
 * A step's mark: a small circle that says how it went. A call that runs shows a still ●, never a spinner: nothing in a
 * running step moves. A thought is ✦, and a subagent's call ⑂ unless it failed.
 */
function StepMark({ status, kind }) {
    const agent = kind === "agent" && (status === "done" || status === "running");
    const spinning = kind !== "thought" && !agent && status === "running";
    const look = kind === "thought" ? "thought" : agent ? "agent" : (MARK_LOOKS[status] ?? status);
    const mark = kind === "thought" ? "✦" : agent ? "⑂" : MARKS[status];

    return html`<span
        class=${`step-mark ${look}`}
        data-part="step-mark"
        aria-hidden=${spinning ? undefined : "true"}
    >
        ${spinning ? html`<span role="img" aria-label="Working">${mark}</span>` : mark}
    </span>`;
}

/** What Pi did with its memory tool, as a step's label. */
const MEMORY_WORDS = {
    add: "saved a lesson",
    update: "changed a lesson",
    remove: "forgot a lesson",
    list: "read its lessons",
};

/** A call's line: its label (the tool, or a subagent's name) and what it acts on. */
function stepWords(call) {
    const args = call.args ?? {};

    switch (call.name) {
        case "grep":
        case "find":
            return {
                label: call.name,
                subject: [args.pattern, args.path].filter(Boolean).join("  "),
            };
        case "subagent":
            return {
                label: args.name ?? "subagent",
                subject: args.message ? short(args.message) : (args.action ?? ""),
            };
        case "browser":
            return {
                label: "browser",
                subject: `${args.action ?? ""} ${describeCall(call).subject}`.trim(),
            };
        case "memory":
            return {
                label: MEMORY_WORDS[args.action] ?? "memory",
                subject: args.text ? short(args.text) : (args.id ?? ""),
            };
        case "watch_pr":
            return { label: "watch PR", subject: [args.action, args.pr].filter(Boolean).join(" ") };
        case "transcript_search":
            return { label: "search history", subject: describeCall(call).subject };
        case "transcript_read":
            return { label: "read history", subject: describeCall(call).subject };

        default: {
            const described = describeCall(call);

            // An extension's own words for its tool, or the tool's name.
            return {
                label: described.own ? described.label : call.name,
                subject: described.subject,
            };
        }
    }
}

/** A long edit's diff reaches the browser cut short, as its start and end (`projection.ts`), with no other sign. */
const DIFF_CLIPPED = /\n\n… \d+ characters not shown …\n\n/;

/**
 * What a call came to, on the right of its line: `{ text, tone }`, or null while it runs or when there is nothing to
 * say.
 */
function outcome({ call, result, details, status, approval }) {
    if (status === "approval") {
        return { text: approval.form ? "needs an answer" : "needs approval", tone: "warn" };
    }

    if (status === "denied" || status === "stopped") {
        return {
            text: /was interrupted/.test(result?.text ?? "") ? "cut off by a restart" : status,
            tone: "",
        };
    }

    if (status === "error") {
        return { text: shortError(result?.text ?? ""), tone: "err" };
    }

    // A call whose result is not stored yet has nothing to count, nor one whose input or output came light, as a session
    // opens (`partial`): it is counted when it comes whole, an instant later.
    if (status !== "done" || !result || result.partial || call.partial) {
        return null;
    }

    const text = result.text ?? "";
    const args = call.args ?? {};

    switch (call.name) {
        case "edit": {
            if (typeof details?.diff === "string" && DIFF_CLIPPED.test(details.diff)) {
                return { text: "large diff", tone: "" };
            }

            const counts = diffCounts(details?.diff);

            return counts && { text: `+${counts.added} −${counts.removed}`, tone: "ok", counts };
        }

        case "write":
            return typeof args.content === "string" && !call.clipped?.content
                ? { text: `+${lineCount(args.content)}`, tone: "ok" }
                : null;

        case "read": {
            // Without the notes a long file's read ends with: "[120 more lines in file. Use offset=…]".
            const read = withoutNotes(text).replace(
                /\n*\[[^\]\n]*(?:more lines|offset=)[^\]\n]*\]\s*$/,
                "",
            );

            return result.images > 0
                ? { text: "image", tone: "" }
                : !result.clipped && { text: plural(lineCount(read), "line"), tone: "" };
        }

        // A long result reaches the browser cut short (its start and end): its lines cannot be counted.
        case "grep":
            return /^No matches/.test(text)
                ? { text: "no matches", tone: "" }
                : {
                      text: result.clipped
                          ? "many matches"
                          : plural(matchCount(withoutNotes(text)), "match").replace(
                                "matchs",
                                "matches",
                            ),
                      tone: "",
                  };
        case "find":
        case "ls":
            return /^(?:No files|\(empty directory\))/.test(text)
                ? { text: "none", tone: "" }
                : {
                      text: result.clipped
                          ? "many"
                          : plural(
                                lineCount(withoutNotes(text)),
                                call.name === "ls" ? "entry" : "file",
                            ).replace("entrys", "entries"),
                      tone: "",
                  };

        case "bash": {
            const tests = testOutcome(text, args.command);

            if (tests) {
                return { text: tests, tone: "ok" };
            }

            const lines = lineCount(withoutNotes(text).trim());

            return {
                text: result.clipped
                    ? "long output"
                    : lines === 0
                      ? "no output"
                      : plural(lines, "line"),
                tone: "",
            };
        }

        case "artifact":
        case "artifact_inline":
            return details?.version !== undefined
                ? { text: `v${details.version}`, tone: "" }
                : null;
        case "codemode":
            return Array.isArray(details?.calls)
                ? { text: plural(details.calls.length, "call"), tone: "" }
                : null;

        case "team":
            return teamOutcome(args, details);

        case "transcript_search":
            return typeof details?.totalHits === "number"
                ? {
                      text: details.totalHits === 0 ? "no hits" : plural(details.totalHits, "hit"),
                      tone: "",
                  }
                : null;

        case "transcript_read": {
            if (!Array.isArray(details?.entries) || details.entries.length === 0) {
                return null;
            }

            const base =
                details.entries.length === 1
                    ? `e#${details.entries[0].entryId}`
                    : `${details.entries.length} entries`;
            const clipped = details.entries.some((each) => each?.clipped === true);

            return { text: clipped ? `${base} · clipped` : base, tone: "" };
        }

        case "subagent": {
            const agent = store.state.view.subagents?.find((each) => each.name === args.name);

            if (
                !agent ||
                (args.action !== undefined && args.action !== "spawn" && args.action !== "send")
            ) {
                return null;
            }

            const state = stateOf(agent);
            const took =
                state !== "working" && agent.askedAt && agent.answeredAt
                    ? ` ${formatDuration(agent.answeredAt - agent.askedAt)}`
                    : "";

            return { text: `${state}${took}`, tone: state === "failed" ? "err" : "" };
        }

        default:
            return null;
    }
}

/** What a team call did, from its result's `details` (`extensions/agent-teams.ts`): an older result has none. */
function teamOutcome(args, details) {
    if (details === undefined || details === null || typeof details !== "object") {
        return null;
    }

    if (args.action === "list" && typeof details.count === "number") {
        return { text: plural(details.count, "session"), tone: "" };
    }

    if (args.action === "step" && typeof details.eta === "number") {
        return { text: `~${details.eta} min`, tone: "" };
    }

    if (args.action !== "stop") {
        return null;
    }

    const parts = [
        details.busy === false ? "was idle" : "",
        details.withdrawn > 0 ? `withdrew ${details.withdrawn}` : "",
        details.jobs > 0 ? plural(details.jobs, "job") : "",
        details.kept === true ? "jobs kept" : "",
    ].filter(Boolean);

    return { text: parts.length === 0 ? "stopped" : parts.join(" · "), tone: "" };
}

/**
 * The title of the session a team call is about, by its address (`to`, or a start's result), only when this person may
 * see that session: the view maps an address to a session for them alone (`linkedPeers`). A start names its title already.
 */
function teamTarget(args, details) {
    if (args.action === "start" && typeof args.title === "string" && args.title.trim() !== "") {
        return undefined;
    }

    const address = typeof args.to === "string" ? args.to : details?.address;
    const id = typeof address === "string" ? store.state.view.linkedPeers?.[address] : undefined;

    return id === undefined
        ? undefined
        : store.state.sessions.find((session) => session.id === Number(id))?.title;
}

/** A call's state for themes (`data-state`), by its status: documented names that stay when the statuses change. */
const CALL_STATES = {
    approval: "waiting",
    denied: "denied",
    running: "running",
    done: "ok",
    error: "failed",
    stopped: "stopped",
};

/**
 * Who allowed or denied a call. A script's own calls are asked about one by one (`<call>/<n>`): for the script, the one
 * denied when it failed, or else the last one allowed.
 */
function decisionOf(decisions, call, result) {
    const own = decisions?.[call.id];

    if (own !== undefined || call.name !== "codemode") {
        return own;
    }

    const inner = Object.entries(decisions ?? {}).flatMap(([id, each]) =>
        id.startsWith(`${call.id}/`) ? [each] : [],
    );

    return (
        (result?.isError ? inner.find((each) => each.allow === false) : undefined) ??
        inner.findLast((each) => each.allow !== false)
    );
}

/**
 * Where a call is: waiting for approval, denied, running, done, failed, or stopped before it finished. A call with
 * nothing to say for it yet runs while it is being written, or while Pi works on the answer that asked for it
 * (`canRun`); any other never will.
 */
function callStatus({ result, slot, approval, decision, streaming, canRun, busy }) {
    if (approval) {
        return "approval";
    }

    if (decision?.allow === false) {
        return "denied";
    }

    if (result) {
        // Stopped with the run, or cut off by a restart: the harness says so in its own words.
        if (result.isError && STOPPED.test(result.text ?? "")) {
            return "stopped";
        }

        return result.isError ? "error" : "done";
    }

    if (slot) {
        return slot.status === "done" ? "done" : "running";
    }

    return streaming || (busy && canRun) ? "running" : "stopped";
}

/** A thought, on the timeline: open it to read it. */
function ThoughtStep({ block, streaming, words, arriving }) {
    const [fresh] = useState(arriving);
    // With Show thinking on Open, a thought once written shows its words (the live line shows the one being written).
    const [chosen, setChosen] = useState(null);
    const unrolled = useRef(-Infinity);
    // One whose words have not come yet (`partial`, as a session opens) opens once they have, if it was asked to.
    const open = !block.partial && (chosen ?? (words && !streaming && Boolean(block.text?.trim())));

    return html`<div
        class=${`step ${open ? "open" : ""} ${fresh ? "arriving" : ""}`}
        data-part="thinking"
        data-status=${streaming ? "running" : "done"}
    >
        <div class="step-line">
            <button
                class="step-head"
                data-part="step-head"
                aria-expanded=${open}
                onClick=${() => {
                    unrolled.current = open ? -Infinity : performance.now();
                    setChosen(!open);
                }}
            >
                <${StepMark} status=${streaming ? "running" : "done"} kind="thought" />
                <span class="step-label" data-part="step-label">
                    ${streaming ? "Thinking" : block.redacted ? "Thought (redacted)" : "Thought"}
                </span>
                <span class="step-subject"></span>
                ${streaming && html`<${Spinner} label="Thinking" />`}
            </button>
        </div>
        ${
            open &&
            html`<div class=${`step-body ${unrolling(unrolled)}`} data-part="step-detail">
                <div class="thought-body">${block.text}</div>
            </div>`
        }
    </div>`;
}

/** The existing Watch link on a folded step. Check the server's tool owner and the installed panel,
 * not a service by name. Its normal Places action opens this session without receiving any call data. */
function browserWatch(id) {
    const { conversationId, server, browserOpen } = store.state;

    if (!id || id !== conversationId || browserOpen) {
        return;
    }

    const installed = server?.ui?.some(
        (entry) =>
            entry.shipped === true &&
            entry.module === "browser" &&
            entry.tools?.includes("browser"),
    );

    if (installed) {
        return layoutItems("places").find(({ item }) => item.id === "core:browser")?.item.open;
    }
}

/** One tool call on the timeline: what it did and how it went, and tapped, its input and output. */
function ToolStep({
    groupId,
    compact,
    arriving,
    call,
    result,
    slot,
    approval,
    entryId,
    streaming,
    canRun,
    busy,
    conversationId,
}) {
    const [expanded, setOpen] = useState(
        () =>
            compact ||
            (revealingCall.callId === call.id &&
                (revealingCall.groupId == null || revealingCall.groupId === groupId) &&
                Date.now() - revealingCall.at < 2000 &&
                (revealingCall.entryId === null ||
                    entryId === undefined ||
                    revealingCall.entryId === entryId)),
    );
    const open = compact || expanded;
    const unrolled = useRef(-Infinity);
    const [full, setFull] = useState(null);
    const outputRef = useRef(null);
    const followOutput = useRef(true);
    const view = store.state.view;
    const decision = decisionOf(view.decisions, call, result);
    const status = callStatus({ result, slot, approval, decision, streaming, canRun, busy });
    // Hold the cue through output updates. A result changes only the mark and outcome, never the whole row.
    const motion = useRef(arriving ? "arriving" : "");
    const was = useRef(status);

    if (was.current !== status) {
        const active = was.current === "running" || was.current === "approval";
        const confirmed = status !== "done" || result !== undefined;

        motion.current = active && confirmed && settledFor === conversationId ? "changed" : "";
        was.current = status;
    }

    useLayoutEffect(() => {
        const revealCall = (event) => {
            const detail = event.detail;

            if (
                detail?.callId === call.id &&
                (detail.groupId == null || detail.groupId === groupId) &&
                (detail.entryId === undefined ||
                    detail.entryId === null ||
                    entryId === undefined ||
                    detail.entryId === entryId)
            ) {
                unrolled.current = performance.now();
                setOpen(true);
            }
        };

        document.addEventListener("pocket:reveal-call", revealCall);

        return () => document.removeEventListener("pocket:reveal-call", revealCall);
    }, [call.id, entryId, groupId]);

    const details = full?.result?.details ?? result?.details ?? slot?.details;
    const args = (full?.call ?? call).args ?? {};
    const resultText = full?.result?.text ?? result?.text;
    const diffClipped = typeof details?.diff === "string" && DIFF_CLIPPED.test(details.diff);
    // The harness's own errors come wrapped in its tags, after the output if any: what it says is inside them.
    const output = (resultText ?? slot?.output)
        ?.replace(
            /(^|\n)<harness>([\s\S]*?)<\/harness>\s*$/,
            (_, before, note) => before + note.trim(),
        )
        .replace(/^<harness>\s*/, "")
        .replace(
            /^<historical-transcript-evidence\b[^>]*>\n?|\n?<\/historical-transcript-evidence>\s*$/g,
            "",
        );

    // Live output follows its bottom while the tool runs, unless the reader scrolled up inside it.
    useLayoutEffect(() => {
        const element = outputRef.current;

        if (open && status === "running" && followOutput.current && element) {
            element.scrollTop = element.scrollHeight;
        }
    }, [open, status, output]);

    const onOutputScroll = () => {
        const element = outputRef.current;

        if (!element) {
            return;
        }

        followOutput.current = element.scrollHeight - element.scrollTop - element.clientHeight < 12;
    };

    // An extension's own drawing of its tool's result (`pocket.toolCall`). A call that waits, or was denied or stopped, is
    // the app's alone, as is one still being written, or not whole yet: what shows then is what Pi asked for.
    const settled =
        ["running", "done", "error"].includes(status) &&
        !streaming &&
        !call.partial &&
        !result?.partial;
    const own = settled ? callView(call.name) : undefined;
    const reads = own !== undefined && (open || (own.outcome !== undefined && status === "done"));
    // The input can be here whole before there is a result to get.
    const cut = Boolean(
        (!full && call.clipped) ||
        (!full?.result &&
            (result?.clipped ||
                diffClipped ||
                (result ? result.detailsClipped : slot?.detailsClipped))),
    );
    const facts = useMemo(
        () =>
            reads
                ? callFacts({
                      id: call.id,
                      conversationId,
                      tool: call.name,
                      args,
                      state: CALL_STATES[status],
                      output: output ?? "",
                      details,
                      clipped: cut,
                  })
                : null,
        [reads, call, result, slot, full, status, conversationId],
    );
    const [plain, setPlain] = useState(false);
    const loading = useRef(null);

    /** Get the whole call once, by the entry's own route, which checks who asks: `facts` then has it. */
    const load = async () => {
        if (
            cut &&
            result &&
            entryId !== undefined &&
            conversationId === store.state.conversationId
        ) {
            loading.current ??= loadFull().finally(() => {
                loading.current = null;
            });
            await loading.current;
        }
    };

    const loadFull = () =>
        attempt(async () => {
            const assistant = await actions.fullEntry(entryId);
            const fullCall = assistant.blocks?.find(
                (block) => block.type === "toolCall" && block.id === call.id,
            );
            const fullResult =
                (result?.clipped || (own && result?.detailsClipped) || diffClipped) && result
                    ? await actions.fullEntry(result.id)
                    : null;

            setFull({ call: fullCall ?? call, result: fullResult });
        });

    const copyBlock = (value, label) =>
        copyText(value).then(
            () => notify("info", `Copied ${label}.`),
            () => notify("error", "Could not copy."),
        );

    // An image a read returned is already on screen elsewhere: it shows only when the call is opened.
    const imagesInside = call.name === "read";
    let body = null;

    if (open) {
        const clipped = (call.clipped || result?.clipped || diffClipped) && !full;
        const parts = [];
        const toolbar = [];

        if (
            (call.name === "read" || call.name === "write" || call.name === "edit") &&
            !(call.name === "read" && result?.isError) &&
            typeof args.path === "string" &&
            args.path !== ""
        ) {
            const at = call.name === "read" && args.offset ? `:${args.offset}` : "";

            toolbar.push(
                html`<button
                    class="link small tool-open"
                    aria-label=${compact ? `Open file ${args.path}` : undefined}
                    title=${args.path}
                    onClick=${() => openFile(`${args.path}${at}`)}
                >
                    Open ${compact ? "file" : args.path.split("/").pop()} →
                </button>`,
            );
        }

        const commandCopy =
            call.name === "bash" && typeof args.command === "string" && args.command !== ""
                ? { text: args.command, label: "command" }
                : call.name === "codemode" && typeof args.code === "string" && args.code !== ""
                  ? { text: args.code, label: "code" }
                  : call.name === "browser" && typeof args.script === "string" && args.script !== ""
                    ? { text: args.script, label: "script" }
                    : null;
        const recallListed =
            call.name === "transcript_search" &&
            !result?.isError &&
            Array.isArray(details?.hits) &&
            details.hits.length > 0;
        const showOutput = Boolean(
            output && !recallListed && !(call.name === "edit" && details?.diff && !result?.isError),
        );
        const outputCopy =
            showOutput || recallListed
                ? { text: output, label: "output" }
                : call.name === "edit" && typeof details?.diff === "string" && details.diff !== ""
                  ? { text: details.diff, label: "diff" }
                  : call.name === "write" && typeof args.content === "string" && args.content !== ""
                    ? { text: args.content, label: "content" }
                    : null;

        if (commandCopy) {
            toolbar.push(
                html`<button
                    type="button"
                    class="link small step-copy"
                    onClick=${() => void copyBlock(commandCopy.text, commandCopy.label)}
                >
                    Copy ${commandCopy.label}
                </button>`,
            );
        }

        if (outputCopy) {
            toolbar.push(
                html`<button
                    type="button"
                    class="link small step-copy"
                    onClick=${() => void copyBlock(outputCopy.text, outputCopy.label)}
                >
                    ${compact && html`<${Icon} name="copy" size=${14} />`} Copy ${outputCopy.label}
                </button>`,
            );
        }

        if (toolbar.length > 0) {
            parts.push(html`<div class="step-toolbar">${toolbar}</div>`);
        }

        if (imagesInside && result?.images > 0) {
            parts.push(
                html`<${EntryImages}
                    entryId=${result.id}
                    count=${result.images}
                    label=${`${call.name} image`}
                />`,
            );
        }

        if (call.name === "bash") {
            parts.push(html`<pre class="cmd">$ ${args.command}</pre>`);
        }

        if (call.name === "write" && args.content) {
            parts.push(
                html`<${Highlighted} class="output" text=${args.content} lang=${args.path} />`,
            );
        }

        if (call.name === "edit") {
            if (details?.diff) {
                parts.push(
                    html`<${DiffBlock} text=${details.diff} path=${args.path ?? ""} bare=${true} />`,
                );
            } else if (Array.isArray(args.edits)) {
                parts.push(
                    html`<pre class="output">
                        ${args.edits.map((edit) => `- ${edit.oldText}\n+ ${edit.newText}`).join("\n\n")}
                    </pre>`,
                );
            }
        }

        if (call.name === "subagent" && args.message) {
            parts.push(html`<div class="tool-note">${args.message}</div>`);
        }

        if (call.name === "codemode") {
            if (args.code) {
                parts.push(html`<pre class="cmd">${args.code}</pre>`);
            }

            // The script's own tool calls, live while it runs.
            const nested = Array.isArray(details?.calls) ? details.calls : [];

            if (nested.length > 0) {
                parts.push(
                    html`<div class="nested-calls">
                        ${nested.map(
                            (each) => html`<div class=${`nested-call ${each.status}`}>
                                <span class="nested-status">
                                    ${each.status === "ok" ? "✓" : each.status === "running" ? "…" : each.status === "cancelled" ? "–" : "!"}
                                </span>
                                <span class="mono">${each.name}</span>
                                ${
                                    each.durationMs !== undefined &&
                                    html`<span class="muted">${each.durationMs} ms</span>`
                                }
                                ${
                                    each.error &&
                                    html`<span class="nested-error">${each.error}</span>`
                                }
                            </div>`,
                        )}
                    </div>`,
                );
            }
        }

        if (isArtifactCall(call.name) && (args.content || args.edits)) {
            parts.push(
                html`<pre class="output">
                    ${args.content ?? JSON.stringify(args.edits, null, 2)}
                </pre>`,
            );
        }

        if (call.name === "browser") {
            parts.push(
                args.script
                    ? html`<pre class="cmd">${args.script}</pre>`
                    : html`<pre class="output">${argsText(args)}</pre>`,
            );
        }

        const recallHits =
            call.name === "transcript_search" &&
            Array.isArray(details?.hits) &&
            details.hits.length > 0
                ? details.hits
                : null;
        const recallEntries =
            call.name === "transcript_read" &&
            Array.isArray(details?.entries) &&
            details.entries.length > 0
                ? details.entries
                : null;

        if (recallHits) {
            parts.push(
                html`<div class="recall-sources recall-hits" data-part="recall-sources">
                    ${recallHits.map((hit) => {
                        const roleLabel = hit.roleLabel ?? hit.role ?? "";
                        const preview =
                            typeof hit.snippet === "string" && hit.snippet.trim() !== ""
                                ? short(hit.snippet, 240)
                                : "";

                        return html`<div class="recall-hit">
                            <button
                                type="button"
                                class="evidence-chip"
                                onClick=${() => void jumpToHistoricalEntry(hit.entryId)}
                            >
                                <span class="mono">e#${hit.entryId}</span>
                                ${roleLabel && html`<span>· ${roleLabel}</span>`}
                                ${hit.clipped && html`<span class="evidence-badge">clipped</span>`}
                            </button>
                            ${
                                preview &&
                                html`<span class="recall-snippet" title=${hit.snippet}>${preview}</span>`
                            }
                        </div>`;
                    })}
                </div>`,
            );
        }

        if (recallEntries) {
            parts.push(
                html`<div class="recall-sources" data-part="recall-sources">
                    ${recallEntries.map((item) => {
                        const roleLabel = item.roleLabel ?? item.role ?? "";

                        return html`<button
                            type="button"
                            class=${`evidence-chip ${item.isTarget ? "target" : ""}`}
                            onClick=${() => void jumpToHistoricalEntry(item.entryId)}
                        >
                            <span class="mono">e#${item.entryId}</span>
                            ${roleLabel && html`<span>· ${roleLabel}</span>`}
                            ${item.clipped && html`<span class="evidence-badge">clipped</span>`}
                        </button>`;
                    })}
                </div>`,
            );
        }

        if (
            ![
                "read",
                "write",
                "edit",
                "bash",
                "subagent",
                "artifact",
                "artifact_inline",
                "codemode",
                "browser",
                "transcript_search",
                "transcript_read",
            ].includes(call.name)
        ) {
            const text = argsText(args);

            if (text !== "") {
                parts.push(html`<pre class="output">${text}</pre>`);
            }
        }

        if (showOutput) {
            parts.push(
                html`<pre
                    ref=${outputRef}
                    onScroll=${onOutputScroll}
                    class=${`output ${result?.isError ? "error" : ""}`}
                >${output}</pre>`,
            );
        }

        // A call still streaming has no stored entry to load yet.
        if (clipped && entryId !== undefined) {
            parts.push(html`<button class="link" onClick=${loadFull}>Load everything</button>`);
        }

        // The person can always see what the tool got and gave, whatever its extension draws.
        const original = () => html`<div class="step-parts">${parts}</div>`;

        body = html`<div class=${`step-body ${unrolling(unrolled)}`} data-part="step-detail">
            ${own?.draw && !plain ? own.draw({ call: facts, load }, original) : parts}
            ${
                own?.draw &&
                html`<button
                    type="button"
                    class="link small step-plain"
                    onClick=${() => setPlain(!plain)}
                >
                    ${plain ? "Show result" : "Show input and output"}
                </button>`
            }
        </div>`;
    }

    const artifact = isArtifactCall(call.name) && details?.id ? details : null;
    const artifactType = artifact
        ? view.artifacts.find((each) => each.id === artifact.id)?.type
        : undefined;
    const artifactSrc = artifact
        ? `/a/${view.conversation.id}/${encodeURIComponent(artifact.id)}/${artifact.version}`
        : null;
    const child =
        call.name === "subagent"
            ? (details?.conversationId ??
              view.subagents.find((agent) => agent.name === args.name)?.conversationId)
            : undefined;
    const words = stepWords(call);
    const { label } = words;
    // A team call names the session it is about by its title, when this person's list has it.
    const target = call.name === "team" ? teamTarget(args, details) : undefined;
    const subject = target ? [target, words.subject].filter(Boolean).join(" · ") : words.subject;
    // Counted from everything once it is loaded: a long write's lines, a long edit's whole diff.
    const ownOutcome =
        status === "done" && result && facts !== null ? own.outcome?.(facts) : undefined;
    const said =
        !compact &&
        (ownOutcome
            ? { text: ownOutcome, tone: "" }
            : outcome({
                  call: full?.call ?? call,
                  result: full?.result ?? result,
                  details,
                  status,
                  approval,
              }));
    const session = conversationId ?? view.conversation?.id;
    const watch = call.name === "browser" && browserWatch(session);
    // What a call made shows under its line, as on today's cards: what it returned as images, an artifact, the browser.
    // A lesson Pi saved, changed, or forgot: its state, and approving it where it happened.
    const lesson =
        call.name === "memory" &&
        typeof details?.lesson === "string" &&
        lessonCardAt(details.lesson, call.id) &&
        memoryAvailable(conversationId)
            ? details.lesson
            : null;
    const imagesUnder = result?.images > 0 && !imagesInside;
    const answers =
        call.name === "ask" && !result?.isError && Array.isArray(details?.answers)
            ? details.answers
            : null;
    // An Antigravity run this call started or named: its run viewer, for the owner while the module is on.
    const agyRun =
        status === "done" && !result?.isError && agyViewer()
            ? agyRunOfCall(call, resultText)
            : undefined;
    const extras = imagesUnder || artifact || watch || lesson || answers || agyRun;

    const line =
        !compact &&
        html`<div class="step-line">
            <button
                class="step-head"
                data-part="step-head"
                aria-expanded=${open}
                onClick=${() => {
                    if (!open && status === "running") {
                        followOutput.current = true;
                    }

                    unrolled.current = open ? -Infinity : performance.now();
                    setOpen(!open);
                }}
            >
                <${StepMark} status=${status} kind=${call.name === "subagent" ? "agent" : ""} />
                <span class="step-label" data-part="step-label">${label}</span>
                <span class="step-subject">${subject}</span>
                ${
                    said &&
                    html`<span key=${status} class=${`step-meta ${said.tone}`}>
                        ${said.counts ? html`<${ChangeCounts} counts=${said.counts} />` : said.text}
                    </span>`
                }
            </button>
            ${
                child !== undefined &&
                html`<button
                    class="step-open"
                    title=${`Open ${args.name ?? "the subagent"}`}
                    onClick=${() => openSubagent(child)}
                >
                    Open →
                </button>`
            }
        </div>`;

    return html`<div
        class=${`step ${open ? "open" : ""} ${motion.current}`}
        data-part="tool-call"
        data-state=${CALL_STATES[status]}
        data-status=${status}
        data-call-id=${call.id}
    >
        ${line}
        ${
            decision &&
            html`<div
                class=${`step-decision ${decision.allow ? "allowed" : "denied"}`}
                title=${new Date(decision.at).toLocaleString()}
            >
                <${Icon} name="shield" size=${13} /> ${decided(decision)} by ${decision.by}
            </div>`
        }
        ${
            extras &&
            html`<div class="step-extras" data-part="step-detail">
                ${answers && html`<${AskAnswers} answers=${answers} />`}
                ${
                    lesson &&
                    html`<${LessonCall} lessonId=${lesson} conversationId=${conversationId} />`
                }
                ${
                    imagesUnder &&
                    html`<${EntryImages}
                        entryId=${result.id}
                        count=${result.images}
                        label=${`${call.name} image`}
                    />`
                }
                ${
                    artifactType === "svg" &&
                    html`<button
                        class="artifact-preview"
                        type="button"
                        onClick=${() => openSheet({ type: "image", src: artifactSrc, alt: artifact.title })}
                    >
                        <img
                            src=${artifactSrc}
                            alt=${artifact.title}
                            loading="lazy"
                            decoding="async"
                        />
                    </button>`
                }
                ${
                    artifact &&
                    html`<button
                        class="artifact-link"
                        onClick=${() => openSheet({ type: "viewer", id: artifact.id, version: artifact.version })}
                    >
                        Open ${artifact.title} · version ${artifact.version} →
                    </button>`
                }
                ${
                    agyRun &&
                    html`<button
                        class="artifact-link"
                        data-part="watch-agy-run"
                        onClick=${() => openAgyRun(conversationId ?? view.conversation?.id, agyRun)}
                    >
                        ${call.args?.action === "start" ? "Watch run" : "Open run"} ${agyRun} →
                    </button>`
                }
                ${
                    watch &&
                    html`<button
                        class="artifact-link"
                        data-part="watch-browser"
                        onClick=${() => browserWatch(session) && watch.run()}
                    >
                        Watch in the browser${details?.address ? ` · ${details.address}` : ""} →
                    </button>`
                }
            </div>`
        }
        ${body}
    </div>`;
}

/**
 * Which memory calls show a lesson's card. Pi can name one lesson in several calls (it saves it, then changes it), and
 * each call shows the lesson as it is now: by default (`newestOnly` false) every one does, and any of them approves it.
 * Set `newestOnly` to true to show it at the newest call that names it alone, folded or open.
 */
export const LESSON_CARDS = { newestOnly: false };
/** Each lesson's newest call in the transcript shown, by the lesson's id: `Transcript` fills it from the results. */
let newestLessonCall = new Map();

/** Set `newestLessonCall`, which only this module can write: `Transcript` fills it from the results. */
export function setNewestLessonCall(map) {
    newestLessonCall = map;
}

/** Whether call `callId` shows the card of `lesson`. */
const lessonCardAt = (lesson, callId) =>
    !LESSON_CARDS.newestOnly || newestLessonCall.get(lesson) === callId;

/** Groups opened or closed by hand, per conversation and group, for as long as the page is open. */
const openedGroups = new Map();
/**
 * An open group draws its newest steps, this many, and a button for the rest: a long run of Pi's alone can be hundreds of
 * steps, which made opening its session freeze on a phone. Groups shown in full, by hand or by a jump, are kept here.
 */
const GROUP_STEPS = 24;
const wholeGroups = new Map();
/**
 * The answer a jump asked to see last (`jumpToEntry` in chat.js says so with a `pocket:reveal` event), and when: a group
 * that shows only after the jump moved the rows shown opens when it first draws. Groups already shown hear the event.
 */
let revealing = { entryId: null, at: 0 };
/** The specific tool call a historical jump asked to open (`pocket:reveal-call`), and when. */
let revealingCall = { entryId: null, callId: null, at: 0 };

document.addEventListener("pocket:reveal", (event) => {
    revealing = { entryId: event.detail, at: Date.now() };
    noteRevealed(event.detail);
});
document.addEventListener("pocket:reveal-call", (event) => {
    const detail = event.detail ?? {};

    revealingCall = {
        entryId: detail.entryId ?? null,
        callId: detail.callId ?? null,
        groupId: detail.groupId,
        at: Date.now(),
    };

    if (detail.entryId !== undefined && detail.entryId !== null) {
        noteRevealed(detail.entryId);
    }
});

/** Whether an activity group owns the answer or tool call named by a `pocket:reveal-call` event. */
const matchesRevealCall = (item, detail, id) =>
    Boolean(
        detail &&
        (detail.groupId == null || detail.groupId === id) &&
        ((detail.entryId !== undefined &&
            detail.entryId !== null &&
            item.anchors.includes(detail.entryId)) ||
            (detail.callId &&
                item.steps.some(
                    (step) => step.block.type === "toolCall" && step.block.id === detail.callId,
                ))),
    );
/** When this page first saw a group that began before any of its entries was stored: the start of its clock. */
const groupSeen = new Map();
/** Where a group's clock stood when it last ticked: the end of a group whose stored times do not say. */
const groupTicked = new Map();

/**
 * How long a group took, from when its first answer began to its last result; ticking while it is live, without
 * drawing the group again. A group whose stored times do not say how long (a thought, then words) keeps what its clock
 * showed, or shows nothing.
 */
function GroupTime({ id, start, end, live }) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (!live) {
            return;
        }

        const timer = setInterval(() => tick((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, [live]);

    if (start === undefined) {
        return null;
    }

    let until = end;

    if (live) {
        until = Date.now();
        keep(groupTicked, id, until);
    } else if (!(until > start)) {
        until = groupTicked.get(id);
    }

    if (until === undefined || !Number.isFinite(until) || until < start) {
        return null;
    }

    return html`<span class=${`activity-time ${live ? "live" : ""}`}>${formatDuration(until - start)}</span>`;
}

function ChangeCounts({ counts }) {
    return html`<span class="ok">+${counts.added}</span>${" "}<span class="err">−${counts.removed}</span>`;
}

// Only groups with a lesson need this subscription. Keep the real controls while its status is unknown or pending.
function LessonActivity({ conversationId, lessons, core, draw }) {
    const data = useMemory(conversationId);

    return !data ||
        data.lessons.some((item) => lessons.includes(item.id) && (item.pending || item.proposal))
        ? core()
        : draw();
}

function singleEdit(call, result, decisions) {
    if (
        call?.name !== "edit" ||
        typeof call.args?.path !== "string" ||
        !call.args.path ||
        call.partial ||
        call.clipped ||
        !result ||
        result.partial ||
        result.clipped ||
        result.isError ||
        result.images ||
        decisionOf(decisions, call, result)
    ) {
        return null;
    }

    const diff = result.details?.diff;

    return typeof diff === "string" && diff && !DIFF_CLIPPED.test(diff) ? diffCounts(diff) : null;
}

/**
 * Pi's thinking and tool calls between two of its words, as one line: what they did, and how long they took. It opens
 * into a timeline, a line per call, each drawn again only when what it shows changes. Open while it is live or in the
 * newest turn, closed before, unless opened or closed by hand. A single finished edit and a command repeated on its
 * approval card start folded, as does every group with Appearance's Keep activity folded.
 */
export function ActivityGroup({
    item,
    skills,
    live,
    newest,
    after,
    busy,
    results,
    slots,
    approvals,
    conversationId,
}) {
    const id = `${conversationId}:${item.key}`;
    const [, redraw] = useState(0);
    const [fresh] = useState(() => settledFor !== null && settledFor === conversationId);
    // Only a group opened by hand gets the disclosure transition.
    const unrolled = useRef(-Infinity);

    // A jump can precede this mount. Find and citations need the real timeline even in a summary-only view.
    // A scoped request from the view itself opens its own Timeline instead.
    const jumped = useRef(null);

    const reveal = (target) => {
        jumped.current = target;
        keep(openedGroups, id, !target.groupId && hasView("activity") ? "reveal" : true);
        keep(wholeGroups, id, true);
    };

    const jump = revealingCall.at > revealing.at ? revealingCall : revealing;

    if (
        jumped.current !== jump &&
        Date.now() - jump.at < 2000 &&
        (jump === revealing
            ? item.anchors.includes(jump.entryId)
            : matchesRevealCall(item, jump, id))
    ) {
        reveal(jump);
    }

    const all = item.before.length === 0 ? item.steps : [...item.before, ...item.steps];
    const call = all.length === 1 && all[0].block.type === "toolCall" ? all[0].block : null;
    const result = call && results.get(call.id);
    const decisions = store.state.view.decisions;
    const counts = useMemo(() => singleEdit(call, result, decisions), [call, result, decisions]);
    // A result must not replace a live step while someone is using it.
    const usingTimeline = useRef(false);
    const compact = Boolean(counts && !usingTimeline.current && !live);
    const keepTimeline =
        call?.name === "edit" && !compact
            ? () => {
                  usingTimeline.current = true;
              }
            : undefined;
    const duplicate =
        all.length === 1 &&
        all[0].canRun &&
        repeatsCommand(all[0].block, results, slots, approvals);
    // Fold only on arrival. A later change must not close a step someone is reading.
    const initialWait = useRef(duplicate ? approvals[0].id : null);

    const released =
        initialWait.current !== null && (!duplicate || approvals[0].id !== initialWait.current);

    if (released) {
        initialWait.current = null;
    }

    // Count even the steps before the window: showing older ones never looks like new work.
    // The group has its own entrance. Only later steps and a command just uncovered by a decision arrive here.
    const previous = useRef(all.length);
    const added = released ? 1 : all.length - previous.current;

    previous.current = all.length;

    // A thought alone is the group's own line, not a step under a line that says the same: it opens to its words,
    // which stay folded until asked for, as a thought on the timeline does.
    const lone = all.length === 1 && all[0].block.type === "thinking" ? all[0] : null;
    // Show thinking on Open: thoughts show their words once written, unless Keep activity folded holds them shut.
    // Folded, an opened one does.
    const words = prefs().showThinking === "open";
    const open = activityOpen({
        chosen: openedGroups.get(id) === "reveal" ? true : openedGroups.get(id),
        lone: lone && {
            partial: lone.block.partial,
            streaming: lone.streaming,
            text: lone.block.text,
        },
        live,
        newest,
        words,
        fold: compact || prefs().foldActivity === true || initialWait.current !== null,
    });

    // Calls that failed, said on the line too: folded, "edited 1" alone would read as done. A call someone denied did
    // not fail, nor a script stopped by a denial: its line says who denied it.
    const isFailedStep = (step) => {
        const result = step.block.type === "toolCall" ? results.get(step.block.id) : undefined;

        return (
            result?.isError === true &&
            !STOPPED.test(result.text ?? "") &&
            decisionOf(store.state.view.decisions, step.block, result)?.allow !== false
        );
    };

    const failed = all.filter(isFailedStep).length;
    const failedEdit = failed > 0 && call?.name === "edit" && typeof call.args?.path === "string";
    // The lessons Pi saved, changed, or forgot in the steps it draws, by step: folded, those that still wait show on or
    // under its line, as opened they show at their steps. `item.before`'s are in rows not shown, as opened.
    const lessonAt =
        open || lone || !memoryAvailable(conversationId)
            ? []
            : item.steps.flatMap((step, index) => {
                  const lesson =
                      step.block.type === "toolCall" && step.block.name === "memory"
                          ? (results.get(step.block.id)?.details?.lesson ??
                            slots.get(step.block.id)?.details?.lesson)
                          : undefined;

                  return typeof lesson === "string" && lessonCardAt(lesson, step.block.id)
                      ? [{ lesson, index }]
                      : [];
              });
    const lessons = lessonAt.map((each) => each.lesson);
    const lessonBadge = prefs().foldedLessons === "badge";
    const first = all[0];
    let start = first.entry?.at === undefined ? undefined : fromServer(first.entry.at);

    if (start === undefined && first.entry === undefined) {
        if (!groupSeen.has(id)) {
            keep(
                groupSeen,
                id,
                after === undefined ? Date.now() : Math.min(Date.now(), fromServer(after)),
            );
        }

        start = groupSeen.get(id);
    }

    // The last result, or the last answer when the group ends with a thought.
    const times = all
        .flatMap((step) => [
            step.entry?.at,
            step.block.type === "toolCall" ? results.get(step.block.id)?.at : undefined,
        ])
        .filter((at) => at !== undefined);
    const end = times.length === 0 ? undefined : fromServer(Math.max(...times));
    const thinking =
        live && item.steps.at(-1).streaming && item.steps.at(-1).block.type === "thinking";
    // A jump to one of its answers (Find, a pin, Changes, citation) opens it: `jumpToEntry` says which.
    const anchors = item.anchors.join();
    const callIds = item.steps
        .filter((step) => step.block.type === "toolCall")
        .map((step) => step.block.id)
        .join();
    // The steps not drawn yet, the oldest: each still names the steps after it (below), so keys stay as they were.
    const hidden = wholeGroups.get(id) ? 0 : Math.max(0, item.steps.length - GROUP_STEPS);

    useLayoutEffect(() => {
        if (anchors === "" && callIds === "") {
            return;
        }

        const revealEntry = (event) => {
            if (item.anchors.includes(event.detail)) {
                reveal(revealing);
                redraw((n) => n + 1);
            }
        };

        const revealCall = (event) => {
            if (matchesRevealCall(item, event.detail, id)) {
                reveal(revealingCall);
                redraw((n) => n + 1);
            }
        };

        document.addEventListener("pocket:reveal", revealEntry);
        document.addEventListener("pocket:reveal-call", revealCall);

        return () => {
            document.removeEventListener("pocket:reveal", revealEntry);
            document.removeEventListener("pocket:reveal-call", revealCall);
        };
    }, [anchors, callIds, id]);

    const toggle = () => {
        unrolled.current = open ? -Infinity : performance.now();
        keep(openedGroups, id, !open);

        // A waiting lesson or a failed step shows right away, even when hidden above the fold.
        if (
            !open &&
            (lessonAt.some((each) => each.index < hidden) ||
                item.steps.some((step, index) => index < hidden && isFailedStep(step)))
        ) {
            keep(wholeGroups, id, true);
        }

        redraw((n) => n + 1);
    };

    const header = () => html`<button
        class="activity-head"
        data-part="activity-head"
        aria-expanded=${open}
        onClick=${toggle}
    >
        <${Icon} name="chevron" size=${14} class="chev" part="activity-chevron" />
        ${
            compact || failedEdit
                ? html`<${Icon} name="diff" size=${19} class="activity-symbol edit-icon" />`
                : item.steps.length > 1 &&
                  html`<${Icon}
                      path="m3 7 9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4"
                      size=${19}
                      class="activity-symbol"
                  />`
        }
        ${
            compact || failedEdit
                ? html`<span class="activity-summary edit-summary" title=${call.args.path}>
                      ${failedEdit ? "Edit" : "Edited"}
                      <span class="edit-path" dir="rtl"><bdi dir="ltr">${call.args.path}</bdi></span>
                  </span>`
                : html`<span class="activity-summary">
                      ${duplicate ? "Pending command" : activitySummary(all, thinking, slots, approvals)}
                  </span>`
        }
        ${compact && html`<span class="step-meta"><${ChangeCounts} counts=${counts} /></span>`}
        ${failed > 0 && html`<span class="activity-failed">${failed} failed</span>`}
        ${
            lessons.length > 0 &&
            lessonBadge &&
            html`<${FoldedLessons}
                lessonIds=${lessons}
                conversationId=${conversationId}
                badge=${true}
            />`
        }
        <${GroupTime} id=${id} start=${start} end=${end} live=${live} />
    </button>`;
    const skillLine = () =>
        skills.length > 0 &&
        html`<div class="activity-skills">
            ${skills.map((name) => html`<span key=${name} class="chip">Loaded skill: ${name}</span>`)}
        </div>`;
    const lessonLine = () =>
        lessons.length > 0 &&
        !lessonBadge &&
        html`<${FoldedLessons} lessonIds=${lessons} conversationId=${conversationId} />`;

    const timeline = () => {
        // The steps' names, as the timeline draws them (below).
        const keys = new Set();
        // Begun in rows not shown, it goes on from their last call: a thought keeps its name when they show.
        const earlier = item.before.findLast((step) => step.block.type === "toolCall");
        let lastCall = earlier ? `c:${earlier.block.id || "#"}` : "start";
        let thoughts = 0;

        return html`
            ${
                open &&
                lone &&
                html`<div class=${`activity-thought ${unrolling(unrolled)}`}>
                    <div class="thought-body">${lone.block.text}</div>
                </div>`
            }
            ${
                open &&
                !lone &&
                html`<div
                    class=${`timeline ${unrolling(unrolled)}`}
                    data-part="timeline"
                    onFocusIn=${keepTimeline}
                    onClick=${keepTimeline}
                >
                    ${
                        hidden > 0 &&
                        html`<button
                            class="link timeline-earlier"
                            data-part="timeline-earlier"
                            onClick=${() => {
                                keep(wholeGroups, id, true);
                                redraw((n) => n + 1);
                            }}
                        >
                            Show ${hidden} earlier ${hidden === 1 ? "step" : "steps"}
                        </button>`
                    }
                    ${item.steps.map(({ block, entry, streaming, canRun }, index) => {
                        const arriving =
                            settledFor === conversationId && index >= item.steps.length - added;

                        // A call is named by its id, the same streamed and stored; a thought by the call before it. Not by
                        // place: earlier steps join the front when earlier messages show.
                        if (block.type === "thinking") {
                            const key = `t:${lastCall}:${thoughts++}`;

                            return (
                                index >= hidden &&
                                html`<${Memo} key=${key} deps=${[block, streaming, words]}>
                                    <${ThoughtStep}
                                        block=${block}
                                        streaming=${streaming}
                                        words=${words}
                                        arriving=${arriving}
                                    />
                                <//>`
                            );
                        }

                        const slot = slots.get(block.id);
                        const approval = waitingCall(slot, approvals);
                        let key = `c:${block.id || `#${index}`}`;

                        // A provider can use an id twice, or none.
                        if (keys.has(key)) {
                            key = `${key}#${index}`;
                        }

                        keys.add(key);
                        lastCall = key;
                        thoughts = 0;

                        if (index < hidden) {
                            return null;
                        }

                        return html`<${Memo}
                            key=${key}
                            deps=${[
                                block,
                                entry,
                                compact,
                                canRun,
                                busy,
                                conversationId,
                                ...callDeps(block, results, slots, approvals),
                            ]}
                        >
                            <${ToolStep}
                                groupId=${id}
                                compact=${compact}
                                arriving=${arriving}
                                call=${block}
                                result=${results.get(block.id)}
                                slot=${slot}
                                approval=${approval}
                                entryId=${entry?.id}
                                streaming=${entry === undefined}
                                canRun=${canRun}
                                busy=${busy}
                                conversationId=${conversationId}
                            />
                        <//>`;
                    })}
                </div>`
            }
        `;
    };

    const builtIn = () => [header(), skillLine(), lessonLine(), timeline()];

    const content = () => {
        if (
            !hasView("activity") ||
            openedGroups.get(id) === "reveal" ||
            (newest && approvals.length)
        ) {
            return builtIn();
        }

        const steps = [];
        const memory = [];
        const firstShown = item.before.length + hidden;

        for (const [index, step] of all.entries()) {
            const { block, entry, streaming, canRun } = step;
            // The whole group supplies the ordinal, even when earlier steps are outside the visible window.
            const key = `${item.key}:${index}`;

            if (entry?.stopReason === "aborted" || entry?.stopReason === "error") {
                return builtIn();
            }

            if (block.type === "thinking") {
                if (index >= firstShown) {
                    steps.push(activityStep(block, key, streaming ? "running" : "done"));
                }

                continue;
            }

            const result = results.get(block.id);
            const slot = slots.get(block.id);
            const decision = decisionOf(decisions, block, result);
            const state = callStatus({
                result,
                slot,
                decision,
                approval: waitingCall(slot, approvals),
                streaming: entry === undefined,
                canRun,
                busy,
            });

            if (
                decision ||
                state === "approval" ||
                state === "stopped" ||
                STOPPED.test(result?.text ?? "") ||
                slot?.status === "pending" ||
                slot?.status === "waiting"
            ) {
                return builtIn();
            }

            if (block.name === "memory") {
                const lesson = result?.details?.lesson ?? slot?.details?.lesson;

                if (typeof lesson === "string" && memoryAvailable(conversationId)) {
                    memory.push(lesson);
                }
            }

            if (index >= firstShown) {
                steps.push(activityStep(block, key, state));
            }
        }

        const openStep = (callId) => {
            if (
                typeof callId !== "string" ||
                store.state.conversationId !== conversationId ||
                !steps.some((step) => step.id === callId)
            ) {
                return;
            }

            const matches = all.filter(
                ({ block }) => block.type === "toolCall" && block.id === callId,
            );

            if (matches.length === 1) {
                document.dispatchEvent(
                    new CustomEvent("pocket:reveal-call", {
                        detail: { groupId: id, entryId: matches[0].entry?.id, callId },
                    }),
                );
            }
        };

        const draw = () =>
            renderView("activity", builtIn, () => ({
                model: {
                    conversationId,
                    key: item.key,
                    summary: summarize(all, thinking, true),
                    live,
                    thinking,
                    open,
                    count: all.length,
                    failed,
                    start: start ?? null,
                    end: !live && end > start ? end : null,
                    steps: Object.freeze(steps),
                },
                actions: { toggle, open: openStep },
                parts: {
                    Header: header,
                    Skills: skillLine,
                    Lessons: lessonLine,
                    Timeline: timeline,
                },
            }));

        return memory.length
            ? html`<${LessonActivity}
                  conversationId=${conversationId}
                  lessons=${memory}
                  core=${builtIn}
                  draw=${draw}
              />`
            : draw();
    };

    return html`<div
        class=${`activity ${compact ? "single-edit" : ""} ${open ? "open" : ""} ${fresh ? "enter" : ""}`}
        data-part="activity"
        data-state=${open ? "open" : undefined}
    >
        ${item.anchors.map(
            (entryId) => html`<span class="entry-anchor" id=${`entry-${entryId}`}></span>`,
        )}
        ${content()}
    </div>`;
}

/**
 * A page Pi showed in its reply (`artifact` with `inline: true`): its card once the call has published, between the words around
 * it. Until then, and if the call failed, was denied, or stopped, its step as the timeline draws it, so the reason shows.
 * A `ui` call shows its surface as a card (`SurfaceCard`, which follows the store itself) and, with none, its step.
 */
export function InlineRow({ item, results, slots, approvals, busy, conversationId }) {
    const { block, entry, canRun } = item.step;
    const result = results.get(block.id);
    const details = result?.details;
    const slot = slots.get(block.id);
    const approval = waitingCall(slot, approvals);
    const published =
        result !== undefined &&
        !result.isError &&
        details?.inline === true &&
        typeof details.id === "string" &&
        Number.isInteger(details.version);

    const step = html`<div class="activity open">
        <div class="timeline">
            <${ToolStep}
                arriving=${settledFor === conversationId}
                call=${block}
                result=${result}
                slot=${slot}
                approval=${approval}
                entryId=${entry?.id}
                streaming=${entry === undefined}
                canRun=${canRun}
                busy=${busy}
                conversationId=${conversationId}
            />
        </div>
    </div>`;

    const widget = block.name === "widget";

    return html`<div class="inline-row">
        ${item.anchors.map(
            (entryId) => html`<span class="entry-anchor" id=${`entry-${entryId}`}></span>`,
        )}
        ${widget && html`<${WidgetCard} call=${block} result=${result} />`}
        ${
            published
                ? html`<${InlineArtifact}
                      conversationId=${conversationId}
                      id=${details.id}
                      title=${details.title ?? details.id}
                      version=${details.version}
                  />`
                : block.name === "ui" && !result?.isError
                  ? html`<${SurfaceCard}
                        conversationId=${conversationId}
                        callId=${block.id}
                        details=${details}
                        fallback=${step}
                    />`
                  : step
        }
    </div>`;
}

/** Whether a step is still at work: a thought being written, or a call that has not finished. */
export function stepLive(step, results, slots, approvals, busy) {
    if (step.block.type === "thinking") {
        return step.streaming;
    }

    const slot = slots.get(step.block.id);
    const approval = waitingCall(slot, approvals);
    const status = callStatus({
        result: results.get(step.block.id),
        slot,
        approval,
        decision: store.state.view.decisions?.[step.block.id],
        streaming: step.entry === undefined,
        canRun: step.canRun,
        busy,
    });

    return status === "running" || status === "approval";
}

function waitingCall(slot, approvals) {
    return slot?.taskId === undefined
        ? undefined
        : approvals.find((each) => each.taskId === slot.taskId);
}

/** Only the exact command on a single approval card, with no other arguments or evidence. */
function repeatsCommand(block, results, slots, approvals) {
    if (approvals.length !== 1 || block.name !== "bash" || !block.id) {
        return false;
    }

    const slot = slots.get(block.id);
    const [ask] = approvals;

    return (
        slot?.status === "pending" &&
        !slot.output &&
        !slot.details &&
        !results.has(block.id) &&
        !store.state.view.decisions?.[block.id] &&
        waitingCall(slot, approvals) === ask &&
        ask.callId === block.id &&
        ask.tool === "bash" &&
        !ask.form &&
        Boolean(ask.reason && ask.subject) &&
        !block.clipped &&
        block.args?.command === ask.subject &&
        Object.keys(block.args).length === 1 &&
        describeCall(block).subject === ask.subject
    );
}

/** A call still waiting for approval must not count as work done, even when the group is folded. */
function activitySummary(steps, thinking, slots, approvals) {
    if (!approvals.length) {
        return summarize(steps, thinking);
    }

    const pending = [];
    const rest = steps.filter(({ block }) => {
        const ask = block.type === "toolCall" && waitingCall(slots.get(block.id), approvals);

        if (ask) {
            pending.push(ask);
        }

        return !ask;
    });
    const summary = summarize(rest, thinking);

    return pending.length ? [pendingLabel(pending), summary].filter(Boolean).join(" · ") : summary;
}

/** What a tool call's line shows besides the call: its result, its live slot, who decided on it, what it made. */
export function callDeps(block, results, slots, approvals) {
    const { view } = store.state;
    const slot = slots.get(block.id);
    const decision = decisionOf(view.decisions, block, results.get(block.id));
    const deps = [
        results.get(block.id),
        slot === undefined ? "" : JSON.stringify(slot),
        decision === undefined ? "" : JSON.stringify(decision),
        // How extensions describe their tools' calls (`pocket.toolCall`).
        describersRevision(),
    ];

    if (slot?.taskId !== undefined) {
        deps.push(waitingCall(slot, approvals)?.id);

        if (block.name === "bash") {
            deps.push(repeatsCommand(block, results, slots, approvals));
        }
    }

    if (isArtifactCall(block.name)) {
        deps.push((view.artifacts ?? []).map((each) => `${each.id}:${each.type}`).join());
    }

    if (block.name === "subagent") {
        deps.push(agentsKey(view));
    }

    // The link to an Antigravity run's viewer shows once the antigravity module has loaded.
    if (block.name === "antigravity") {
        deps.push(agyViewer());
    }

    // With `LESSON_CARDS.newestOnly`, a later call that names the same lesson takes its card away.
    if (block.name === "memory") {
        deps.push(
            LESSON_CARDS.newestOnly,
            LESSON_CARDS.newestOnly && newestLessonCall.get(results.get(block.id)?.details?.lesson),
        );
    }

    // Both the installed tools and the active presentation change while a call stays folded.
    if (block.name === "browser") {
        deps.push(store.state.browserOpen, store.state.server, store.state.extensionsRev);
    }

    return deps;
}
