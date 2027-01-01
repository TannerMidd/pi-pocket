// The bars over the message box: the way back to the parent session, Steer, Queue, and Interrupt as one menu, and the
// bars of taking turns, held messages, plan mode, Done when, and a PR watch. The message box (composer.js) draws them.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Avatar } from "./avatar.js";
import { useBack } from "./back.js";
import { freehandOn } from "./commands.js";
import { actions, attempt, canSteer, navigateUp, openSheet, store } from "./store.js";
import { featureOn } from "./store-state.js";
import { inSession } from "./transcript-shared.js";
import { says } from "./turns.js";
import { html, Icon, shortPath, usePresence } from "./ui.js";
import { renderView } from "./views.js";

/**
 * The explicit route to the parent on every layout, outside the dock and the scrolling conversation. Up, not forward:
 * back from the parent does not open the subagent again.
 */
export function ParentSessionButton() {
    const parent = store.state.view.conversation?.parent;

    if (!parent) {
        return null;
    }

    return html`<button
        class="parent-session"
        aria-label=${`Back to main session: ${parent.title}`}
        title=${`Return to ${parent.title}`}
        onClick=${() => navigateUp(parent.id)}
    >
        <${Icon} name="back" size=${16} />
        <span>Back to main session</span>
        <span class="parent-session-title">${parent.title}</span>
    </button>`;
}

/** How a message can go while Pi works: the value the server takes, its label, and what it does. */
export const SEND_MODES = [
    ["steer", "Steer", "Send between steps"],
    ["followUp", "Queue", "Send after this run"],
    ["interrupt", "Interrupt", "Stop run now and send; queued messages stay"],
];

/** What a send mode does, for a queued message's buttons. */
export const modeHint = (mode) => SEND_MODES.find(([value]) => value === mode)[2];

/**
 * Steer, Queue, and Interrupt as one button and its menu: a narrow message box shows it while Pi works instead of the
 * three (`.mode-switch`), so the model keeps its room. A tap or a click opens it and leaves the focus in the box (a
 * phone keeps its keyboard); Enter, Space, ↑, or ↓ open it with the focus on the chosen mode. A pick, Esc, a press
 * outside, or back closes it.
 */
