// The cards that wait on a person: Pi asks (its picks and typed answers kept until sent) and a tool's approval.
import { createRef } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { skipCoveringFiles } from "./panel-state.js";
import { personStorage } from "./person-storage.js";
import { actions, attempt, canSteer, navigate, store, viewSynced } from "./store.js";
import { html, Icon } from "./ui.js";

/** Only Open on a question asks for its answer box. Opening the session itself does not. */
export function openApproval(approval, event) {
    navigate(approval.conversationId);

    if (approval.form && matchMedia("(pointer: fine)").matches) {
        const target = event.pointerType === "touch" ? null : createRef();
        const { me } = store.state;

        if (target && approval.at != null && me && canSteer() && approval.requestedBy === me.id) {
            skipCoveringFiles();
        }

        store.set({ openingAsk: { approval, target } });
    }
}

// Reserve focus instead of letting Steer take it, even if a cached view mounts the
// composer first. Only the first live view can give it to this particular card.
export function useOpeningAsk() {
    const { openingAsk, conversationId, missing, me, board, page, sheet, launcher } = store.state;
    const moved = useRef(null);
    const here = openingAsk?.approval.conversationId === conversationId;
    const waiting = here && !missing && me !== null && (!me || !viewSynced(conversationId));

    useLayoutEffect(() => {
        if (!openingAsk) {
            return;
        }

        if (waiting) {
            const cancel = (event) => {
                // Folding Priority's preview returns focus to Review, not a new destination.
                if (event.type !== "focusin" || !event.target.matches("[data-review]")) {
                    moved.current = openingAsk;
                }
            };

            addEventListener("focusin", cancel, true);
            addEventListener("pointerdown", cancel, true);
            addEventListener("keydown", cancel, true);

            return () => {
                removeEventListener("focusin", cancel, true);
                removeEventListener("pointerdown", cancel, true);
                removeEventListener("keydown", cancel, true);
            };
        }

        store.set({ openingAsk: null });

        if (
            here &&
            !board &&
            !page &&
            !sheet &&
            !launcher &&
            moved.current !== openingAsk &&
            !document.querySelector('.layout > [aria-modal="true"]:not(.leaving)')
        ) {
            openingAsk.target?.current?.focus();
        }
    }, [openingAsk, waiting]);

    return here;
}

/**
 * A command a word at a time, each kept whole on its line (`.cmd-word`): a narrow card breaks it between words, not
 * after the dashes of a flag. The text, and what a copy takes, stay as they were.
 */
function words(text) {
    return String(text ?? "")
        .split(/(\s+)/)
        .map((part, index) =>
            index % 2 === 1 || part === "" ? part : html`<span class="cmd-word">${part}</span>`,
        );
}

/** The short label for the waiting cards, on an activity group or the jump to the cards. */
export function pendingLabel(approvals) {
    const questions = approvals.filter((each) => each.form).length;

    if (questions && questions !== approvals.length) {
        return "Decisions pending";
    }

    if (questions) {
        return questions === 1 ? "Question pending" : "Questions pending";
    }

    return approvals.length === 1 ? "Approval pending" : "Approvals pending";
}

function AskChoices({ field, chosen, busy, onChange, target }) {
    const { picked, other } = chosen;

    const pick = (label) => {
        const on = picked.includes(label);
        const next = field.multiple
            ? on
                ? picked.filter((each) => each !== label)
                : [...picked, label]
            : [label];

        onChange({ picked: next, other: "" });
    };

    return html`<fieldset
        class="ask-choices"
        data-multiple=${field.multiple ? "" : undefined}
        tabindex="-1"
        ref=${field.other ? null : target}
        disabled=${busy}
    >
        <legend class="ask-question">
            ${field.header && html`<span class="ask-header">${field.header}</span>`}
            <span>${field.label}</span>
            ${field.multiple && html`<span class="ask-hint">Choose one or more</span>`}
        </legend>
        <div class="ask-options">
            ${field.choices.map(
                (choice) => html`<button
                    type="button"
                    class="ask-option"
                    key=${choice.label}
                    aria-pressed=${picked.includes(choice.label)}
                    onClick=${() => pick(choice.label)}
                >
                    <span class="ask-option-label">${choice.label}</span>
                    ${choice.description && html`<span class="ask-option-text">${choice.description}</span>`}
                </button>`,
            )}
        </div>
        ${
            field.other &&
            html`<input
                class="ask-other"
                ref=${target}
                type="text"
                aria-label=${`Your own answer to: ${field.label}`}
                placeholder=${field.placeholder ?? "Or type your own answer"}
                value=${other}
                onInput=${(event) => onChange({ picked: [], other: event.currentTarget.value })}
            />`
        }
    </fieldset>`;
}

