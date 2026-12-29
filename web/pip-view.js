// The window that PiP is in, and what stays the app's in it. The `pip` module draws the rest, or this person's own view
// does (`renderView`): the panel's inside (`pip`), how its message box is laid out (`core:pip-box`), and the mark in the
// corner (`core:pip-mark`). The app keeps the window with its size, focus, and Back; the one draft with its files and
// dictation; sending and Stop; the approval that waits; and the question before a fresh start. When no module draws, a
// plain panel with the same controls stands in.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useTouchHoldToTalk } from "./assistant-hold.js";
import { useBack } from "./back.js";
import { boxKey, keyBox } from "./box-keys.js";
import { useDragToClose } from "./gestures.js";
import { keyHint } from "./keys.js";
import { Confirm } from "./model-confirm.js";
import {
    closePip,
    COMPACT,
    compactPip,
    composerDraft,
    markPipSeen,
    openPip,
    openPipFullView,
    pipAvailable,
    pipBoard,
    pipSessionOf,
    pipShown,
    pipUnread,
    sendPip,
    takeFocus,
    togglePip,
} from "./pip.js";
import { pipRows, waitingRows } from "./pip-rows.js";
import { usePipResize } from "./pip-window.js";
import { withQuote } from "./quote-text.js";
import { safeMode } from "./safe-mode.js";
import { memoryAvailable, PendingMemories } from "./sheets/memory.js";
import {
    api,
    attempt,
    closeSheet,
    dropQuote,
    giveBackQuote,
    navigate,
    notify,
    onItsWay,
    openSheet,
    store,
    takeInsert,
} from "./store.js";
import {
    Collapse,
    contextLevel,
    focusLost,
    formatBytes,
    formatTokens,
    html,
    Icon,
    modelLabel,
    railState,
    shortModelName,
    Spinner,
    Thumb,
    usePresence,
} from "./ui.js";
import { listViews, renderContribution, renderView, viewKey } from "./views.js";
import { MicButton, useDictation } from "./voice.js";

/** Below this width the panel is a sheet from the bottom edge; above it, a window in the corner. */
const NARROW = matchMedia("(max-width: 699px)");
const SIZES_ITSELF = globalThis.CSS?.supports?.("field-sizing", "content") ?? false;

/** Things to ask PiP on its first open: sent at once, or (ending in "…") put in the box to finish. */
const SUGGESTIONS = [
    "What needs me?",
    "What happened today?",
    "Start a session to …",
    "Every weekday at 9:00, tell me what changed overnight",
    "When CI fails on main in …",
];

/** How close PiP is to its own compaction limit, never beyond the model's context window. */
function contextOf(stats, size) {
    if (!size || stats?.contextTokens === undefined) {
        return null;
    }

    const used = stats.contextTokens;
    const at = store.state.server?.pipCompactAt;
    const limit = at > 0 ? Math.min(at, size) : size;
    const percent = Math.min(100, Math.round((used / limit) * 100));
    const estimated = stats.contextEstimated === true;
    const tokens = `${estimated ? "~" : ""}${formatTokens(used)} of ${formatTokens(limit)} tokens in PiP's context.`;
    const when =
        at > size
            ? `PiP's idle compaction limit is ${formatTokens(at)} tokens.`
            : at > 0
              ? `PiP compacts itself above ${formatTokens(at)} once idle.`
              : "Compact it when it grows.";
    const cap = at > size ? " The meter is capped at the model's context window." : "";

    return Object.freeze({
        percent,
        estimated,
        level: contextLevel(percent),
        title: `${tokens} ${when}${cap}`,
    });
}

const boxOf = (panel) => panel?.querySelector(".pip-composer-wrap textarea");

/** Put PiP's keys where they go: its box, or on a phone the panel, which brings up no keyboard. */
const focusPip = (panel) => (NARROW.matches ? panel : boxOf(panel))?.focus({ preventScroll: true });

// ─── The message box ─────────────────────────────────────────────────────────

/**
 * What of the message box outlives a change of the view around it: its dictation, whether it opens just now, and the
 * selection to give back in the new field. The draft itself is `composerDraft`.
 */
