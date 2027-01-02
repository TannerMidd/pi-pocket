// The cards that wait on a person: Pi asks (its picks and typed answers kept until sent) and a tool's approval.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { applyCustomization } from "./live-apply.js";
import { personStorage } from "./person-storage.js";
import { control, decisionProps } from "./control-view.js";
import { ResetReview, reviewIndex, reviewProps } from "./review.js";
import { safeMode } from "./safe-mode.js";
import { actions, attempt, canSteer, navigate, store, viewSynced } from "./store.js";
import { settledFor } from "./transcript-shared.js";
import { html, Icon } from "./ui.js";

export function openApproval(approval, event) {
    navigate(approval.conversationId);

    if (approval.form && event.pointerType !== "touch" && matchMedia("(pointer: fine)").matches) {
        store.set({ openingAsk: { approval } });
    }
}

// Its card ends the opening (`AskCard`). With no card to come (answered already, or the session left), it ends here:
// the session's message box takes the focus again on its next open.
export function useOpeningAsk() {
    const { openingAsk, conversationId, view } = store.state;
    const here = openingAsk?.approval.conversationId === conversationId;
    const gone =
        openingAsk != null &&
        (!here ||
            (viewSynced(conversationId) &&
                !view.approvals?.some((each) => each.id === openingAsk.approval.id)));

    useEffect(() => {
        if (gone) {
            store.set({ openingAsk: null });
        }
    }, [gone]);

    return here;
}

