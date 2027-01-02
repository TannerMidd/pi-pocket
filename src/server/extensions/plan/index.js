// Plan mode's own controls: the Plan button in the message box, and the action with its `/plan`. The bar and the review
// of a plan are pocket-progress's, so a plan from before this was turned off can still be read.
export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;
    const plan = () => pocket.use("core:plan");
    const on = () => plan().get().on;
    const toggle = () => plan().set(!on());

    function Button({ active, open }) {
        return html`<button
            class=${`plan-chip ${active ? "on" : ""}`}
            data-part="composer-button plan-chip"
            aria-pressed=${active}
            title="Plan mode: Pi reads and proposes, and changes nothing until you approve"
            onMouseDown=${(event) => event.preventDefault()}
            onClick=${open}
        >
            Plan
        </button>`;
    }

    pocket.composerButton({
        id: "plan",
        title: "Plan",
        icon: "plan",
        available: () => plan().get().available,
        pressed: on,
        button: Button,
        run: toggle,
    });
    pocket.launcher({
        id: "plan",
        label: "Plan mode",
        getLabel: () => (on() ? "Turn plan mode off" : "Turn plan mode on"),
        keyLabel: "Turn plan mode on or off",
        detail: "Pi proposes, changes nothing",
        icon: "shield",
        available: () => plan().get().available,
        run: toggle,
        slash: {
            name: "plan",
            description: "Plan mode on or off: Pi reads and proposes, and changes nothing",
            async run() {
                const next = !on();

                await plan().set(next);
                pocket.notify(
                    "info",
                    next
                        ? "Plan mode is on: Pi proposes a plan and changes nothing until you approve it."
                        : "Plan mode is off.",
                );
            },
        },
    });
}