function useField(conversation) {
    const box = useRef(null);
    const opening = useRef(true);
    const held = useRef(null);
    // PiP's box takes Alt+V while it shows, over the session's. As the board, it is the box of PiP's conversation open in
    // the app's place, which a module can open to dictate (`pocket.openConversation`).
    const dictation = useDictation(box, composerDraft.changeText, { top: true, conversation });

    return { box, opening, held, dictation };
}

/** The text field itself. It takes the focus as PiP opens, and keeps it when another layout of the box takes over. */
function Editor({ field: { box, held, opening }, ...props }) {
    const fit = () => {
        const { current } = box;

        if (current && !SIZES_ITSELF) {
            current.style.height = "auto";
            current.style.height = `${Math.min(current.scrollHeight, 160)}px`;
        }
    };

    useLayoutEffect(fit, [props.value]);
    useEffect(() => {
        const field = box.current;
        let width;
        const observer = new ResizeObserver(([entry]) => {
            if (!SIZES_ITSELF && width !== entry.contentRect.width) {
                width = entry.contentRect.width;
                requestAnimationFrame(fit);
            }

            // A keyboard or rotation can push the last line below the fold. Leave edits higher up alone.
            if (document.activeElement === field && field.selectionStart === field.value.length) {
                field.scrollTop = field.scrollHeight;
            }
        });

        observer.observe(field);

        return () => observer.disconnect();
    }, []);
    // A phone's keyboard would cover the panel as it opens: there, the box waits for a tap, unless one asked for the
    // focus (Ask PiP). Elsewhere it takes the focus as it mounts, in the same task as the key that opened it, so the
    // next keys land here.
    useLayoutEffect(() => {
        const field = box.current;

        if (opening.current) {
            opening.current = false;
            const wanted = takeFocus();

            if (!NARROW.matches || wanted) {
                field.focus({ preventScroll: true });
            }
        } else if (held.current) {
            field.focus({ preventScroll: true });
            field.setSelectionRange(...held.current);
        }

        return () => {
            held.current =
                document.activeElement === field
                    ? [field.selectionStart, field.selectionEnd, field.selectionDirection]
                    : null;
        };
    }, []);

    return html`<textarea ref=${box} rows="1" ...${props}></textarea>`;
}

/** Nothing to close: on its board, PiP is the conversation in view. */
const stay = () => {};

/** What a layout of the box must have. The clip and the microphone can stay out: a file can be dropped, a word typed. */
const REQUIRED = ["Strips", "Editor", "Send"];

/** PiP's box with no module to lay it out. */
const plainBox = (parts) => () =>
    html`${parts.Strips()}
        <div class="pip-composer" data-part=${parts.Model ? "message-box" : undefined}>
            ${parts.Attach()}${parts.Editor()}${parts.Mic()}${parts.Send()}
        </div>
        ${parts.Model?.()}`;

/**
 * PiP's one message box, with its one draft (`composerDraft`): in its panel, or with `board` in the session's place,
 * where it takes what is put into that place's box (`insertIntoComposer`) and has the session box's theme parts.
 */
