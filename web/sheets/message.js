// What a message's menu does: copy, fork from here, and send again (with this model or another).
import { useEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    attempt,
    canSteer,
    closeSheet,
    navigate,
    notify,
    openSheet,
    scoped,
    store,
} from "../store.js";
import {
    copyText,
    html,
    Icon,
    modelLabel,
    plainText,
    replyText,
    Sheet,
    Spinner,
    Switch,
    writtenText,
} from "../ui.js";
import {
    choosePresentationMode,
    onPresentationMode,
    PRESENTATION_MODES,
    presentationMode,
    promptBefore,
    resendable,
} from "../entry-presentation.js";
import { parseAgentMessage } from "../agent-messages.js";
import { memoryAvailable } from "./memory.js";

// Only changed edits live here, never in the composer or browser storage. A session switch can
// unmount the editor without calling its close handler, so keep the change at input time.
const edits = new Map();
const EDIT_LIMIT = 16;
let listed;
let person;

addEventListener("pocket:signedOut", () => edits.clear());
store.subscribe(({ me, sessions, sessionsLoaded }) => {
    if (me === undefined || (me === person && sessions === listed)) {
        return;
    }

    if (me?.id !== person?.id || !canSteer() || scoped()) {
        edits.clear();
    } else if (sessionsLoaded && edits.size) {
        for (const [key, edit] of edits) {
            if (!sessions.some((session) => session.id === edit.session)) {
                edits.delete(key);
            }
        }
    }

    person = me;
    listed = sessionsLoaded ? sessions : undefined;
});

/** What each mode is called where a person chooses it. */
const MODE_NAMES = { open: "Show", folded: "Fold", hidden: "Hide" };

/**
 * How this browser shows inputs of one kind a module presents: as messages, folded to a line, or hidden until Find.
 * It changes every row of that kind in this browser.
 */
function PresentationChoice({ presentation }) {
    const kind = presentation.entryKind;
    const [mode, setMode] = useState(() => presentationMode(kind));

    useEffect(
        () =>
            onPresentationMode((changed, next) => {
                if (changed === kind) {
                    setMode(next);
                }
            }),
        [kind],
    );

    return html`<div class="setting wrap presented-choice" data-part="presented-choice">
        <div class="grow">
            <div class="small">Show inputs like this</div>
            <div class="muted small">
                Every “${presentation.label}” in this browser. Pi still reads them in full.
            </div>
        </div>
        <div class="segmented" role="group" aria-label=${`Show “${presentation.label}” inputs`}>
            ${PRESENTATION_MODES.map(
                (value) => html`<button
                    type="button"
                    class=${mode === value ? "on" : ""}
                    aria-pressed=${mode === value ? "true" : "false"}
                    onClick=${() => attempt(async () => choosePresentationMode(kind, value))}
                >
                    ${MODE_NAMES[value]}
                </button>`,
            )}
        </div>
    </div>`;
}

/** A message as the start of a lesson: one line, cut to a lesson's length. */
function lessonFrom(text) {
    const flat = text.replace(/\s+/g, " ").trim();

    return flat.length > 300 ? `${flat.slice(0, 299)}…` : flat;
}

/** A fork or send-again row that disables while a branch request is in flight. */
function actionItem(label, run, hint, disabled = false, ref) {
    return html`<button class="list-item" ref=${ref} disabled=${disabled} onClick=${run}>
        <span>${label}</span>
        ${hint && html`<span class="muted small">${hint}</span>`}
    </button>`;
}

/**
 * A control that shows in a sheet already open takes the keys: the sheet focused its field marked autofocus only when
 * it opened. On a touch screen a text field does not, so that no keyboard comes up over it: the sheet has them, not
 * the button that took the place of the row tapped (Send, under the finger).
 */
function useFocus(ref, shown) {
    useEffect(() => {
        const target = ref.current;

        if (!shown || !target) {
            return;
        }

        if (
            matchMedia("(pointer: coarse)").matches &&
            target.matches("input, textarea, [contenteditable]")
        ) {
            target.closest(".sheet")?.focus({ preventScroll: true });
        } else {
            target.focus({ preventScroll: true });
        }
    }, [shown]);
}

