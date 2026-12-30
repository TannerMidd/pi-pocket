// Memory's own controls: the row in the session menu, the action with its `/remember`, "Remember…" in a message's menu,
// the sheet of lessons, how folded activity shows them, and the strip over PiP's box that says how many wait. The app
// keeps the lessons, and draws each one that waits for the owner's decision.
import { createQueue } from "./queue.js";
import { createLessons } from "./sheet.js";

export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;
    const memory = () => pocket.use("core:memory");
    const available = () => memory().available();
    const open = () => memory().open();

    pocket.menu({
        id: "memory",
        label: "Memory",
        group: "agent",
        keepMenu: true,
        available,
        getHint: () => memory().hint(),
        run: open,
    });
    pocket.launcher({
        id: "memory",
        label: "Memory",
        detail: "lessons Pi keeps across sessions",
        icon: "sparkle",
        available,
        run: open,
        slash: {
            name: "remember",
            args: "<lesson>",
            description: "Keep a lesson for Pi in every session of this project",
            async run(lesson) {
                if (lesson === "") {
                    return open();
                }

                const { pending } = await memory().remember(lesson);

                pocket.notify(
                    "info",
                    pending
                        ? "Remembered. Pi uses it once the owner approves it."
                        : "Remembered. Pi gets it from its next message.",
                );
            },
        },
    });
    // Under a memory call. While the lesson waits, the app shows it there with Approve, and this part is empty.
    pocket.contribute("pocket-transcript.step-extra", {
        id: "state",
        title: "What became of a lesson",
        key: "memory",
        data: { needs: "Lesson" },
        component: ({ parts }) => html`<${parts.Lesson} />`,
    });
    pocket.contribute("core:message", {
        id: "remember",
        title: "Remember a message",
        component: ({ model }) =>
            memory().canRemember() &&
            html`<button
                class="list-item"
                disabled=${model.busy}
                onClick=${() => memory().open(model.text)}
            >
                <span>Remember…</span>
            </button>`,
    });
    pocket.contribute("core:settings", {
        id: "folded",
        key: "conversation",
        title: "Lessons in folded activity",
        component: () =>
            available() &&
            html`<div class="setting-row">
                <div class="setting-text">
                    <span>Lessons in folded activity</span>
                    <span>Pending lessons: show Approve card or count badge</span>
                </div>
                <div class="segmented">
                    ${[
                        ["card", "Card"],
                        ["badge", "Badge"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                key=${value}
                                class=${memory().folded() === value ? "on" : ""}
                                aria-pressed=${memory().folded() === value}
                                onClick=${() => memory().setFolded(value)}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            </div>`,
    });
    pocket.contribute("core:pip-strip", {
        id: "pending",
        title: "Pending memories",
        component: createQueue(pocket),
    });
    pocket.contribute("core:memory", {
        id: "lessons",
        title: "Memory",
        data: { loading: true },
        component: createLessons(pocket),
    });
}