// A narrow card breaks a command between words, not after the dashes of a flag.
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
function AskCard({ approval, fresh, section }) {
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
    const opening = store.state.openingAsk?.approval.id === approval.id;
    const target = useRef(null);
    const first = form.fields.find((field) => !typed[field.name]) ?? form.fields[0];

    useEffect(() => {
        if (opening && synced) {
            store.set({ openingAsk: null });

            const { board, page, sheet, launcher } = store.state;

            // Not from what opened over the session meanwhile.
            if (
                mine &&
                !busy &&
                canSteer() &&
                !board &&
                !page &&
                !sheet &&
                !launcher &&
                !document.querySelector('.layout > [aria-modal="true"]:not(.leaving)')
            ) {
                target.current?.focus();
            }
        }
    }, [opening, synced]);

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

    const canAnswer = me && canSteer();
    const fields = {
        Title: html`<span class="approval-ask">${form.title}</span>`,
        Reason: form.text && html`<span class="approval-reason">${form.text}</span>`,
        Fields:
            mine &&
            html`${form.fields.map((field) =>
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
            )}`,
        Notice: !mine
            ? html`<div class="muted small">Waiting for ${who} to answer.</div>`
            : plain &&
              html`<div class="muted small">
                  What you type goes to the page or tool that asked. Pi does not see it.
              </div>`,
        Cancel:
            canAnswer &&
            html`<button
                type="button"
                class="button deny"
                disabled=${busy}
                onClick=${() => answer(false)}
            >Decline</button>`,
        Confirm:
            canAnswer &&
            mine &&
            html`<button
                type="submit"
                class="button primary"
                disabled=${busy || !ready}
                onClick=${(event) => {
                    // requestSubmit() can produce a trusted submit. A custom tree needs the actual
                    // button click (also sent for Enter), not an event on the form.
                    if (guard) {
                        event.preventDefault();

                        if (event.isTrusted && ready && !busy && canSteer()) {
                            answer(true);
                        }
                    }
                }}
            >${form.submit}</button>`,
    };
    const custom = cardLayout("question", fields, busy);
    const guard = decisionProps(custom, "question");

    return html`<form
        class=${`approval ask ${fresh ? "arriving" : ""}`}
        data-part="approval"
        data-review-section=${section}
        ...${reviewProps("approval")}
        ...${guard}
        onSubmit=${(event) => {
            event.preventDefault();

            if (!guard && mine && ready && !busy) {
                answer(true);
            }
        }}
    >
        ${cardBody(fields, custom)}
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

/** Show each operation, including a helper that the inverse removes. An older card cannot consent. */
function changesOf({ file, group }) {
    const helpers = group.helpers ?? [{ file, operation: "edit" }];

    return [
        ...helpers.map(({ file: path, operation }) => {
            if (path === file && operation === "edit") {
                return `${path} (shared)`;
            }

            const verb =
                operation === "create"
                    ? "Create"
                    : operation === "edit"
                      ? "Edit"
                      : "Remove created helper";

            return `${verb}: ${path}`;
        }),
        ...group.members.map(({ file: member, files }) =>
            files.length === 0 ? `${member}: no file of its own` : `${member}: ${files.join(", ")}`,
        ),
    ].join("\n");
}

function pick(choice, option = choice.options[0]) {
    return { choiceId: choice.id, value: option.value, variant: option.variants[0] ?? "" };
}

function ApprovalPicker({ choice, selected, change, busy }) {
    const { value, variant } = selected;
    const { variants } = choice.options.find((each) => each.value === value);

    return html`<div class="approval-picker">
        <label class="ask-field">
            <span>${choice.label}</span>
            <select
                disabled=${busy}
                value=${value}
                onChange=${(event) => {
                    const next = choice.options[event.currentTarget.selectedIndex];

                    change(pick(choice, next));
                }}
            >
                ${choice.options.map(
                    (option) => html`<option value=${option.value}>${option.label}</option>`,
                )}
            </select>
        </label>
        ${
            variants.length > 0 &&
            html`<label class="ask-field">
                <span>${choice.variantLabel}</span>
                <select
                    disabled=${busy}
                    value=${variant}
                    onChange=${(event) => change({ ...selected, variant: event.currentTarget.value })}
                >
                    ${variants.map((entry) => html`<option value=${entry}>${entry}</option>`)}
                </select>
            </label>`
        }
    </div>`;
}

// The navigator sees only ordinal numbers and question/approval, not who, what, or any answer.
export function approvalIndex(approvals, column) {
    if (!approvals.length || store.state.sheet) {
        return null;
    }

    const sections = approvals.map(({ form }, i) => [
        `decision-${i}`,
        `${form ? "Question" : "Approval"} ${i + 1}`,
    ]);

    return reviewIndex("approval", sections, column, () => column.current?.focus());
}

function cardLayout(flow, fields, busy) {
    return control(flow, fields, {
        busy,
        optional: { Shield: html`<${Icon} name="shield" size=${16} />` },
    });
}

function cardBody(fields, custom) {
    const reset = html`<${ResetReview} flow="approval" />`;

    if (custom) {
        return [custom.reset, reset, custom.body];
    }

    return html`<div class="approval-head">
        ${reset}
        <span class="approval-shield" aria-hidden="true"><${Icon} name="shield" size=${16} /></span>
        <div class="approval-title">${fields.Title}${fields.Reason}</div>
    </div>
    ${fields.Subject}${fields.Choice}${fields.Fields}${fields.Notice}
    ${fields.Cancel && html`<div class="approval-actions">${fields.Cancel}${fields.Confirm}</div>`}`;
}

/**
 * Beta 5 seam, frozen (`beta5-contracts.md`): the props of the card that the host's `Decisions` surface mounts
 * (`web/decisions.js`, Track E) for each waiting approval, question, `ui` wait, and subagent or linked-session approval.
 * Track B2 owns what the card says and does; a change to these props goes through the lead as a seam change.
 *
 * @typedef {object} ApprovalCardProps
 * @property {object} approval 1 entry of a session's `approvals` as the server sends it (it carries its
 *     `conversationId`; `form` is set for a question or a `ui` wait). The card reads the person and the server from the
 *     store, and answers through `actions.approve`.
 * @property {string} section The card's place in the review order of its surface: `decision-<index>`, the same index as
 *     in `approvalIndex`.
 */

/** @param {ApprovalCardProps} props */
export function ApprovalCard({ approval, section }) {
    const [fresh] = useState(() => settledFor === approval.conversationId);

    if (approval.form) {
        // One card for each ask: a later one with the same id starts anew.
        const key = `${approval.conversationId}:${askEntry(approval)}`;

        return html`<${AskCard} key=${key} approval=${approval} fresh=${fresh} section=${section} />`;
    }

    const { me, server } = store.state;
    const [busy, setBusy] = useState(false);

    const [edited, change] = useState(null);
    const choice = approval.ownerOnly && approval.choice;
    const selected = choice && (edited?.choiceId === choice.id ? edited : pick(choice));
    const customization =
        approval.ownerOnly && approval.tool === "apply_customization" && approval.customization;
    // 1 change of a whole app (design §2.4): 1 card, with the look and "Let Pi update this app" as choices.
    const app = customization?.app;
    const [updates, setUpdates] = useState(false);

    const answer = (allow, look = true) => {
        setBusy(true);
        attempt(async () => {
            const result = await actions.approve(approval.id, allow, allow && selected, {
                customization: Boolean(customization),
                // Only this card shows all that such a change reaches, so only it can name it.
                group: app
                    ? { schema: "app", digest: app.digest, look: app.look && look, updates }
                    : customization?.group?.schema === "group-2" &&
                        Array.isArray(customization.group.helpers)
                      ? { schema: "group-2", digest: customization.group.digest }
                      : customization?.disable
                        ? { schema: "disable", digest: customization.disable.digest }
                        : customization?.npm
                          ? { schema: "npm", digest: customization.npm.digest }
                          : customization?.build
                            ? { schema: "build", digest: customization.build.digest }
                            : customization?.storeUndo
                              ? { schema: "store-undo", digest: customization.storeUndo.digest }
                              : undefined,
            });

            if (
                customization &&
                allow &&
                result?.ok &&
                (result.customization?.file === customization.file ||
                    (app && result.customization?.kind === "app"))
            ) {
                await applyCustomization(result.customization);
            }
        }).finally(() => setBusy(false));
    };

    // With approvals that need someone else, a guest cannot allow a call their own message led to (the server checks too).
    const ownCall =
        server?.approvalRule === "others" &&
        me?.role !== "owner" &&
        approval.requestedBy === me?.id;

    if (approval.ownerOnly && me?.role !== "owner") {
        return null;
    }

    const edit = customization?.edit;
    const group = customization?.group;
    const pending = customization?.pending;
    const subject = customization ? customization.summary : approval.subject;
    const review = approval.tool === "team" && approval.ownerOnly;
    const title = customization
        ? group
            ? customization.file.startsWith("_")
                ? `${group.undo ? "Undo the last change of" : "Change"} ${customization.file} and the ${group.members.length} extensions that use it?`
                : `${group.undo ? "Undo the last change of" : "Change"} ${group.members.length} ${group.members.length === 1 ? "extension" : "extensions"} together?`
            : edit || app
              ? `${app ? customization.title : `Change ${customization.title}`}?`
              : customization.npm ||
                  customization.disable ||
                  customization.build ||
                  customization.storeUndo
                ? `${customization.title}?`
                : `Turn on ${customization.file}?`
        : review
          ? "Review worker command"
          : choice
            ? `Allow this ${approval.tool} call?`
            : `Lancet Guard asks before this ${approval.tool} call`;

    const steer = canSteer();
    const fields = {
        Title: html`<span class="approval-ask">${pending ? "Preparing the approved change…" : title}</span>`,
        Reason: html`<span class="approval-reason">${pending ? "Keep this session open in the original tab. Pi waits up to 10 minutes for it to return." : approval.reason}</span>`,
        Subject: html`<pre class="cmd">${approval.tool === "bash" && html`<span class="cmd-sign">$ </span>`}${words(subject)}${edit && `\n\n${edit.files.join("\n")}`}${group && `\n\n${changesOf(customization)}`}</pre>`,
        Choice:
            choice &&
            html`<${ApprovalPicker}
                key=${choice.id}
                choice=${choice}
                selected=${selected}
                change=${change}
                busy=${busy || !canSteer()}
            />`,
        Notice: app?.updates
            ? html`<label class="small">
                  <input
                      type="checkbox"
                      checked=${updates}
                      disabled=${busy}
                      onChange=${(event) => setUpdates(event.currentTarget.checked)}
                  />
                  ${" Let Pi update this app: its edits go live after a trial, with no card, and Undo. Its server code runs with your rights."}
              </label>`
            : !steer
              ? html`<div class="muted small">Waiting for someone who can steer to answer.</div>`
              : ownCall &&
                html`<div class="muted small">
                Someone else has to allow this: it came from your message. You can deny it.
            </div>`,
        Cancel:
            steer &&
            html`<button
                class="button deny"
                disabled=${busy && !pending}
                onClick=${() => answer(false)}
            >${pending ? "Cancel" : customization ? "Decline" : "Deny"}</button>`,
        Confirm:
            steer &&
            !pending &&
            !ownCall &&
            html`${
                app?.look &&
                html`<button
                    class="button"
                    disabled=${busy || safeMode()}
                    onClick=${() => answer(true, false)}
                >
                    ${app.members.some((member) => !member.on) ? "Turn on" : "Change"} without this look
                </button>`
            }<button
                class="button primary"
                disabled=${busy || (customization && safeMode())}
                onClick=${() => answer(true)}
            >
                ${app ? (app.members.some((member) => !member.on) ? "Turn on" : "Change") : customization?.disable ? "Turn off" : customization?.npm ? { install: "Install", update: "Update", remove: "Remove" }[customization.npm.action] : customization?.build ? (customization.build.phase === "lockfile" ? "Build" : "Install") : group?.undo || customization?.storeUndo ? "Undo" : edit || group ? "Change" : customization ? "Turn on" : "Allow"}
            </button>`,
    };
    const custom = cardLayout("approval", fields, busy);

    return html`<div
        class=${`approval ${fresh ? "arriving" : ""}`}
        data-part="approval"
        data-review-section=${section}
        ...${reviewProps("approval")}
        ...${decisionProps(custom, "approval")}
    >
        ${cardBody(fields, custom)}
    </div>`;
}