function Composer({ id, busy, field, board = false, model, children }) {
    const [saved, setSaved] = useState(() => {
        composerDraft.syncText();

        return composerDraft.state;
    });
    const { text, files, pending } = saved;
    const { box: ref, dictation } = field;
    const picker = useRef(null);
    const draft = store.state.pipDraft;
    // A passage to ask about (Ask PiP by a selection): it goes quoted before the next message.
    const quote = store.state.pipQuote;
    const change = composerDraft.changeText;
    const uploading = files.some((file) => file.state === "uploading");
    const hasMessage = text.trim() !== "" || files.length > 0 || Boolean(quote);
    const sendDisabled =
        !hasMessage || (uploading && !COMPACT.test(text.trim())) || Boolean(pending);

    useLayoutEffect(() => {
        const unsubscribe = composerDraft.subscribe(setSaved);

        setSaved(composerDraft.state);

        return unsubscribe;
    }, []);

    useEffect(() => {
        if (draft) {
            change(draft.text);
            ref.current?.focus();
            // Used: opened again later, the box keeps what was typed since.
            store.set({ pipDraft: null });
        }
    }, [draft?.n]);

    const insert = board ? store.state.composerInsert : null;

    useEffect(() => {
        const taken = insert && takeInsert(composerDraft.state.text, store.state.conversationId);

        if (taken?.files.length > 0) {
            composerDraft.addFiles(taken.files);
        }

        if (taken?.text) {
            change(taken.text);
            ref.current?.focus();
        }
    }, [insert?.n]);

    const submit = async (event) => {
        event?.preventDefault();
        // Read the durable-in-this-tab draft, not a render's text or an old panel's queue.
        const message = composerDraft.state.text.trim();
        const compact = COMPACT.exec(message);
        const quoted = store.state.pipQuote;

        if (message === "" && composerDraft.state.files.length === 0 && !quoted) {
            return;
        }

        if (compact && quoted) {
            notify("info", "A quote cannot go with a command. Remove the quote to run it.");

            return;
        }

        if (compact && id === undefined) {
            notify("error", "PiP is not ready yet. Try again in a moment.");

            return;
        }

        const token = composerDraft.begin(Boolean(compact));

        if (!token) {
            return;
        }

        // What shows is what goes: words still coming would land in the emptied box. The quote goes with the words, out
        // of PiP's box at once, so neither of PiP's places offers it again while it goes.
        dictation.stop(true);
        dropQuote(quoted);
        let success = false;

        try {
            // Compact never sends or removes the attachments waiting in the box.
            success = compact
                ? (await compactPip(id, compact[1]?.trim())) !== undefined
                : await sendPip(
                      id,
                      quoted ? withQuote(quoted.text, message) : message,
                      busy,
                      token.files.map((file) => file.attachment),
                      quoted?.session === undefined ? undefined : { session: quoted.session },
                  );
        } finally {
            composerDraft.finish(token, success);
        }

        if (!success) {
            giveBackQuote(quoted);
        }
    };

    const onPaste = (event) => {
        const pasted = [...(event.clipboardData?.files ?? [])];

        if (pasted.length === 0) {
            return; // Normal text paste retains the browser's caret/selection behavior.
        }

        event.preventDefault();
        composerDraft.addFiles(pasted);
        const words = event.clipboardData?.getData("text/plain") ?? "";
        const box = event.currentTarget;

        if (words) {
            const at = box.selectionStart;
            const end = box.selectionEnd;
            const current = composerDraft.state.text;

            change(`${current.slice(0, at)}${words}${current.slice(end)}`);
            requestAnimationFrame(() =>
                box.setSelectionRange(at + words.length, at + words.length),
            );
        }
    };

    const onKeyDown = (event) => {
        // A module's key (`pocket.composerKey`) comes first, as in the session's box.
        const keyed = keyBox(event.currentTarget, "pip", (value, start, end) => {
            change(value);
            requestAnimationFrame(() => ref.current?.setSelectionRange(start, end));
        });

        if (boxKey(event, keyed)) {
            event.preventDefault();

            return;
        }

        if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.isComposing &&
            event.keyCode !== 229
        ) {
            submit(event);
        }
    };

    const parts = {
        Strips: () => html`<div class="pip-extras">
            ${children}
            ${
                id !== undefined &&
                store.state.me?.role === "owner" &&
                (safeMode()
                    ? memoryAvailable(id) &&
                      html`<${PendingMemories} id=${id} before=${board ? undefined : closePip} />`
                    : listViews("core:pip-strip").map((strip) =>
                          renderContribution(
                              strip,
                              () => null,
                              () => ({ props: { id, before: board ? stay : closePip } }),
                          ),
                      ))
            }
            ${
                files.length > 0 &&
                html`<div class="pip-attachments" aria-label="Files attached to PiP">
                    ${files.map(
                        (file) => html`<div class="pip-attachment" key=${file.key}>
                            ${file.preview && html`<${Thumb} src=${file.preview} alt=${file.name} />`}
                            <span class="pip-attachment-name">${file.name}</span>
                            <span class="muted">${formatBytes(file.size)}</span>
                            ${
                                file.state === "uploading" &&
                                html`<${Spinner} label=${`Uploading ${file.name}`} />`
                            }
                            <button
                                type="button"
                                class="icon-button pip-attachment-remove"
                                aria-label=${`Remove ${file.name}`}
                                disabled=${onItsWay(pending?.files, file)}
                                onClick=${() => composerDraft.removeFile(file.key)}
                            >
                                <${Icon} name="close" size=${14} />
                            </button>
                        </div>`,
                    )}
                </div>`
            }
            <${Collapse} open=${Boolean(quote)} ms=${140}>
                ${() =>
                    html`<div class="quote-strip pip-quote-strip" data-part="quote-strip">
                        <${Icon} name="reply" size=${13} />
                        <span class="quote-strip-text">${quote.text}</span>
                        <button
                            type="button"
                            class="icon-button small"
                            aria-label="Remove the quote"
                            onClick=${() => dropQuote(quote)}
                        >
                            <${Icon} name="close" size=${12} />
                        </button>
                    </div>`}
            <//>
        </div>`,
        Attach: () => html`<input
                class="pip-file-picker"
                ref=${picker}
                type="file"
                multiple
                hidden
                disabled=${id === undefined}
                onChange=${(event) => {
                    composerDraft.addFiles([...(event.currentTarget.files ?? [])]);
                    event.currentTarget.value = "";
                }}
            />
            <button
                type="button"
                class="icon-button pip-attach"
                aria-label="Attach files to PiP"
                title="Attach files. Images need an image-capable model to be read inline."
                disabled=${id === undefined}
                onClick=${() => picker.current?.click()}
            >
                <${Icon} name="clip" size=${18} />
            </button>`,
        Editor: () => html`<${Editor}
            field=${field}
            value=${text}
            placeholder=${dictation.listening ? "Listening…" : busy ? "Tell PiP more…" : "Ask PiP…"}
            aria-label="Message to PiP"
            enterkeyhint="send"
            onInput=${(event) => change(event.currentTarget.value)}
            onPaste=${onPaste}
            onKeyDown=${onKeyDown}
        />`,
        Mic: () => html`<${MicButton} dictation=${dictation} class="pip-mic" size=${18} />`,
        Send: () =>
            busy && !hasMessage && !pending
                ? html`<button
                      type="button"
                      class="icon-button pip-send"
                      aria-label="Stop PiP"
                      title="Stop"
                      onClick=${() => attempt(() => api(`c/${id}/abort`, {}))}
                  >
                      <${Icon} name="stop" size=${18} />
                  </button>`
                : html`<button
                      type="button"
                      class=${`icon-button pip-send ${!sendDisabled ? "ready" : ""}`}
                      data-part=${board ? "send-button" : undefined}
                      aria-label="Send to PiP"
                      disabled=${sendDisabled}
                      onClick=${submit}
                  >
                      <${Icon} name="send" size=${18} />
                  </button>`,
        ...(model && { Model: model }),
    };

    return html`<div
        class="pip-composer-wrap"
        onDragOver=${(event) => {
            if ([...(event.dataTransfer?.types ?? [])].includes("Files")) {
                event.preventDefault();
            }
        }}
        onDrop=${(event) => {
            const dropped = [...(event.dataTransfer?.files ?? [])];

            if (dropped.length > 0) {
                event.preventDefault();
                composerDraft.addFiles(dropped);
            }
        }}
    >
        ${renderView("core:pip-box", plainBox(parts), () => ({
            model: {
                place: board ? "board" : "panel",
                ready: id !== undefined,
                busy,
                filled: hasMessage,
                sending: Boolean(pending),
                listening: dictation.listening,
            },
            actions: {
                focus: () => ref.current?.focus(),
                insert(words) {
                    if (typeof words === "string" && words.length <= INSERT_MAX) {
                        const now = composerDraft.state.text.trimEnd();

                        change(now ? `${now}\n\n${words}` : words);
                        ref.current?.focus();
                    }
                },
            },
            parts,
            required: model ? [...REQUIRED, "Model"] : REQUIRED,
        }))}
    </div>`;
}