function choiceValue(field, { picked, other }) {
    if (other.trim() !== "") {
        return other;
    }

    return field.choices
        .map((choice) => choice.label)
        .filter((label) => picked.includes(label))
        .join("\n");
}

// Unsent answers belong to this approval, and to the person who may answer it. Another approval, or a
// form that changed, starts empty rather than showing answers that no longer fit. They are kept by
// session, each under its approval's id and its call (or the time it asked, with no call): an id is
// unique only while it waits, so a later ask with the same id is another, but its call asking again,
// as after a restart, is the same ask.
const askKey = (conversationId) => `ask.${conversationId}`;
const askEntry = (approval) => `${approval.id}@${approval.callId ?? approval.createdAt}`;

/**
 * The approvals waiting in `conversationId` as the server last sent them, or undefined while the tab shows a view it
 * kept, or another session: a kept view may be old, and list asks that ended or miss one asked meanwhile.
 */
const waitingIn = (conversationId) =>
    viewSynced(conversationId) ? (store.state.view.approvals ?? []) : undefined;

/**
 * The unsent answers kept for the session of `approval`, with `change` made to its own (`undefined` leaves it, `null`
 * drops it). With the session's approvals as the server sent them, what belongs to an approval no longer waiting goes,
 * also one that ended while another session showed; with none, nothing else goes.
 */
function keptAsks(approval, change) {
    let all = {};

    try {
        const saved = JSON.parse(personStorage.get(askKey(approval.conversationId)) ?? "null");

        all = typeof saved === "object" && saved !== null && !Array.isArray(saved) ? saved : {};
    } catch {
        all = {};
    }

    const waiting = waitingIn(approval.conversationId);
    const live = waiting && new Set(waiting.map(askEntry));
    const kept = Object.fromEntries(
        Object.entries(all).filter(([entry]) => live === undefined || live.has(entry)),
    );

    if (change === null) {
        delete kept[askEntry(approval)];
    } else if (change !== undefined) {
        kept[askEntry(approval)] = change;
    }

    if (JSON.stringify(kept) !== JSON.stringify(all)) {
        const empty = Object.keys(kept).length === 0;

        personStorage.set(askKey(approval.conversationId), empty ? null : JSON.stringify(kept));
    }

    return kept;
}

function emptyAsk(field) {
    return field.choices ? { picked: [], other: "" } : "";
}

function keptAsk(form, saved) {
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) {
        return null;
    }

    const values = {};

    for (const field of form.fields) {
        const value = saved[field.name];

        if (field.choices) {
            const picked = Array.isArray(value?.picked) ? value.picked : null;
            const other = typeof value?.other === "string" ? value.other : null;
            const labels = new Set(field.choices.map((choice) => choice.label));

            if (
                picked === null ||
                other === null ||
                picked.some((label) => typeof label !== "string" || !labels.has(label)) ||
                (!field.multiple && picked.length > 1) ||
                (!field.other && other !== "")
            ) {
                return null;
            }

            values[field.name] = { picked, other };
        } else if (typeof value === "string") {
            values[field.name] = value;
        } else {
            return null;
        }
    }

    return values;
}

const emptyAnswers = (form) =>
    Object.fromEntries(form.fields.map((field) => [field.name, emptyAsk(field)]));