export function ModePick({ mode, onPick }) {
    const [open, setOpen] = useState(false);
    const [shown, leaving] = usePresence(open ? true : null, 150);
    const wrap = useRef(null);
    const menu = useRef(null);
    // Opened from the keyboard: the focus goes to the chosen mode.
    const keyed = useRef(false);
    const label = SEND_MODES.find(([value]) => value === mode)[1];

    // Closed from inside the menu, the focus goes back to the button; from the box, it stays there.
    const close = () => {
        if (menu.current?.contains(document.activeElement)) {
            wrap.current?.querySelector(".mode-pick-button").focus();
        }

        setOpen(false);
    };

    useBack(open, close);
    useLayoutEffect(() => {
        if (open && keyed.current) {
            keyed.current = false;
            menu.current?.querySelector('[aria-checked="true"]')?.focus();
        }
    });
    // Before the first frame, not after it: a press right after the menu shows closes it too.
    useLayoutEffect(() => {
        if (!open) {
            return;
        }

        const outside = (event) => !wrap.current?.contains(event.target) && setOpen(false);
        // A wider box (a panel closing, the window growing) hides the button: the menu goes with it.
        const hidden = new ResizeObserver(() => wrap.current?.offsetWidth === 0 && setOpen(false));

        // Esc closes the menu, and does not count as the first of the two presses that stop Pi (`app.js`).
        const onKey = (event) => {
            if (event.key === "Escape" && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                close();
            }
        };

        addEventListener("pointerdown", outside, true);
        addEventListener("keydown", onKey, true);
        hidden.observe(wrap.current);

        return () => {
            removeEventListener("pointerdown", outside, true);
            removeEventListener("keydown", onKey, true);
            hidden.disconnect();
        };
    }, [open]);

    const onMenuKey = (event) => {
        const items = [...menu.current.querySelectorAll("button")];
        const index = items.indexOf(document.activeElement);
        const target = {
            ArrowDown: items[(index + 1) % items.length],
            ArrowUp: items[(index - 1 + items.length) % items.length],
            Home: items[0],
            End: items.at(-1),
        }[event.key];

        if (target) {
            event.preventDefault();
            target.focus();
        } else if (event.key === "Tab") {
            setOpen(false);
        }
    };

    return html`<div class="mode-pick" data-part="composer-button" ref=${wrap}>
        <button
            class=${`mode-pick-button ${mode === "interrupt" ? "interrupt" : ""}`}
            aria-haspopup="menu"
            aria-expanded=${open ? "true" : "false"}
            aria-label=${`Send as: ${label}`}
            title=${modeHint(mode)}
            onMouseDown=${(event) => event.preventDefault()}
            onClick=${(event) => {
                // `detail` is 0 for Enter or Space.
                keyed.current = event.detail === 0;
                setOpen(!open);
            }}
            onKeyDown=${(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    keyed.current = true;
                    setOpen(true);
                }
            }}
        >
            <span key=${mode} class="mode-pick-label">${label}</span>
            <${Icon} name="chevron" size=${12} stroke=${2.2} class="mode-pick-caret" />
        </button>
        ${
            shown &&
            html`<div
                class=${`pop-menu session-menu mode-menu ${leaving ? "leaving" : ""}`}
                data-state=${leaving ? "closing" : undefined}
                inert=${leaving}
                role="menu"
                aria-label="Send as"
                ref=${menu}
                onKeyDown=${onMenuKey}
            >
                ${SEND_MODES.map(
                    ([value, name, tip]) => html`<button
                        class=${`session-menu-item ${value === "interrupt" ? "interrupt" : ""}`}
                        role="menuitemradio"
                        aria-checked=${mode === value ? "true" : "false"}
                        tabindex="-1"
                        title=${tip}
                        onMouseDown=${(event) => event.preventDefault()}
                        onClick=${() => {
                            onPick(value);
                            close();
                        }}
                    >
                        <span class="mode-menu-text">
                            <span class="mode-menu-name">${name}</span>
                            <span class="mode-menu-tip">${tip}</span>
                        </span>
                        ${mode === value && html`<${Icon} name="check" size=${14} />`}
                    </button>`,
                )}
            </div>`
        }
    </div>`;
}

/** Who sent a message, as the server writes it at the start when several people use Pi (`FROM_PREFIX`). */
export const FROM = /^\[from: [^\]\n]{1,60}\] /;

/** Take turns: who drives, who asked, and the buttons to hand over, ask, or take the wheel. */
export function DriverBar() {
    const { view, me, users, presence } = store.state;
    const turns = view.turns;
    const [handing, setHanding] = useState(false);

    if (!turns?.on) {
        return null;
    }

    const name = (id) => users.find((user) => user.id === id)?.name ?? "someone";
    const driving = turns.driver === me?.id;
    const driverHere =
        turns.driver !== undefined && presence.some((person) => person.id === turns.driver);
    const run = (action, to) =>
        attempt(() => actions.turns(action, to)).then(() => setHanding(false));

    if (driving) {
        const others = presence.filter(
            (person) => person.id !== me?.id && person.role !== "viewer",
        );
        const first = turns.asks[0];
        const unasked = others.filter((person) => person.id !== first);

        return html`<div class="driver-bar mine">
            <span class="driver-label"><${Icon} name="wheel" size=${14} /> You're driving</span>
            ${
                first !== undefined &&
                html`<span class="driver-ask" role="status">
                    ${turns.asks.map(name).join(", ")} ${turns.asks.length === 1 ? "asks" : "ask"} to drive
                </span>`
            }
            <span class="grow"></span>
            ${
                first !== undefined &&
                html`<button
                    class="button small primary"
                    aria-label=${`Hand over to ${name(first)}`}
                    onClick=${() => run("handover", first)}
                >
                    Hand over
                </button>`
            }
            ${
                unasked.length > 0 &&
                html`<button
                    class="link small"
                    aria-expanded=${handing}
                    onClick=${() => setHanding(!handing)}
                >
                    ${first !== undefined ? "Someone else…" : "Hand over…"}
                </button>`
            }
            <button class="link small" onClick=${() => run("release")}>Let go</button>
            ${
                handing &&
                unasked.length > 0 &&
                html`<div class="driver-pick" role="group" aria-label="Hand over to">
                    <span class="muted small">Hand over to</span>
                    ${unasked.map(
                        (person) => html`<button
                            class="chip"
                            onClick=${() => run("handover", person.id)}
                        >
                            <${Avatar} person=${person} size=${16} /> ${person.name}
                        </button>`,
                    )}
                </div>`
            }
        </div>`;
    }

    const asked = turns.asks.includes(me?.id);
    const canTake = !driverHere || me?.role === "owner";

    return html`<div class="driver-bar">
        <span class="driver-label">
            <${Icon} name="wheel" size=${14} />
            ${turns.driver === undefined ? "No one is driving" : `${name(turns.driver)} is driving${driverHere ? "" : " (away)"}`}
        </span>
        <span class="grow"></span>
        ${
            turns.driver !== undefined &&
            driverHere &&
            html`<button class="button small" disabled=${asked} onClick=${() => run("ask")}>
                ${asked ? "Asked ✓" : "Ask to drive"}
            </button>`
        }
        ${
            canTake &&
            html`<button class="button small primary" onClick=${() => run("claim")}>
                Take the wheel
            </button>`
        }
    </div>`;
}