/** The most text that a view puts in PiP's box at once, as `pocket.insertText`. */
const INSERT_MAX = 100_000;

/**
 * PiP's conversation as a board: in the session composer's place, PiP's own box (the panel's, with the same draft),
 * its model chip, the messages that wait over it, and `children` (the status line) under it.
 */
export function PipBoardBox({ children }) {
    const { view, pip, me } = store.state;
    const id = pip?.id ?? (view.conversation?.pip === true ? view.conversation.id : undefined);
    const ready = id !== undefined && view.conversation?.id === id;
    const live = ready ? view.live : { busy: false };
    const busy = live.busy === true;
    const compacting = ready && (live.compactions?.length ?? 0) > 0;
    const agent = ready ? view.agent : null;
    const model = modelLabel(agent);
    const thinking =
        agent?.reasoning && agent.thinkingLevel && agent.thinkingLevel !== "off"
            ? agent.thinkingLevel
            : "";
    const field = useField(id);
    const canChangeModel = ready && me?.role !== "viewer" && !busy && !compacting;

    const chip = () => html`<button
        type="button"
        class=${`model-chip pip-board-model ${agent?.available === false ? "warn" : ""}`}
        data-part="model-chip"
        disabled=${!canChangeModel}
        aria-label=${`PiP model: ${model}${thinking ? `, thinking ${thinking}` : ""}${agent?.available === false ? ", unavailable" : ""}`}
        title=${
            busy || compacting
                ? "Wait for PiP to finish before changing model or thinking."
                : "Change PiP's model and thinking level"
        }
        onClick=${() => openSheet({ type: "model", pipId: id, pipBoard: true })}
    >
        <${Icon} name="sparkle" size=${12} class="model-spark" />
        <span class="model-name">${shortModelName(model)}</span>
        ${
            agent?.available === false
                ? html`<span class="model-off">unavailable</span>`
                : thinking && html`<span class="model-level">${thinking}</span>`
        }
        <${Icon} name="chevron" size=${12} stroke=${2.2} class="model-caret" />
    </button>`;

    return html`<footer class="composer-wrap pip-board-box" data-part="composer">
        <div class="pip-waiting">
            ${waitingRows(view, busy).map(
                (row) => html`<div class="pip-you pending" key=${row.key}>
                    <div>${row.text}</div>
                    <div class="pip-pending-line">
                        <span>${row.note}</span>
                        <button
                            type="button"
                            class="pip-pending-withdraw"
                            onClick=${() => withdraw(id, view, row.key)}
                        >
                            Withdraw
                        </button>
                    </div>
                </div>`,
            )}
        </div>
        <${Composer} id=${id} busy=${busy} field=${field} board=${true} model=${chip} />
        ${children}
    </footer>`;
}

