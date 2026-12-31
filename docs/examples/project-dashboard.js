export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;
    const sources = ["projects", "tasks"].map((collection) => ({
        module: "cap:project-workload",
        collection,
    }));

    function Dashboard() {
        const { data, loading, error, refresh } = pocket.useRecordQuery("summary", sources);

        if (loading) {
            return html`<${pocket.Loader} />`;
        }

        if (error) {
            return html`<button class="button" onClick=${refresh}>Retry loading work</button>`;
        }

        if (data.unavailable || !data.entries.length) {
            return html`<p class="muted">
                ${data.unavailable ? "No workload provider" : "No open work"}
            </p>`;
        }

        return html`<section style="padding: 1rem; overflow: auto" aria-label="Open work">
            ${data.entries.map(
                ({ project, tasks, hours }) => html`
                    <p><strong>${project}</strong> · ${tasks} open · ${hours} h</p>
                `,
            )}
        </section>`;
    }

    pocket.page({ id: "workload", title: "Workload", component: Dashboard });
    pocket.rail({ id: "workload", title: "Workload", icon: "pulse", page: "workload" });
}
