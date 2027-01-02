// The message box of the board and of each thread. Keep unsent text here only in this tab and session.
import { kinds } from "./model.js";

const MAX_TEXT = 1200;
/** From here on, the box says how much room is left. */
const NEAR = 1000;
const EMPTY = { text: "", title: "", area: "", kind: "problem", feedback: false };

export function createCompose(pocket, live) {
    const { html, useEffect, useLayoutEffect, useRef, useState } = pocket;
    // The existing back-and-reopen cache is local to this module version. Never share it between sessions.
    const drafts = new Map();

    pocket.onConversation(() => drafts.clear());

    const written = (draft) => Boolean(draft.text || draft.title || draft.area);

    /**
     * `topic` is the thread to reply to; without it, this starts one, and offers `areas` that the board has already.
     * `onSent` runs once the board shows what was sent.
     */
    function Compose({ topic, areas = [], onSent, useDraft }) {
        const key = topic ?? "";
        const box = useRef(null);
        const [entry, setDraft] = useDraft(`compose:${key}`, () => drafts.get(key) ?? EMPTY, box);
        const submitted = useRef(null);
        const [busy, setBusy] = useState(false);
        const draft = entry ?? submitted.current ?? EMPTY;
        const [open, setOpen] = useState(() => written(draft));
        const [error, setError] = useState(() =>
            entry === null ? "Check the board before sending again." : "",
        );
        const form = useRef(null);
        const mounted = useRef(true);
        const feedback = !topic && draft.feedback;
        const text = draft.text.trim();
        const over = text.length - MAX_TEXT;
        const ready = Boolean(text) && over <= 0 && (!feedback || Boolean(draft.title.trim()));

        function change(part) {
            const next = { ...draft, ...part };

            submitted.current = null;
            setError("");
            setDraft(next);
        }

        useLayoutEffect(() => {
            if (entry && written(entry)) {
                drafts.set(key, entry);
            } else {
                drafts.delete(key);
            }
        }, [entry]);
        useLayoutEffect(
            () => () => {
                mounted.current = false;
            },
            [],
        );

        // As tall as its words, up to the height that the stylesheet gives it.
        useLayoutEffect(() => {
            const field = box.current;

            field.style.height = "auto";
            field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
        }, [draft.text, open]);

        // An empty box folds when the person goes on elsewhere.
        useEffect(() => {
            if (!open || written(draft)) {
                return undefined;
            }

            const away = (event) => {
                if (!form.current?.contains(event.target)) {
                    setOpen(false);
                }
            };

            addEventListener("pointerdown", away);

            return () => removeEventListener("pointerdown", away);
        }, [open, draft]);

        async function submit(event) {
            event?.preventDefault();

            if (!mounted.current || busy || !ready) {
                return;
            }

            const action = topic ? { action: "reply", topic, text } : { action: "post", text };

            if (feedback) {
                Object.assign(action, {
                    title: draft.title.trim(),
                    kind: draft.kind,
                    ...(draft.area.trim() ? { area: draft.area.trim() } : {}),
                });
            }

            // Once submitted this is not a draft. Only the sender retains the words while it waits.
            // A replacement gets a marker, never a request to repeat or an enabled copy of this post.
            submitted.current = draft;
            setBusy(true);
            setDraft(null);
            setError("");

            try {
                await live.send(action);

                submitted.current = null;

                if (mounted.current && !drafts.has(key)) {
                    setDraft(EMPTY);
                    setOpen(false);
                    onSent();
                }
            } catch (failure) {
                if (mounted.current) {
                    // A refusal can be about hidden values. Keep it editable here, not in either cache.
                    setError(failure.message);
                }
            } finally {
                setBusy(false);
            }
        }

        const verb = topic ? "Reply" : "Post";

        return html`<form
            ref=${form}
            class="ab-compose"
            data-open=${open || undefined}
            aria-label=${topic ? "Reply" : "New post"}
            onSubmit=${submit}
            onKeyDown=${(event) => {
                if (event.isComposing) {
                    return;
                }

                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    void submit(event);
                } else if (event.key === "Escape") {
                    // Esc leaves the box, and keeps its words.
                    event.preventDefault();
                    event.target.blur();
                    setOpen(written(draft));
                }
            }}
        >
            ${error && html`<div class="error-box" role="alert">${error}</div>`}
            ${
                open &&
                !topic &&
                html`<div class="segmented ab-type" role="group" aria-label="What to post">
                    ${[
                        [false, "Message"],
                        [true, "Feedback"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                type="button"
                                class=${draft.feedback === value ? "on" : ""}
                                aria-pressed=${draft.feedback === value}
                                onClick=${() => change({ feedback: value })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>`
            }
            ${
                feedback &&
                open &&
                html`<input
                        aria-label="Topic title"
                        placeholder="Title"
                        maxlength="100"
                        value=${draft.title}
                        onInput=${(event) => change({ title: event.target.value })}
                    />
                    <div class="ab-line">
                        <select
                            aria-label="Kind"
                            value=${draft.kind}
                            onChange=${(event) => change({ kind: event.target.value })}
                        >
                            ${kinds.map(
                                ([value, label]) =>
                                    html`<option key=${value} value=${value}>${label}</option>`,
                            )}
                        </select>
                        <input
                            aria-label="Area"
                            placeholder="Area"
                            maxlength="30"
                            list="ab-areas"
                            value=${draft.area}
                            onInput=${(event) => change({ area: event.target.value })}
                        />
                        <datalist id="ab-areas">
                            ${areas.map((area) => html`<option key=${area} value=${area} />`)}
                        </datalist>
                    </div>`
            }
            <div class="ab-send">
                <textarea
                    ref=${box}
                    rows="1"
                    dir="auto"
                    aria-label=${topic ? "Reply" : "New post"}
                    placeholder=${topic ? "Reply" : "Write to the board"}
                    value=${draft.text}
                    onFocus=${() => setOpen(true)}
                    onInput=${(event) => change({ text: event.target.value })}
                ></textarea>
                ${
                    open &&
                    html`<button
                        type="submit"
                        class="button primary"
                        title=${`${verb} (Ctrl or ⌘ + Enter)`}
                        disabled=${busy || !ready}
                    >
                        ${verb}
                    </button>`
                }
            </div>
            ${
                text.length > NEAR &&
                html`<div class="ab-room" data-over=${over > 0 || undefined} role="status">
                    ${over > 0 ? `${over} too long` : `${-over} left`}
                </div>`
            }
        </form>`;
    }

    return Compose;
}