/** Take back a message of yours that still waits, by its row's key. */
function withdraw(id, view, key) {
    const item = (view.inbox ?? []).find((each) => `pending-${each.id}` === key);

    if (item && item.by === store.state.me?.id) {
        attempt(() => api(`c/${id}/withdraw`, { submissionId: item.id }));
    }
}

// ─── The panel ───────────────────────────────────────────────────────────────

/** The panel with no module to draw it: what was said as plain text, and every control that is the app's. */
const plainPanel =
    ({ model, actions, parts }) =>
    () =>
        html`<header class="pip-plain-head">
                <h2>PiP</h2>
                <span role="status">${model.status}</span>
                <button type="button" class="button small" onClick=${() => actions.expand()}>
                    Full view
                </button>
                <button
                    type="button"
                    class="icon-button"
                    aria-label="Close PiP"
                    onClick=${() => actions.close()}
                >
                    <${Icon} name="close" size=${18} />
                </button>
            </header>
            ${parts.Question()}
            <div class="pip-plain-body">
                ${model.rows.map(
                    (row) => html`<div key=${row.key} data-kind=${row.kind}>
                        ${row.quote && html`<blockquote>${row.quote}</blockquote>`}${row.text}
                        ${row.files && parts[row.files]()}
                        ${row.error && html`<p>${row.error}</p>`}
                    </div>`,
                )}
            </div>
            ${parts.Box()}`;