/** Send a message to Pi again in a fork: with this session's model, or another one. */
function SendAgain({ prompt, worktree, branching, onBranch }) {
    const { models, view } = store.state;
    const [choosing, setChoosing] = useState(false);
    const [query, setQuery] = useState("");
    const search = useRef(null);

    useFocus(search, choosing);
    const current = view.agent?.model;
    const needle = query.trim().toLowerCase();
    const others = models.filter(
        (model) =>
            !(model.provider === current?.provider && model.id === current?.modelId) &&
            (needle === "" ||
                `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(needle)),
    );

    return html`<div class="group-title">Send again in a new session</div>
    ${actionItem(`With ${modelLabel(view.agent)}`, () => onBranch(() => actions.resend(prompt.id, { worktree })), "same model", branching)}
    ${
        choosing
            ? html`<div class="message-model-search">
                <label class="search">
                    <${Icon} name="search" size=${16} />
                    <input
                        ref=${search}
                        placeholder="Search models"
                        value=${query}
                        disabled=${branching}
                        onInput=${(event) => setQuery(event.currentTarget.value)}
                    />
                </label>
            </div>
            ${others.map((model) =>
                actionItem(
                    model.name,
                    () =>
                        onBranch(() =>
                            actions.resend(prompt.id, {
                                model: { provider: model.provider, modelId: model.id },
                                worktree,
                            }),
                        ),
                    html`<span class="mono">${model.provider}</span>`,
                    branching,
                ),
            )}
            ${
                others.length === 0 &&
                html`<p class="muted small message-model-none" role="status">
                    ${needle === "" ? "No other models." : `No models match “${query.trim()}”.`}
                </p>`
            }`
            : actionItem("With another model…", () => setChoosing(true), undefined, branching)
    }`;
}

/** What can be done with one message: fork from it, edit it, send it again, or copy it. */
export function MessageSheet({ entryId }) {
    const { view, conversationId, me } = store.state;
    const entry =
        view.entries.get(entryId) ?? store.state.history?.find((each) => each.id === entryId);
    // Only a return from the editor (null) moves focus to its menu row, not the first opening.
    const [draft, setDraft] = useState(undefined);
    const editButton = useRef(null);
    const [worktree, setWorktree] = useState(false);
    const [branching, setBranching] = useState(false);
    // A presented input the view clipped: its whole text, for Copy and Remember.
    const [whole, setWhole] = useState(undefined);
    const field = useRef(null);
    const alive = useRef(true);
    const clipped = entry?.kind === "user" && entry.presentation?.clipped !== undefined;

    useEffect(() => {
        alive.current = true;

        return () => {
            alive.current = false;
        };
    }, []);
    // If the source or access changes under this sheet, the next edit starts afresh.
    useEffect(() => {
        if (draft != null && !field.current) {
            setDraft(null);
        }
    });
    useFocus(field, draft != null);
    useFocus(editButton, draft === null);
    useEffect(() => {
        if (draft == null) {
            return;
        }

        const onKey = (event) => {
            if (
                event.key !== "Escape" ||
                event.isComposing ||
                event.keyCode === 229 ||
                !field.current?.closest(".sheet")?.contains(document.activeElement)
            ) {
                return;
            }

            event.preventDefault();
            event.stopImmediatePropagation();

            if (!branching) {
                setDraft(null);
            }
        };

        addEventListener("keydown", onKey, true);

        return () => removeEventListener("keydown", onKey, true);
    }, [draft != null, branching]);

    const openBranch = (run) => {
        if (branching) {
            return;
        }

        setBranching(true);
        void attempt(async () => {
            const created = await run();

            navigate(created.id);
            notify("info", "Opened the new session. The original is unchanged.");
        }).finally(() => {
            if (alive.current) {
                setBranching(false);
            }
        });
    };

    useEffect(() => {
        if (!clipped) {
            return;
        }

        let gone = false;

        actions.fullEntry(entryId).then(
            (full) => {
                if (!gone && full?.kind === "user") {
                    setWhole({ written: writtenText(full), raw: full.text });
                }
            },
            () => {},
        );

        return () => {
            gone = true;
        };
    }, [entryId, clipped]);

    if (entry?.kind !== "user" && entry?.kind !== "assistant") {
        return html`<${Sheet} title="Message" onClose=${closeSheet}>
            <p class="muted">This message is not here anymore.</p>
        <//>`;
    }

    // Forks are new sessions: who may start one may fork.
    const canBranch = canSteer() && !scoped() && view.conversation?.kind === "session";
    // A message to Pi (from anyone), or one of its replies.
    const toPi = entry.kind === "user";
    // An input a module stored as its own kind is shown, copied, and remembered, never sent again.
    const again = !toPi || resendable(entry);
    // What an agent or the app sent shows as a card; here is the exact text Pi received.
    const fromAgent =
        toPi &&
        parseAgentMessage({
            text: entry.text,
            written: writtenText(entry),
            named: entry.from !== undefined,
            authored: view.authors?.[entry.id] !== undefined,
        }) !== null;
    // The exact text for a card's Show raw: nothing cut, not even after a heading that looks like an attachment list.
    const text = !toPi
        ? replyText(entry)
        : fromAgent
          ? (whole?.raw ?? entry.text)
          : (whole?.written ?? writtenText(entry));
    // Until its whole text is here, a clipped input has nothing to copy or remember.
    const waiting = clipped && whole === undefined;
    // A message of files alone has no words: its preview says so, and there is nothing to copy or remember.
    const filesAlone = toPi && text.trim() === "";
    // A reply of tool calls alone has no words either: no empty preview, and nothing to copy or remember.
    const noWords = !toPi && plainText(text).trim() === "";
    const prompt = toPi ? entry : promptBefore(entryId, view);

    const copy = () => {
        closeSheet();
        copyText(text).then(
            () => notify("info", "Copied."),
            () => notify("error", "Could not copy."),
        );
    };

    const canEdit = me && canBranch && toPi && again && !waiting;
    const key = `${me?.id}:${conversationId}:${entryId}`;
    const saved = edits.get(key);
    const resume = saved?.source === text && saved.original === entry.text;

    const startEdit = () => {
        if (resume) {
            setDraft(saved.value);

            return;
        }

        edits.delete(key);

        if (edits.size >= EDIT_LIMIT) {
            if (
                !confirm(`This tab holds ${EDIT_LIMIT} edits. Discard the oldest to start another?`)
            ) {
                return;
            }

            edits.delete(edits.keys().next().value);
        }

        setDraft(text);
    };

    if (canEdit && (draft === text || (resume && draft === saved.value))) {
        const canSubmit = draft.trim() !== "" && !branching;

        const edit = (value) => {
            edits.delete(key);

            if (value !== text) {
                edits.set(key, {
                    session: conversationId,
                    source: text,
                    original: entry.text,
                    value,
                });
            }

            setDraft(value);
        };

        const discard = () => {
            if (confirm("Discard your edit and start over from the original message?")) {
                edit(text);
            }

            field.current?.focus();
        };

        const submit = () => {
            if (!canSubmit) {
                return;
            }

            openBranch(async () => {
                const created = await actions.resend(entry.id, { text: draft, worktree });

                if (resume && edits.get(key) === saved) {
                    edits.delete(key);
                }

                return created;
            });
        };

        return html`<${Sheet} title="Edit and send again" onClose=${closeSheet}>
            <p class="muted small">
                Forks into a new session before this message; the original is unchanged.
            </p>
            <textarea
                ref=${field}
                rows="6"
                aria-label="Message to send again"
                value=${draft}
                disabled=${branching}
                onInput=${(event) => edit(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (
                        (event.metaKey || event.ctrlKey) &&
                        event.key === "Enter" &&
                        !event.isComposing
                    ) {
                        event.preventDefault();
                        submit();
                    }
                }}
            ></textarea>
            <div class="row">
                <button class="button" disabled=${branching} onClick=${() => setDraft(null)}>
                    Back
                </button>
                <button class="button primary grow" disabled=${!canSubmit} onClick=${submit}>
                    ${branching ? html`<${Spinner} /> Opening new session…` : "Send in a new session"}
                </button>
            </div>
            ${
                resume &&
                html`<div class="row">
                    <span class="muted small grow" role="status">
                        Edit kept in this tab until reload.
                    </span>
                    <button class="button ghost" disabled=${branching} onClick=${discard}>
                        Discard edit
                    </button>
                </div>`
            }
        <//>`;
    }

    return html`<${Sheet}
        title=${fromAgent ? "As Pi received it" : toPi ? "Message" : "Reply"}
        onClose=${closeSheet}
    >
        ${
            !noWords &&
            html`<div class="message-preview">
                ${filesAlone ? "(attachments)" : toPi ? text : plainText(text)}
            </div>`
        }
        ${
            toPi &&
            entry.presentation &&
            html`<${PresentationChoice} presentation=${entry.presentation} />`
        }
        ${
            canBranch &&
            view.conversation.inRepository &&
            html`<div class="sheet-list">
                <div class="extension message-worktree">
                    <div class="extension-main">New sessions get a git worktree of their own</div>
                    <${Switch}
                        on=${worktree}
                        disabled=${branching}
                        label="New sessions get a git worktree of their own"
                        onChange=${() => setWorktree(!worktree)}
                    />
                </div>
            </div>`
        }
        ${
            branching &&
            html`<p class="muted small message-branching" role="status">
                <${Spinner} /> Opening new session…
            </p>`
        }
        <div class="sheet-list message-actions">
            ${canBranch && !toPi && html`<div class="group-title">Fork into a new session</div>`}
            ${canBranch && !toPi && actionItem("Fork from here", () => openBranch(() => actions.fork(entry.id, { worktree })), "keeps the original", branching)}
            ${
                canEdit &&
                actionItem(
                    resume ? "Resume editing…" : "Edit and send again…",
                    startEdit,
                    resume ? "Draft in this tab" : undefined,
                    branching,
                    editButton,
                )
            }
            ${canBranch && again && prompt && html`<${SendAgain} prompt=${prompt} worktree=${worktree} branching=${branching} onBranch=${openBranch} />`}
            ${!filesAlone && !noWords && !waiting && html`<div class="group-title">This text</div>`}
            ${
                memoryAvailable() &&
                canSteer() &&
                !filesAlone &&
                !noWords &&
                !waiting &&
                actionItem(
                    "Remember…",
                    () => openSheet({ type: "memory", draft: lessonFrom(text) }),
                    undefined,
                    branching,
                )
            }
            ${!filesAlone && !noWords && !waiting && actionItem("Copy text", copy, undefined, branching)}
        </div>
    <//>`;
}
