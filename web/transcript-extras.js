// What a step can show even while folded. Descriptions carry no call, result, path, URL, answer, or lesson.
// Each control can act on its original target only. Decisions and the real lesson card stay outside contributions.
import { Fragment } from "preact";
import { agyRunOfCall, agyViewer, openAgyRun } from "./agy-links.js";
import { itemName } from "./shipped-points.js";
import { layoutItems } from "./slots.js";
import { openSheet, store } from "./store.js";
import { openSubagent } from "./subagents.js";
import { html } from "./ui.js";
import { LessonCall, LessonState, memoryAvailable } from "./sheets/memory.js";
import { listViews, renderContribution } from "./views.js";
import { inSession } from "./transcript-shared.js";
import { EntryImages } from "./transcript-messages.js";
import { AskAnswers } from "./transcript-approvals.js";

export const isArtifactCall = (name) => name === "artifact" || name === "artifact_inline";

/** A lesson always has one source of approval, even when the same lesson was changed in several calls. */
export const LESSON_CARDS = { newestOnly: false };
let newestLessonCall = new Map();

export function setNewestLessonCall(map) {
    newestLessonCall = map;
}

export const lessonCardAt = (lesson, callId) =>
    !LESSON_CARDS.newestOnly || newestLessonCall.get(lesson) === callId;

/** Inputs of these mounts for the memoized row. Avoid asking for a panel of every tool on every redraw. */
export function extraDeps(block, result) {
    const { view, server, browserOpen, filesOpen, extPanel } = store.state;
    const deps = [];

    if (isArtifactCall(block.name)) {
        deps.push((view.artifacts ?? []).map((each) => `${each.id}:${each.type}`).join());
    }

    if (block.name === "antigravity") {
        deps.push(agyViewer());
    }

    if (block.name === "memory") {
        deps.push(
            LESSON_CARDS.newestOnly,
            LESSON_CARDS.newestOnly && newestLessonCall.get(result?.details?.lesson),
        );
    }

    if (server?.ui?.some((each) => each.tools?.includes(block.name))) {
        deps.push(server, browserOpen, filesOpen, extPanel?.module, extPanel?.id);
    }

    return deps;
}

/** Only the tool's own live module can attach its panel. Resolve aliases through the same table as Places. */
function panelFor(entry, tool, conversationId) {
    const state = store.state;
    const module = entry.id.split(":")[1];
    const owner = state.server?.ui?.find((each) => each.module === module);

    if (
        typeof entry.data.panel !== "string" ||
        !entry.ownsTool ||
        !owner?.tools?.includes(tool) ||
        !conversationId ||
        conversationId !== state.conversationId
    ) {
        return;
    }

    const id = itemName(owner, entry.data.panel);

    const target = layoutItems("places").find(({ item }) => item.id === id)?.item.open;

    return target?.panel === entry.data.panel && !target.active() ? target : undefined;
}

/** Presence, never a copy of the payload. A list item can ask for just one of these, or draw with no private parts. */
export function stepExtras({
    call,
    args,
    result,
    resultText,
    details,
    status,
    conversationId,
    open,
    sealed,
}) {
    const { view } = store.state;
    const tool = call.name;
    const beside = [];
    const below = [];
    const displays = new Map();

    const add = (name, parts, fallback, actions = {}, model = {}) => {
        displays.set(name, { parts, fallback, actions, model });
    };

    if (tool === "ask" && !result?.isError && Array.isArray(details?.answers)) {
        below.push(html`<${AskAnswers} answers=${details.answers} />`);
    }

    if (
        tool === "memory" &&
        typeof details?.lesson === "string" &&
        lessonCardAt(details.lesson, call.id) &&
        memoryAvailable(conversationId)
    ) {
        const props = { lessonId: details.lesson, conversationId };
        const Lesson = () => html`<${LessonState} ...${props} />`;

        // The decision is the app's alone. Only what became of the lesson is an extra.
        below.push(html`<${LessonCall} ...${props} />`);
        add("Lesson", { Lesson }, Lesson);
    }

    if (tool === "subagent") {
        const child =
            details?.conversationId ??
            view.subagents.find((agent) => agent.name === args.name)?.conversationId;

        if (child !== undefined) {
            const Agent = () => html`<button
                class="step-open"
                title=${`Open ${args.name ?? "the subagent"}`}
                onClick=${inSession(conversationId, () => openSubagent(child))}
            >
                Open →
            </button>`;

            add("Agent", { Agent }, Agent);
        }
    }

    if (result?.images > 0 && tool !== "read") {
        const Images = () => html`<${EntryImages}
            entryId=${result.id}
            count=${result.images}
            label=${`${tool} image`}
        />`;

        add("Images", { Images }, Images);
    }

    if (isArtifactCall(tool) && details?.id) {
        const { id, version, title } = details;
        const parts = { Artifact: () => `${title} · version ${version}` };
        const show = inSession(conversationId, () => openSheet({ type: "viewer", id, version }));

        if (view.artifacts.find((each) => each.id === id)?.type === "svg") {
            const src = `/a/${view.conversation.id}/${encodeURIComponent(id)}/${version}`;

            parts.Preview = () => html`<button
                class="artifact-preview"
                type="button"
                onClick=${inSession(conversationId, () => openSheet({ type: "image", src, alt: title }))}
            >
                <img src=${src} alt=${title} loading="lazy" decoding="async" />
            </button>`;
        }

        add(
            "Artifact",
            parts,
            () => html`
                ${parts.Preview?.()}
                <button class="artifact-link" onClick=${show}>Open ${parts.Artifact()} →</button>
            `,
            { open: show },
        );
    }

    const run =
        status === "done" && !result?.isError && agyViewer()
            ? agyRunOfCall(call, resultText)
            : undefined;

    if (run) {
        const show = inSession(conversationId, () => openAgyRun(conversationId, run));

        add(
            "Run",
            { Run: () => run },
            () => html`<button class="artifact-link" onClick=${show}>Open run ${run} →</button>`,
            { open: show },
            { start: call.args?.action === "start" },
        );
    }

    const mounted = new Set();

    for (const entry of sealed ? [] : listViews("pocket-transcript.step-extra", tool)) {
        const needs = entry.data?.needs;
        let display = displays.get(needs);

        if (entry.data?.panel !== undefined) {
            const target = () => panelFor(entry, tool, conversationId);

            if (!target()) {
                continue;
            }

            display = {
                parts:
                    typeof details?.address === "string" && details.address
                        ? { Address: () => details.address }
                        : {},
                actions: { open: inSession(conversationId, () => target()?.run()) },
            };
        } else if (needs && !display) {
            continue;
        }

        mounted.add(needs);
        const rows = needs === "Agent" ? beside : below;
        const describe = () => ({
            model: { conversationId, id: call.id, tool, state: status, open, ...display?.model },
            parts: display?.parts,
            actions: display?.actions,
        });

        rows.push(html`<${Fragment} key=${entry.key}>
            ${renderContribution(entry, display?.fallback ?? (() => null), describe)}
        <//>`);
    }

    // With the point off, or on a protected call, do not lose a file, image or way to the child session.
    for (const [name, display] of displays) {
        if (!mounted.has(name)) {
            (name === "Agent" ? beside : below).push(display.fallback());
        }
    }

    return {
        ...(beside.length && { Beside: () => beside }),
        ...(below.length && {
            Extras: () => html`<div class="step-extras" data-part="step-detail">${below}</div>`,
        }),
    };
}