function PipPanel({ leaving, scrim }) {
    const { pip, pipView: view, me } = store.state;
    const ref = useRef(null);
    const id = pip?.id;
    const ready = id !== undefined && view.conversation?.id === id;
    const live = ready ? view.live : { busy: false };
    const busy = live.busy === true;
    const model = modelLabel(view.agent);
    // Calls of PiP's held for approval: the panel cannot answer them, so it says so and leads to where they can be.
    const waiting = ready ? (view.approvals ?? []) : [];
    const compacting = ready && (live.compactions ?? []).length > 0;
    // Where the focus was before the panel: read as it first renders, before its box takes the focus.
    const [before] = useState(() => document.activeElement);
    const [asking, setAsking] = useState(false);
    const field = useField(null);
    const drawnBy = `${viewKey("pip")} ${viewKey("core:pip-box")}`;

    usePipResize(ref, me?.id);
    useDragToClose(ref, { dir: "down", onClose: closePip, enabled: NARROW.matches, scrim });
    // Take keys away from the session even on a phone, without bringing up its keyboard. A quick
    // reopen keeps the same box. Blur it at once on close: Enter can beat the browser's inert blur.
    useLayoutEffect(() => {
        const panel = ref.current;
        const active = document.activeElement;

        if (leaving) {
            if (panel.contains(active)) {
                active.blur();
            }
        } else if (!panel.contains(active) && !store.state.sheet && !store.state.launcher) {
            focusPip(panel);
        }
    }, [leaving]);

    // Another view took over: a control that had the focus went with the old one. One elsewhere in the app keeps it.
    const drawn = useRef(drawnBy);

    useLayoutEffect(() => {
        const changed = drawn.current !== drawnBy;

        drawn.current = drawnBy;

        if (changed && !leaving && focusLost() && !store.state.sheet && !store.state.launcher) {
            focusPip(ref.current);
        }
    }, [drawnBy]);
    // Return focus only if no destination took it and no touch keyboard would pop back up.
    useEffect(() => {
        const panel = ref.current;

        return () => {
            const active = document.activeElement;

            if (
                before instanceof HTMLElement &&
                before.isConnected &&
                (active === document.body || panel?.contains(active)) &&
                !(
                    matchMedia("(pointer: coarse)").matches &&
                    before.matches("input, textarea, [contenteditable]")
                )
            ) {
                before.focus({ preventScroll: true });
            }
        };
    }, []);
    // A new approval starts the strip even if someone scrolled down through attached files.
    useLayoutEffect(() => {
        const strips = ref.current.querySelector(".pip-extras");

        if (waiting.length && strips) {
            strips.scrollTop = 0;
        }
    }, [waiting.length]);
    // What shows now counts as seen.
    useEffect(markPipSeen, [pip?.endedAt]);

    const openLink = (event) => {
        const anchor = event.target.closest?.("a[href]");
        const session = anchor ? pipSessionOf(anchor) : null;

        if (session === null) {
            return;
        }

        event.preventDefault();
        navigate(session);

        // On a phone the session is behind the panel: it steps aside.
        if (NARROW.matches) {
            closePip();
        }
    };

    const said = ready
        ? pipRows(view, id, busy)
        : { empty: false, stored: false, rows: Object.freeze([]), parts: {} };
    const hasModel = Boolean(view.agent?.model);
    const quiet = ready && !busy;

    const describe = () => ({
        model: {
            conversationId: id ?? null,
            ready,
            busy,
            compacting,
            state: !ready
                ? "loading"
                : waiting.length > 0
                  ? "waiting"
                  : compacting
                    ? "compacting"
                    : busy
                      ? "working"
                      : "idle",
            status:
                waiting.length > 0
                    ? "needs you"
                    : compacting
                      ? "compacting…"
                      : busy
                        ? "working…"
                        : "",
            model,
            hasModel,
            thinking:
                view.agent?.thinkingLevel === "off" ? null : (view.agent?.thinkingLevel ?? null),
            context: ready ? contextOf(view.stats, view.agent?.contextWindow) : null,
            user: me?.name ?? "",
            narrow: NARROW.matches,
            asking,
            empty: said.empty,
            rows: said.rows,
            suggestions: Object.freeze(
                SUGGESTIONS.map((text, index) =>
                    Object.freeze({
                        id: String(index),
                        text,
                        available: hasModel || text.endsWith("…"),
                    }),
                ),
            ),
            can: Object.freeze({
                chooseModel: quiet && !compacting,
                compact: quiet && !compacting && said.stored,
                fresh: quiet && said.stored,
                expand: ready,
            }),
        },
        actions: {
            close: closePip,
            expand: () => ready && openPipFullView(id),
            chooseModel: () => openSheet({ type: "model", pipId: id }),
            compact: () => quiet && !compacting && said.stored && compactPip(id),
            /** Asks first, in `Question`. */
            fresh: () => quiet && said.stored && setAsking(true),
            suggest(which) {
                const text = SUGGESTIONS[which];

                if (text?.endsWith("…")) {
                    openPip(text.slice(0, -1));
                } else if (text && ready && hasModel) {
                    sendPip(id, text, false);
                }
            },
            withdraw: (key) => ready && withdraw(id, view, key),
        },
        parts: {
            ...said.parts,
            Question: () => html`<div class="pip-fresh-ask">
                <${Confirm}
                    open=${asking && ready}
                    title="Start fresh?"
                    text="PiP forgets this conversation. You can still read it."
                    yes="Start fresh"
                    onNo=${() => setAsking(false)}
                    onYes=${() => {
                        focusPip(ref.current);
                        setAsking(false);
                        attempt(() => api(`c/${id}/reset`, {}));
                    }}
                />
            </div>`,
            Box: () => html`<${Composer} id=${id} busy=${busy} field=${field}>
                <${Collapse} open=${waiting.length > 0} ms=${140}>
                    ${() =>
                        html`<div class="pip-approval" role="status">
                            <${Icon} name="shield" size=${14} />
                            <span class="grow">
                                PiP waits for your approval: ${waiting[0].tool}
                            </span>
                            <button
                                type="button"
                                class="button small"
                                onClick=${() => openPipFullView(id)}
                            >
                                Review
                            </button>
                        </div>`}
                <//>
            <//>`,
        },
        required: ["Question", "Box"],
    });

    return html`<section
        class=${`pip-panel ${leaving ? "leaving" : ""}`}
        data-part="pip"
        data-state=${leaving ? "closing" : undefined}
        ref=${ref}
        role="dialog"
        tabindex="-1"
        inert=${leaving}
        aria-modal=${NARROW.matches ? "true" : undefined}
        aria-label="PiP, your assistant"
        onClick=${openLink}
    >
        <div class="pip-resize pip-resize-left" data-pip-resize="left" aria-hidden="true"></div>
        <div class="pip-resize pip-resize-top" data-pip-resize="top" aria-hidden="true"></div>
        <div class="pip-resize pip-resize-corner" data-pip-resize="corner" aria-hidden="true"></div>
        ${renderView("pip", () => plainPanel(describe())(), describe)}
    </section>`;
}