function initialAnswers(approval) {
    const saved = keptAsk(approval.form, keptAsks(approval)[askEntry(approval)]);

    // One that does not fit goes, or it would come back if the form fit it again.
    if (saved === null) {
        keptAsks(approval, null);
    }

    return saved ?? emptyAnswers(approval.form);
}

/** Sent only by that person, and declined by anyone who can steer. Only the `ask` tool passes what is typed on to Pi. */
function AskCard({ approval }) {
    const { me, users } = store.state;
    const form = approval.form;
    const owner = users?.find?.((each) => each.role === "owner")?.id;
    const mine = me != null && (approval.requestedBy ?? owner) === me.id;
    // A device copy can draw before /api/me unlocks this person's drafts. Only an untouched
    // card stays null: even clearing a field by hand counts as a newer edit.
    const [draft, setValues] = useState(() => (mine ? initialAnswers(approval) : null));
    const values = draft ?? emptyAnswers(form);
    const [busy, setBusy] = useState(false);
    const who =
        users?.find?.((each) => each.id === approval.requestedBy)?.name ??
        "the person Pi works for";
    const typed = Object.fromEntries(
        form.fields.map((field) => [
            field.name,
            field.choices ? choiceValue(field, values[field.name]) : values[field.name],
        ]),
    );
    const ready = form.fields.every((field) => typed[field.name] !== "");
    // Only a card of plain fields hides what is typed from Pi: the `ask` tool's answers are for Pi.
    const plain = form.fields.some((field) => !field.choices);

    const change = (next) => {
        setValues(next);

        // A secret is typed again after a switch or a reload: it never goes to the browser's storage.
        if (mine) {
            const kept = form.fields.map((field) => [
                field.name,
                field.secret ? "" : next[field.name],
            ]);

            keptAsks(approval, Object.fromEntries(kept));
        }
    };

    // As the server's view of its session comes (also after one this tab kept), asks that ended there go.
    const synced = viewSynced(approval.conversationId);
    const opening = store.state.openingAsk?.approval;
    const target =
        mine &&
        !busy &&
        synced &&
        canSteer() &&
        opening?.id === approval.id &&
        opening.conversationId === approval.conversationId &&
        opening.at === approval.createdAt
            ? store.state.openingAsk.target
            : null;
    const first = form.fields.find((field) => !typed[field.name]) ?? form.fields[0];

    useLayoutEffect(() => {
        if (mine && synced && !busy) {
            if (draft === null) {
                const restored = initialAnswers(approval);

                setValues((current) => current ?? restored);
            } else {
                keptAsks(approval);
            }
        }
    }, [mine, synced, busy]);
    // The card is shown only while its approval waits. It leaving the server's view of its session (answered elsewhere,
    // cancelled, or the run stopped) drops what was typed. A switch to another session keeps it.
    useEffect(
        () => () => {
            const waiting = waitingIn(approval.conversationId);

            if (
                mine &&
                waiting !== undefined &&
                !waiting.some((each) => askEntry(each) === askEntry(approval))
            ) {
                keptAsks(approval, null);
            }
        },
        [approval.id, mine],
    );

    const answer = (allow) => {
        setBusy(true);
        attempt(() => actions.approve(approval.id, allow, allow ? typed : undefined))
            // `attempt` gives undefined when the server turned the answer down: what was typed stays, to try again.
            .then((done) => done !== undefined && keptAsks(approval, null))
            .finally(() => setBusy(false));
    };

    return html`<form
        class="approval ask"
        data-part="approval"
        onSubmit=${(event) => {
            event.preventDefault();

            if (mine && ready && !busy) {
                answer(true);
            }
        }}
    >
        <div class="approval-head">
            <span class="approval-shield" aria-hidden="true"><${Icon} name="shield" size=${16} /></span>
            <div class="approval-title">
                <span class="approval-ask">${form.title}</span>
                ${form.text && html`<span class="approval-reason">${form.text}</span>`}
            </div>
        </div>
        ${
            mine
                ? html`${form.fields.map((field) =>
                      field.choices
                          ? html`<${AskChoices}
                                key=${field.name}
                                field=${field}
                                target=${first === field ? target : null}
                                chosen=${values[field.name]}
                                busy=${busy}
                                onChange=${(chosen) => change({ ...values, [field.name]: chosen })}
                            />`
                          : html`<label class="ask-field" key=${field.name}>
                                <span>${field.label}</span>
                                <input
                                    type=${field.secret ? "password" : "text"}
                                    name=${field.name}
                                    ref=${first === field ? target : null}
                                    value=${values[field.name]}
                                    placeholder=${field.placeholder ?? ""}
                                    autocomplete=${field.autocomplete ?? "off"}
                                    autocapitalize="off"
                                    spellcheck="false"
                                    disabled=${busy}
                                    onInput=${(event) =>
                                        change({
                                            ...values,
                                            [field.name]: event.currentTarget.value,
                                        })}
                                />
                            </label>`,
                  )}
                  ${
                      plain &&
                      html`<div class="muted small">
                          What you type goes to the page or tool that asked. Pi does not see it.
                      </div>`
                  }`
                : html`<div class="muted small">Waiting for ${who} to answer.</div>`
        }
        ${
            me &&
            canSteer() &&
            html`<div class="approval-actions">
                <button type="button" class="button deny" disabled=${busy} onClick=${() => answer(false)}>
                    Decline
                </button>
                ${
                    mine &&
                    html`<button type="submit" class="button primary" disabled=${busy || !ready}>
                        ${form.submit}
                    </button>`
                }
            </div>`
        }
    </form>`;
}