/**
 * What a Stop held out of the queue: it waits until someone sends it. Send sends them all, in their order; Show lists
 * them, each with Edit (its sender's) and a × to withdraw it.
 */
export function HeldBar({ blocked, onEdit }) {
    const { view, me, users } = store.state;
    const held = view.held ?? [];
    const [open, setOpen] = useState(false);

    if (held.length === 0) {
        return null;
    }

    const steer = canSteer();
    const heldBy = (item) =>
        item.by === undefined
            ? ""
            : item.by === me?.id
              ? " · you"
              : ` · ${users.find((user) => user.id === item.by)?.name ?? "someone"}`;

    return html`<div class="held-bar" data-part="held">
        <span class="grow">
            <strong>${held.length === 1 ? "1 message held." : `${held.length} messages held.`}</strong> Held by Stop until sent.
        </span>
        <button class="link small" aria-expanded=${open} onClick=${() => setOpen(!open)}>
            ${open ? "Hide" : "Show"}
        </button>
        ${
            steer &&
            !blocked &&
            html`<button
                class="button small primary"
                title="Send them to Pi, in their order"
                onClick=${() => attempt(actions.sendHeld)}
            >
                Send
            </button>`
        }
        ${
            open &&
            html`<div class="held-list">
                ${held.map(
                    (item) => html`<div class="queued" key=${item.key}>
                        <span class="queued-mode">
                            ${item.mode === "steer" ? "Steer" : "Queue"}
                            <span class="muted">${heldBy(item)}</span>
                        </span>
                        <span class="queued-text">${(item.text ?? "").replace(FROM, "")}</span>
                        ${
                            steer &&
                            !blocked &&
                            item.by !== undefined &&
                            item.by === me?.id &&
                            html`<button
                                class="link small"
                                title="Take it back into the message box to change it"
                                onClick=${() => onEdit(item)}
                            >
                                Edit
                            </button>`
                        }
                        ${
                            steer &&
                            (!blocked || item.by === me?.id) &&
                            html`<button
                                class="icon-button small queued-remove"
                                aria-label="Withdraw"
                                title="Withdraw: Pi will not get it"
                                onClick=${() => attempt(() => actions.dropHeld(item.key))}
                            >
                                <${Icon} name="close" size=${13} />
                            </button>`
                        }
                    </div>`,
                )}
            </div>`
        }
    </div>`;
}

/** There is a plan to approve once Pi has answered since plan mode went on. */
export function planProposed(view) {
    return (
        view.plan.at === undefined ||
        [...view.entries.values()].some(
            (entry) =>
                entry.kind === "assistant" &&
                entry.at > view.plan.at &&
                entry.stopReason !== "toolUse" &&
                entry.blocks.some(says),
        )
    );
}

/**
 * Plan mode, and the plan that Pi wrote. A subagent follows its session's plan mode; it is approved there. A view draws
 * it (`core:plan-bar`), and Approve plan is the app's own.
 */
