// The ways in to the two boards: Activity and its pins, the launcher, the session menu, and the top bar. The app opens the
// boards, and says who works and who waits (`core:boards`).

/** The words that count, such as "2 working · 1 waiting". */
const words = (...counts) =>
    counts
        .filter(([count]) => count > 0)
        .map(([count, what]) => `${count} ${what}`)
        .join(" · ");

export function addButtons(pocket) {
    const { html } = pocket;
    const boards = () => pocket.use("core:boards");
    const now = () => boards().get();
    const running = () => boards().toggle("running");
    const subagents = () => boards().toggle("subagents");
    const showHere = () => boards().showHere();

    pocket.rail({
        id: "running",
        title: "Running now",
        label: "Running",
        icon: "pulse",
        group: "activity",
        getBadge: () => now().running.sessions,
        getHint: () =>
            words([now().running.working, "working"], [now().running.waiting, "waiting"]),
        pressed: () => now().board === "running",
        press: () => boards().prefetch(),
        run: running,
    });
    pocket.rail({
        id: "subagents",
        title: "Subagents",
        icon: "fork",
        group: "activity",
        available: () => now().subagents.available,
        getBadge: () => now().subagents.working + now().subagents.waiting,
        getHint() {
            const { working, waiting, failed } = now().subagents;

            return words(
                [working, "working"],
                [waiting, "waiting for approval"],
                [failed, "failed"],
            );
        },
        pressed: () => now().board === "subagents",
        alert: () => now().subagents.failed > 0 || now().subagents.waiting > 0,
        run: subagents,
    });

    pocket.launcher({
        id: "running",
        label: "Running now",
        detail: "active runs and schedules",
        icon: "pulse",
        run: running,
    });
    pocket.launcher({
        id: "subagents",
        label: "Subagents",
        getLabel: () => (now().board === "subagents" ? "Close the subagents board" : "Subagents"),
        detail: "across sessions",
        icon: "fork",
        available: () => now().board === "subagents" || now().subagents.available,
        run: subagents,
    });

    // The open session's subagents, while some work or wait.
    pocket.menu({
        id: "subagents",
        label: "Subagents",
        icon: "fork",
        group: "session",
        keepMenu: true,
        available: () => now().here.active > 0,
        getHint() {
            const { active, waiting } = now().here;

            return waiting > 0
                ? `${waiting} needs approval, ${active} active`
                : `${active} working`;
        },
        run: showHere,
    });
    pocket.topbar({
        id: "subagents",
        title: "Subagents working",
        icon: "fork",
        available: () => now().subagents.available || now().here.active > 0,
        button: Working,
        run: showHere,
    });

    function Working({ open }) {
        const { active, waiting } = now().here;

        return (
            active > 0 &&
            html`<button
                class=${`icon-button badge-host ${waiting > 0 ? "subagents-waiting" : ""}`}
                aria-label=${
                    waiting > 0
                        ? `Subagents: ${waiting} needs approval, ${active} active`
                        : `Subagents: ${active} working`
                }
                title=${waiting > 0 ? "Subagents waiting for approval" : "Subagents working"}
                onClick=${open}
            >
                <span class=${`pulse ${waiting > 0 ? "warn" : ""}`}></span>
                <span class="count">${active}</span>
                ${waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
            </button>`
        );
    }
}
