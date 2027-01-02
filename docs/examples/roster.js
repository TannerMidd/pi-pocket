export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useState, useEffect } = pocket;

    // In People, arrange the host's protected controls. No names or callbacks cross this point.
    pocket.contribute("core:roster", {
        id: "cast",
        title: "Cast",
        component({ parts }) {
            return html`<div class="widget-form">
                <strong>On stage</strong>
                <${parts.Members} />
                <strong>Off stage</strong>
                <${parts.Candidates} />
            </div>`;
        },
    });

    // The separate admin page uses this module's own owner-only route.
    function Members({ model, actions }) {
        return html`<div class="widget-form">
            ${model.people.map(
                ({ id, name, member }) =>
                    html`<button
                        key=${id}
                        class="button"
                        disabled=${model.busy}
                        aria-pressed=${member}
                        onClick=${() => actions.member(id, !member)}
                    >
                        ${name} · ${member ? "On stage" : "Off stage"}
                    </button>`,
            )}
        </div>`;
    }

    function Cast() {
        const [view, show] = useState(null);
        const [busy, wait] = useState(false);
        const [error, report] = useState("");
        const [id, select] = useState("");
        const [epoch, reload] = useState(0);
        const group = view?.groups.find((item) => item.id === id) ?? view?.groups[0];

        useEffect(() => {
            let request;
            const stop = pocket.onSharing((online) => {
                request?.abort();
                show(null);
                report(online ? "" : "Offline. Reconnecting…");

                if (online) {
                    const { signal } = (request = new AbortController());

                    pocket.api("cast", undefined, { signal }).then(
                        (value) => !signal.aborted && show(value),
                        (reason) => !signal.aborted && report(reason.message),
                    );
                }
            });

            return () => {
                stop();
                request?.abort();
            };
        }, [epoch]);

        const refresh = () => reload((n) => n + 1);

        const member = async (person, include) => {
            const users = new Set(group.members);

            if (include) {
                users.add(person);
            } else {
                users.delete(person);
            }

            wait(true);

            try {
                await pocket.api("cast", {
                    group: group.id,
                    revision: view.revision,
                    users: [...users],
                });
                // onSharing also covers changes made by a different owner tab or provider.
            } catch (reason) {
                show(null);
                report(reason.message);
            } finally {
                wait(false);
            }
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
                    <${Members}
                        model=${{
                            busy,
                            people: view.recipients.map(({ id, name }) => ({
                                id,
                                name,
                                member: group.members.includes(id),
                            })),
                        }}
                        actions=${{ member }}
                    />
                `
            }
            <button class="button" disabled=${busy} onClick=${refresh}>Refresh</button>
        </section>`;
    }

    pocket.page({ id: "roster", title: "Cast", component: Cast });
    pocket.rail({ id: "roster", title: "Cast", icon: "users", page: "roster" });
}
