// Safe mode loads no module's browser part, so the controls that the plan, goals and memory modules bring are not there.
// What turns plan mode on, sets a check and opens the lessons then comes from here, plainer, and through the same
// services as theirs: each only where its feature is on and this person has it. Outside safe mode there is nothing here.
import { drafts, insertIntoComposer } from "./composer-state.js";
import { attempt, notify } from "./notices.js";
import { serviceOf } from "./points.js";
import { safeMode } from "./safe-mode.js";
import { itemOrder, keyFits } from "./shipped-points.js";
import { store } from "./store-state.js";
import { html } from "./ui.js";

const plan = () => serviceOf("core:plan");
const goals = () => serviceOf("core:goals");
const memory = () => serviceOf("core:memory");
const pip = () => serviceOf("core:pip");

const planHere = () => safeMode() && plan().get().available;
const goalsHere = () => safeMode() && goals().available();
const memoryHere = () => safeMode() && memory().available();

const togglePlan = () => attempt(() => plan().set(!plan().get().on));

/** The actions and commands, as `extensionLauncherItems` gives the modules' own. */
export function plainLauncherItems() {
    return [
        safeMode() &&
            pip()?.get().assistant && {
                id: "core:assistant",
                label: "Assistant",
                detail: "voice assistant",
                icon: "mic",
                listed: true,
                hint: pip().get().shortcut,
                run: () => pip().assistant(),
            },
        safeMode() &&
            pip()?.get().available &&
            !pip().get().dictation && {
                id: "core:assistant-setup",
                label: "Set up Assistant",
                detail: "dictation and spoken replies, in Pocket Models",
                icon: "mic",
                listed: true,
                run: () => pip().setup(),
            },
        planHere() && {
            id: "core:plan",
            label: plan().get().on ? "Turn plan mode off" : "Turn plan mode on",
            detail: "Pi proposes, changes nothing",
            icon: "shield",
            listed: true,
            run: togglePlan,
            slash: {
                name: "plan",
                description: "Plan mode on or off: Pi reads and proposes, and changes nothing",
                async run() {
                    const on = !plan().get().on;

                    await plan().set(on);
                    notify(
                        "info",
                        on
                            ? "Plan mode is on: Pi proposes a plan and changes nothing until you approve it."
                            : "Plan mode is off.",
                    );
                },
            },
        },
        goalsHere() && {
            id: "core:until",
            label: "Done when",
            listed: false,
            when: () => keyFits("core:until", drafts.get(store.state.conversationId)),
            run: () => insertIntoComposer("/until ", [], { inline: true }),
            slash: {
                name: "until",
                args: "<command>",
                description:
                    "Pi keeps going until a check passes, such as npm test (5 checks at most)",
                async run(command) {
                    if (command === "") {
                        throw new Error("Say which command has to pass, such as /until npm test.");
                    }

                    await goals().set(command);
                    notify(
                        "info",
                        `Pi keeps going until ${command} passes, checked after each answer.`,
                    );
                },
            },
        },
        memoryHere() && {
            id: "core:memory",
            label: "Memory",
            detail: "lessons Pi keeps across sessions",
            icon: "sparkle",
            listed: true,
            run: () => memory().open(),
            slash: {
                name: "remember",
                args: "<lesson>",
                description: "Keep a lesson for Pi in every session of this project",
                async run(lesson) {
                    if (lesson === "") {
                        return memory().open();
                    }

                    const { pending } = await memory().remember(lesson);

                    notify(
                        "info",
                        pending
                            ? "Remembered. Pi uses it once the owner approves it."
                            : "Remembered. Pi gets it from its next message.",
                    );
                },
            },
        },
    ].filter(Boolean);
}

/** The rows of the session menu's group `group`, as `extensionMenuItems` gives the modules' own. */
export const plainMenuItems = (group) =>
    group === "app" && safeMode() && pip()?.get().assistant
        ? [
              {
                  id: "core:assistant",
                  key: "core:assistant",
                  label: "Assistant",
                  icon: "mic",
                  hint: `Hold ${pip().get().shortcut.replaceAll(" ", "+")}`,
                  run: () => pip().assistant(),
              },
          ]
        : group === "agent" && memoryHere()
          ? [
                {
                    key: "core:memory",
                    label: "Memory",
                    hint: memory().hint(),
                    run: () => memory().open(),
                },
            ]
          : [];

/** The message box's Plan button. */
export const plainComposerItems = () => [
    {
        id: "core:plan",
        label: "Plan",
        order: itemOrder("core:plan", "composer"),
        available: planHere,
        shown: planHere,
        // In a box up to 480px wide, in the row's ⋯ menu (`composer-more.js`).
        fold: 1,
        more: () =>
            planHere() && {
                name: "Plan",
                icon: "plan",
                toggle: true,
                on: plan().get().on,
                run: togglePlan,
            },
        render: () =>
            planHere() &&
            html`<button
                class=${`plan-chip ${plan().get().on ? "on" : ""}`}
                data-part="composer-button plan-chip"
                aria-pressed=${plan().get().on}
                title="Plan mode: Pi reads and proposes, and changes nothing until you approve"
                onMouseDown=${(event) => event.preventDefault()}
                onClick=${togglePlan}
            >
                Plan
            </button>`,
    },
];