// ─── The mark in the corner ──────────────────────────────────────────────────

/**
 * How far the session's message box rises above the bottom of the window, as it grows (a held-messages bar, a queue,
 * a long draft) and as the window changes; null while there is none. The mark keeps above it.
 */
function useComposerRise(on) {
    const [rise, setRise] = useState(null);

    useEffect(() => {
        if (!on) {
            return undefined;
        }

        let box = null;
        let frame = 0;

        const measure = () => {
            frame = 0;
            const top = box?.getBoundingClientRect().top;

            setRise(top === undefined ? null : Math.max(0, Math.round(window.innerHeight - top)));
        };

        const later = () => {
            frame ||= requestAnimationFrame(measure);
        };

        const resized = new ResizeObserver(later);

        // The box comes and goes with the session in view: found again when the page changes.
        const find = () => {
            const found = document.querySelector('footer.composer-wrap[data-part="composer"]');

            if (found !== box) {
                resized.disconnect();
                box = found;

                if (box) {
                    resized.observe(box);
                }

                later();
            }
        };

        const changes = new MutationObserver(find);

        find();
        changes.observe(document.body, { childList: true, subtree: true });
        window.addEventListener("resize", later);
        window.visualViewport?.addEventListener("resize", later);

        return () => {
            cancelAnimationFrame(frame);
            resized.disconnect();
            changes.disconnect();
            window.removeEventListener("resize", later);
            window.visualViewport?.removeEventListener("resize", later);
        };
    }, [on]);

    return rise;
}

