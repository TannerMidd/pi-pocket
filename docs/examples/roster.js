export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useState, useEffect } = pocket;

    function Cast() {
        const [view, show] = useState(null);
        const [busy, wait] = useState(false);
        const [error, report] = useState("");
        const [id, select] = useState("");
        const group = view?.groups.find((item) => item.id === id) ?? view?.groups[0];

        const request = async (body) => {
            wait(true);
            report("");

            try {
                show(await pocket.api("cast", body));
            } catch (reason) {
                // A concurrent edit must never overwrite someone else's changes.
                show(null);
                report(reason.message);
            } finally {
                wait(false);
            }
        };

        useEffect(() => {
            void request();
        }, []);

        const toggle = (person) => {
            const users = new Set(group.members);

            if (!users.delete(person)) {
                users.add(person);
            }

            return request({ group: group.id, revision: view.revision, users: [...users] });
        };

        return html`<section class="widget-form" style="padding: 1rem; overflow: auto">
            ${error && html`<div role="alert">${error}</div>`}
            ${view && !group && html`<div>Create a group in People → Workspaces & groups.</div>`}
            ${
                group &&
                html`
                    <select
                        aria-label="Group"
                        disabled=${busy}
                        value=${group.id}
                        onChange=${(event) => select(event.target.value)}
                    >
                        ${view.groups.map((g) => html`<option value=${g.id}>${g.name}</option>`)}
                    </select>
                    ${view.recipients.map(
                        (person) =>
                            html`<button
                                key=${person.id}
                                class="button"
                                disabled=${busy}
                                aria-pressed=${group.members.includes(person.id)}
                                onClick=${() => toggle(person.id)}
                            >
                                ${person.name} ·
                                ${group.members.includes(person.id) ? "On stage" : "Off stage"}
                            </button>`,
                    )}
                `
            }
            <button class="button" disabled=${busy} onClick=${() => request()}>Refresh</button>
        </section>`;
    }

    pocket.page({ id: "roster", title: "Cast", component: Cast });
    pocket.rail({ id: "roster", title: "Cast", icon: "users", page: "roster" });
}