export function AskAnswers({ answers }) {
    return html`<dl class="ask-answers">
        ${answers.map(
            (each, at) => html`<div class="ask-answer" key=${at}>
                <dt>
                    <span class="ask-header">${each.header}</span>
                    <span>${each.question}</span>
                </dt>
                <dd>${each.answer}</dd>
            </div>`,
        )}
    </dl>`;
}

/** What someone did with a call that waited for them: an ask (`host.ask`) is answered or declined. */
export function decided(decision) {
    if (decision.ask) {
        return decision.allow ? "Answered" : "Declined";
    }

    return decision.allow ? "Allowed" : "Denied";
}

export function ApprovalCard({ approval }) {
    if (approval.form) {
        // One card for each ask: a later one with the same id starts anew.
        const key = `${approval.conversationId}:${askEntry(approval)}`;

        return html`<${AskCard} key=${key} approval=${approval} />`;
    }

    const { me, server } = store.state;
    const [busy, setBusy] = useState(false);

    const answer = (allow) => {
        setBusy(true);
        attempt(() => actions.approve(approval.id, allow)).finally(() => setBusy(false));
    };

    // With approvals that need someone else, a guest cannot allow a call their own message led to (the server checks too).
    const ownCall =
        server?.approvalRule === "others" &&
        me?.role !== "owner" &&
        approval.requestedBy === me?.id;

    return html`<div class="approval" data-part="approval">
        <div class="approval-head">
            <span class="approval-shield" aria-hidden="true"><${Icon} name="shield" size=${16} /></span>
            <div class="approval-title">
                <span class="approval-ask">Lancet Guard asks before this ${approval.tool} call</span>
                <span class="approval-reason">${approval.reason}</span>
            </div>
        </div>
        <pre class="cmd">${approval.tool === "bash" && html`<span class="cmd-sign">$ </span>`}${words(approval.subject)}</pre>
        ${
            !canSteer()
                ? html`<div class="muted small">Waiting for someone who can steer to answer.</div>`
                : html`${
                      ownCall &&
                      html`<div class="muted small">
                          Someone else has to allow this: it came from your message. You can deny it.
                      </div>`
                  }
                <div class="approval-actions">
                    <button class="button deny" disabled=${busy} onClick=${() => answer(false)}>
                        Deny
                    </button>
                    ${
                        !ownCall &&
                        html`<button
                            class="button primary"
                            disabled=${busy}
                            onClick=${() => answer(true)}
                        >
                            Allow
                        </button>`
                    }
                </div>`
        }
    </div>`;
}