export function PlanBar({ blocked }) {
    const { view, conversationId: id } = store.state;
    const { draft, on: mode, at } = view.plan ?? {};
    const on = mode === true && featureOn("plan");

    if (!on && !draft) {
        return null;
    }

    const subagent = view.conversation?.kind === "subagent";
    const decides = on && !blocked && !subagent;
    const proposed = planProposed(view);
    const off = inSession(id, () => attempt(() => actions.setPlan(false)));
    const review = inSession(
        id,
        () => draft && openSheet({ type: "plan-draft", id, draft, on: mode, at }),
    );
    const Approve = () =>
        html`<button
            class="button small primary"
            disabled=${view.live.busy || !proposed}
            title=${proposed ? undefined : "Pi has not proposed a plan yet."}
            onClick=${() => attempt(() => actions.approvePlan(id))}
        >
            Approve plan
        </button>`;
    // A saved draft is approved where it is read, in its sheet.
    const parts = decides && !draft ? { Approve } : {};
    const model = {
        conversationId: id,
        on,
        subagent,
        blocked: Boolean(blocked),
        proposed,
        draft: draft?.rev ?? null,
        canTurnOff: decides,
    };

    const plain = () =>
        html`<div class="plan-bar">
            <span class="grow">${on ? "Plan mode is on: Pi changes nothing." : "Plan"}</span>
            ${decides && html`<button class="link small" onClick=${off}>Turn off</button>`}
            ${
                draft &&
                html`<button class="button small" onClick=${review}>Plan · v${draft.rev}</button>`
            }
            ${parts.Approve?.()}
        </div>`;

    return renderView("core:plan-bar", plain, () => ({
        model,
        actions: { off: () => decides && off(), review },
        parts,
        required: Object.keys(parts),
    }));
}

/** The account roles, lowest first: Pi acts with the lowest of the person who asks and everyone who sees the session. */
const ROLES = ["viewer", "guest", "owner"];
const ROLE_WORDS = { viewer: "a viewer", guest: "a guest" };

/**
 * The role Pi acts with when this person sends (beta 5 design §3): only when it is lower than their own, because someone
 * with a lower role can see the session. Then a block of Pi's is no surprise. The server says the role
 * (`view.agentRole`); with none, nothing shows.
 */
export function PiRole() {
    const { view, me } = store.state;
    const role = view.agentRole?.role;

    if (
        !me ||
        !ROLE_WORDS[role] ||
        ROLES.indexOf(role) < 0 ||
        ROLES.indexOf(role) >= ROLES.indexOf(me.role)
    ) {
        return null;
    }

    return html`<div
        class="pi-role muted small"
        data-part="pi-role"
        title=${`Someone who can see this session is ${ROLE_WORDS[role]}, so Pi acts as ${ROLE_WORDS[role]}: it reads and changes only what ${ROLE_WORDS[role]} may.`}
    >
        Pi acts as ${ROLE_WORDS[role]}
    </div>`;
}

/**
 * Done when: the check Pi works toward, how many checks it took, and a way to drop it. A view draws it. The role Pi
 * acts with shows above it (`PiRole`).
 */
export function GoalBar() {
    return html`<${PiRole} /><${Goal} />`;
}

function Goal() {
    const { view, conversationId } = store.state;
    const { goal } = view;

    if (!goal) {
        return null;
    }

    const clear = inSession(conversationId, () => canSteer() && attempt(actions.clearGoal));
    const model = {
        conversationId,
        command: goal.command,
        status: goal.status,
        tries: goal.tries,
        max: goal.max,
        paused: goal.status === "working" && freehandOn(),
        canClear: canSteer(),
    };

    const plain = () =>
        html`<div class=${`goal-bar ${goal.status}`}>
            <span class="grow">
                Done when: <span class="mono">${goal.command}</span>${" "}(check ${goal.tries} of ${goal.max})
            </span>
            ${model.canClear && html`<button class="link small" onClick=${clear}>Drop</button>`}
        </div>`;

    return renderView("core:goal-bar", plain, () => ({ model, actions: { clear } }));
}

/** The session's folder does not answer: Pi waits for its instructions, and goes on by itself when they come. */
export function FolderWaitBar() {
    const { view, server } = store.state;
    const wait = view.folderWait;

    if (!wait) {
        return null;
    }

    return html`<div class="goal-bar" role="status" data-part="folder-wait">
        <span class="grow">
            <strong>This folder does not answer:</strong>${" "}
            <span class="mono">${shortPath(wait.path, server?.home)}</span>. Pi waits for it.
        </span>
    </div>`;
}
