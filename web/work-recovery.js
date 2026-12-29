// The app's plain ways in, where no module gives its own. Safe mode loads no module's browser part, so the controls that
// the modules bring are not there. A module that draws saved work can also be off, or fail: the work itself is still
// there. Each plain control takes the place of one item, by its name, and goes when a module gives that item
// (`extension-ui.js`). It uses the same services as the modules' own.
// In safe mode, each shows where its feature is on and this person has it. Outside safe mode, a plain control never brings
// back what was turned off: it shows only while there is saved work to reach, or something that is on to turn off.
import { backgroundCount } from "./automations.js";
import { drafts, insertIntoComposer } from "./composer-state.js";
import { subagentsAvailable, subagentsLeft } from "./delegation.js";
import { savedMedia } from "./media.js";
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
        store.state.me && {
            id: "core:running",
            label: "Running now",
            detail: "active runs and schedules",
            icon: "pulse",
            listed: true,
            run: () => boards().toggle("running"),
        },
        agentsHere() && {
            id: "core:subagents",
            label: boards().get().board === "subagents" ? "Close the subagents board" : "Subagents",
            detail: "across sessions",
            icon: "fork",
            listed: true,
            run: () => boards().toggle("subagents"),
        },
        peeksHere() && {
            id: "core:peeks",
            label: peeks().get().on ? "Hide peek tiles" : "Show peek tiles",
            keyLabel: "Show or hide peek tiles",
            keys: "Alt+P",
            detail: "other sessions beside this one",
            keywords: "peeks live",
            icon: "tiles",
            listed: true,
            run: () => peeks().toggle(),
            slash: {
                name: "peek",
                description: "Show or hide peek tiles: other sessions' live work beside this one",
                run: () => peeks().toggle(),
            },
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

const boards = () => serviceOf("core:boards");
const peeks = () => serviceOf("core:peeks");
const media = () => serviceOf("core:media");
const jobs = () => serviceOf("core:automations");

const mediaHere = (name) => () => media().available(name) && (safeMode() || savedMedia[name]());

const agentsHere = () => (safeMode() ? subagentsAvailable() : subagentsLeft());

const peeksHere = () => peeks().get().available && (safeMode() || peeks().get().on);

/** A session's saved jobs: its schedules, or commands that run. */
const jobsHere = (name) => () => {
    const now = jobs().get();

    return name === "schedules"
        ? now.schedules && (safeMode() || now.count > 0)
        : now.commands && (safeMode() || backgroundCount() > 0);
};

const openJobs = (name) => () => jobs().open(store.state.conversationId, name);

const runningButton = {
    id: "core:running",
    title: "Running now",
    label: "Running",
    icon: "pulse",
    group: "activity",
    pressed: () => boards().get().board === "running",
    run: () => boards().toggle("running"),
};
const peeksButton = {
    id: "core:peeks",
    icon: "tiles",
    available: peeksHere,
    pressed: () => peeks().get().on,
    run: () => peeks().toggle(),
};

/** By kind, as a module gives them to `pocket.rail`, `pocket.place` and `pocket.menu`. */
const plainPip = {
    id: "core:pip",
    title: "PiP",
    icon: "pip",
    available: () => safeMode() && pip()?.get().available,
    news: () => pip().get().news,
    run: () => pip().open(),
};
const plainAssistant = {
    id: "core:assistant",
    label: "Assistant",
    title: "Assistant",
    icon: "mic",
    available: () => safeMode() && pip()?.get().assistant,
    run: () => pip().assistant(),
};
const PLAIN = {
    rail: [
        {
            ...plainPip,
            pressed: () => pip().get().open,
            press: (event) => pip().hold(event),
            run: () => pip().toggle(),
        },
        {
            ...plainAssistant,
            group: "navigation",
            shows: ({ location, touchWide }) => location === "bar" || touchWide,
            press: (event) => pip().hold(event),
        },
        // What runs can always be found, and stopped.
        runningButton,
        {
            id: "core:subagents",
            title: "Subagents",
            icon: "fork",
            group: "activity",
            available: agentsHere,
            pressed: () => boards().get().board === "subagents",
            run: () => boards().toggle("subagents"),
        },
        ...[
            ["widgets", "Widgets", "widget"],
            ["all-artifacts", "All artifacts", "artifact"],
        ].map(([name, title, icon]) => ({
            id: `core:${name}`,
            title,
            icon,
            keepMenu: true,
            available: mediaHere(name),
            run: () => media().open(name),
        })),
        { ...peeksButton, title: "Peek tiles", label: "Peeks" },
        {
            // A large touch screen has no pills: a folded widget is only here.
            id: "core:open-widgets",
            title: "Open widgets",
            available: () =>
                media()
                    .widgets()
                    .some(({ folds }) => folds),
            pins: () =>
                media()
                    .widgets()
                    .filter(({ folds }) => folds)
                    .map((widget) => ({
                        widget: widget.id,
                        title: widget.name,
                        label: widget.short,
                        icon: widget.icon,
                        open: widget.open,
                        toggles: true,
                        alert: widget.alert,
                        run: () => media().openWidget(widget.id),
                    })),
        },
    ],
    place: [
        plainPip,
        ...[
            ["artifacts", "Artifacts", "artifact"],
            ["widgets", "Widgets", "widget"],
        ].map(([name, title, icon]) => ({
            id: `core:${name}`,
            title,
            icon,
            keepMenu: true,
            available: mediaHere(name),
            run: () => media().open(name),
        })),
        { ...peeksButton, title: "Peeks" },
    ],
    menu: [
        { ...plainAssistant, getHint: () => `Hold ${pip().get().shortcut.replaceAll(" ", "+")}` },
        {
            id: "core:memory",
            label: "Memory",
            group: "agent",
            keepMenu: true,
            available: memoryHere,
            getHint: () => memory().hint(),
            run: () => memory().open(),
        },
        ...[
            ["background", "Background", "terminal"],
            ["schedules", "Scheduled messages", "clock"],
        ].map(([name, label, icon]) => ({
            id: `core:${name}`,
            label,
            icon,
            group: "activity",
            keepMenu: true,
            available: jobsHere(name),
            run: openJobs(name),
        })),
    ],
};

/** The plain controls of a kind. Each says with `available` whether it is needed now. */
export const plainControls = (kind) => PLAIN[kind] ?? [];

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