/** The mark in the corner: only while PiP works, or has something new. */
function PipMark() {
    const { pip } = store.state;
    const unread = pipUnread();
    // Its conversation in view says the same.
    const [state, leaving] = usePresence(
        pip && !pipBoard() && (pip.busy || unread) ? (pip.busy ? "busy" : "news") : null,
        150,
    );
    const rise = useComposerRise(state !== null);
    // A hold talks to PiP. The app hears it here, around the mark, so no view starts the microphone.
    const hold = useTouchHoldToTalk();

    if (state === null) {
        return null;
    }

    const label = state === "busy" ? "PiP is working: open PiP" : "PiP has something new: open PiP";
    const hint = keyHint("core:pip");

    return html`<div
        class="pip-corner"
        onPointerDown=${hold.onPointerDown}
        style=${rise === null ? undefined : `--composer-rise: ${rise}px`}
    >
        ${renderView(
            "core:pip-mark",
            () => html`<button
                type="button"
                class="pip-bubble"
                aria-label=${label}
                title=${`PiP${hint}`}
                onClick=${() => openPip()}
            >
                <${Icon} name="pip" size=${22} />
            </button>`,
            () => ({
                model: { state, leaving, label, hint },
                actions: { open: () => openPip() },
            }),
        )}
    </div>`;
}

/** PiP's panel while it is open (kept a moment after, to animate out), or its mark while it is not. */
export function PipHost() {
    // Never in both places: while PiP's conversation is in the session's place (moving from there to the corner, say),
    // the panel waits.
    const open = store.state.pipOpen && pipAvailable() && !pipBoard();
    const [kept, leaving] = usePresence(open || null, 200);
    // What a drag on the sheet dims as it goes: the scrim, not the app behind it.
    const scrim = useRef(null);

    // Back closes it, as it closes a sheet.
    useBack(Boolean(open), closePip);

    // As a board, not even the floating panel on its way out.
    if (!pipAvailable() || pipBoard()) {
        return null;
    }

    if (!kept) {
        return html`<${PipMark} />`;
    }

    // On phones a scrim dims what is behind the sheet, and a tap on it closes it; wide screens have none.
    return html`<div
            class=${`pip-scrim ${leaving ? "leaving" : ""}`}
            ref=${scrim}
            aria-hidden="true"
            onClick=${closePip}
        ></div>
        <${PipPanel} leaving=${leaving} scrim=${scrim} />`;
}

/** PiP in the rail: the way to it that is always there, marked while it works or has something new. */
export function PipRailButton() {
    const hold = useTouchHoldToTalk({ onBeforeStart: closeSheet });

    if (!pipAvailable()) {
        return null;
    }

    const { pip } = store.state;
    const pipOpen = pipShown();
    const unread = pipUnread();

    return html`<button
        class=${`list-item menu-row tool-row rail-button rail-pip ${pip?.busy ? "lit" : ""} ${pipOpen ? "open" : ""}`}
        data-part="rail-button"
        data-state=${railState(pipOpen, Boolean(pip?.busy))}
        title=${`PiP, your assistant${keyHint("core:pip")}`}
        aria-label=${["PiP", pip?.busy && "working", unread && "something new"].filter(Boolean).join(", ")}
        aria-pressed=${pipOpen}
        onPointerDown=${hold.onPointerDown}
        onClick=${() => {
            closeSheet();
            togglePip();
        }}
    >
        <${Icon} name="pip" size=${18} />
        <span class="tool-label">PiP</span>
        ${unread && html`<span class="rail-news" aria-hidden="true"></span>`}
    </button>`;
}
