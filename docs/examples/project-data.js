export const pocketApi = 2;

export default function setup(pocket) {
    const { html } = pocket;
    const targets = [{ collection: "tasks" }, { collection: "projects" }];
    const share = (collection, row, label) => () => pocket.shareRecord({ collection, row, label });

    function Work() {
        const { data, error, refresh } = pocket.useRecordQuery("work", targets);
        const [busy, setBusy] = pocket.useState(false);

        const save = async (route, body) => {
            setBusy(true);

            try {
                await pocket.api(route, { ...body, revision: data.revision });

                return true;
            } catch (problem) {
                pocket.notify("error", problem.message);
                refresh();

                return false;
            } finally {
                setBusy(false);
            }
        };

        const add = async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const fields = Object.fromEntries(new FormData(form));

            if (
                await save("work", {
                    ...fields,
                    hours: Number(fields.hours),
                    linkedRevision: data.linkedRevision,
                })
            ) {
                form.reset();
            }
        };

        return html`<section style="padding: 1rem; overflow: auto">
            <form onSubmit=${add} style="display: flex; flex-wrap: wrap; gap: .5rem">
                <input name="project" placeholder="Project" aria-label="Project" required />
                <input name="title" placeholder="First task" aria-label="First task" required />
                <input
                    name="hours"
                    type="number"
                    min="0"
                    placeholder="Hours"
                    aria-label="Hours"
                    required
                />
                <button class="button primary" disabled=${busy || !data}>Add project</button>
            </form>
            ${error && html`<button class="button" onClick=${refresh}>Retry loading tasks</button>`}
            ${data?.rows.map(
                ({ id, fields, linked }) => html`
                    <div
                        key=${id}
                        style="display: flex; align-items: center; flex-wrap: wrap; gap: .5rem"
                    >
                        <strong>${linked.fields.name} · ${fields.title}</strong>
                        <button
                            class="button"
                            onClick=${share("projects", linked.id, linked.fields.name)}
                        >
                            Share project
                        </button>
                        <button class="button" onClick=${share("tasks", id, fields.title)}>
                            Share task
                        </button>
                        <button
                            class="button"
                            disabled=${busy || fields.done}
                            onClick=${() => save("finish", { id })}
                        >
                            ${fields.done ? "Done" : "Finish"}
                        </button>
                    </div>
                `,
            )}
            ${data?.next && html`<p class="muted">Showing the first 50 tasks.</p>`}
        </section>`;
    }

    pocket.page({ id: "work", title: "Projects", component: Work });
    pocket.rail({ id: "work", title: "Projects", icon: "folder", page: "work" });
}
