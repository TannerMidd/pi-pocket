// Memory's own controls: the row in the session menu, the action with its `/remember`, the sheet of lessons, and the
// strip over PiP's box that says how many wait. The app keeps the lessons, and draws each one that waits for the
// owner's decision.
import { createQueue } from "./queue.js";
import { createLessons } from "./sheet.js";

export const pocketApi = 2;

export default function setup(pocket) {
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
    pocket.contribute("core:pip-strip", {
        id: "pending",
        title: "Pending memories",
        component: createQueue(pocket),
    });
    pocket.contribute("core:memory", {
        id: "lessons",
        title: "Memory",
        component: createLessons(pocket),
    });
}
