// The two lists, the viewer's controls and the cards in replies. The page itself outlives a view change.
export default function setup(pocket) {
    const { html, Icon, Loader } = pocket;

    const media = () => pocket.use("core:media");
    const here = () => media()?.open("artifacts");
    const offered = (name) => media()?.offered(name) === true;
    const count = () => (pocket.use("core:artifacts")?.get(pocket.conversationId()) ?? []).length;

    pocket.launcher({
        id: "artifacts",
        label: "Artifacts",
        icon: "artifact",
        detail: "",
        available: () => media()?.available("artifacts"),
        run: here,
        slash: { name: "artifacts", description: "Show artifacts", run: here },
    });
    pocket.launcher({
        id: "all-artifacts",
        label: "All artifacts",
        detail: "across sessions",
        icon: "artifact",
        available: () => media()?.available("all-artifacts"),
        run: () => media()?.open("all-artifacts"),
    });
    pocket.rail({
        id: "all-artifacts",
        title: "All artifacts",
        label: "Artifacts",
        icon: "artifact",
        keepMenu: true,
        available: () => offered("all-artifacts"),
        current: () => media()?.shown() === "all-artifacts",
        run: () => media()?.open("all-artifacts"),
    });

    const button = {
        id: "artifacts",
        title: "Artifacts",
        icon: "artifact",
        available: () => offered("artifacts"),
        run: here,
    };

    pocket.place({ ...button, keepMenu: true, getBadge: count });
    pocket.topbar({ ...button, button: TopButton });

    function TopButton({ open }) {
        const artifacts = count();

        return html`<button
            class=${`icon-button badge-host ${artifacts > 0 ? "top-toggle" : "quiet"}`}
            aria-label="Artifacts"
            title="Artifacts"
            onClick=${open}
        >
            <${Icon} name="artifact" />
            ${artifacts > 0 && html`<span class="badge">${artifacts}</span>`}
        </button>`;
    }

    function Overview({ items, open }) {
        const groups = new Map();

        for (const row of items) {
            const rows = groups.get(row.session) ?? [];

            rows.push(row);
            groups.set(row.session, rows);
        }

        return [...groups].map(
            ([session, rows]) =>
                html`<div class="overview-group" key=${session}>
                    <div class="overview-head">
                        <span
                            class="folder-mark"
                            style=${`--folder:${rows[0].color}`}
                            aria-hidden="true"
                        ></span>
                        <span class="grow overview-session">
                            ${rows[0].sessionTitle || `Session ${session}`}
                        </span>
                        <span class="muted small">${rows.length}</span>
                    </div>
                    ${rows.map(
                        (row) =>
                            html`<button
                                class="overview-row dialog-row"
                                key=${row.key}
                                onClick=${() => open(row.key)}
                            >
                                <${Icon} name="artifact" size=${16} />
                                <span class="overview-main">
                                    <span class="overview-title">${row.title}</span>
                                    <span class="muted small mono"
                                        >${row.kind} · ${row.size} · ${row.age}</span
                                    >
                                </span>
                                <span
                                    class="overview-version"
                                    title=${`Current version: ${row.version}, of ${row.versions}`}
                                >
                                    v${row.version}
                                    ${row.versions > 1 && html`<span class="muted"> / ${row.versions}</span>`}
                                </span>
                            </button>`,
                    )}
                </div>`,
        );
    }

    function Lists({ model, actions, parts }) {
        if (parts.Error) {
            return html`<${parts.Error} />`;
        }

        if (model.loading) {
            return html`<${Loader} label="Looking" />`;
        }

        if (!model.items.length) {
            return html`<p class="muted">
                No artifacts yet. Ask Pi to create a chart, demo, or page.
            </p>`;
        }

        if (model.all) {
            return html`<${Overview} items=${model.items} open=${actions.open} />`;
        }

        return html`<div class="artifact-grid">
            ${model.items.map((row) => {
                const Delete = parts[`delete:${row.key}`];

                return html`<div class="artifact-tile" key=${row.key}>
                    <button class="artifact-card dialog-row" onClick=${() => actions.open(row.key)}>
                        <span class="artifact-cover" aria-hidden="true">
                            <${Icon} name="file" size=${28} />
                            <span>${row.type}</span>
                        </span>
                        <span class="artifact-info">
                            <span class="artifact-name">${row.title}</span>
                            <span class="muted small mono">${row.id}</span>
                            <span class="muted small mono">
                                ${row.type} v${row.version} · ${row.size} · ${row.age}
                            </span>
                        </span>
                    </button>
                    ${Delete && html`<${Delete} />`}
                </div>`;
            })}
        </div>`;
    }

    function Viewer({ model, actions, parts }) {
        const latest = model.versions.at(-1)?.version;

        return html`<div class="viewer-title">
                <strong>${model.title}</strong>
                <span class="muted small">
                    ${model.type ?? ""} · version ${model.version}
                    ${latest && model.version !== latest ? html` · <button class="link" onClick=${() => actions.show(latest)}>latest is v${latest}</button>` : ""}
                </span>
            </div>
            ${
                model.versions.length > 1 &&
                html`<select
                    aria-label="Version"
                    value=${model.version}
                    onChange=${(event) => actions.show(Number(event.currentTarget.value))}
                >
                    ${[...model.versions].reverse().map(({ version }) => html`<option value=${version}>v${version}</option>`)}
                </select>`
            }
            <button class="icon-button" title="Reload" onClick=${actions.reload}>↻</button>
            <div class="viewer-actions">
                ${
                    actions.design &&
                    html`<button
                        class="button small"
                        title="Open it in the Design canvas"
                        onClick=${actions.design}
                    >
                        Open in Design
                    </button>`
                }
                ${
                    actions.share &&
                    html`<button
                        class="button small"
                        title=${model.shareable ? "Download or publish a link" : "Download this artifact"}
                        onClick=${actions.share}
                    >
                        Share
                    </button>`
                }
                <${parts.Tab} />
                ${parts.Delete && html`<${parts.Delete} />`}
            </div>
            <${parts.Close} />`;
    }

    function Card({ model, actions, parts }) {
        const { title, version, code, state } = model;

        return html`<div class="code-head">
                <span class="code-lang">${title} · v${version}</span>
                ${
                    state === "ready" &&
                    html`<span class="rich-tabs" role="tablist">
                        ${["Preview", "Code"].map((label) => {
                            const selected = code === (label === "Code");

                            return html`<button
                                type="button"
                                role="tab"
                                aria-selected=${selected ? "true" : "false"}
                                class=${selected ? "on" : ""}
                                onClick=${() => actions.showCode(label === "Code")}
                            >
                                ${label}
                            </button>`;
                        })}
                    </span>`
                }
                ${actions.open && html`<span class="grow"></span>`}
                ${parts.Run && html`<${parts.Run} />`}
                ${
                    actions.open &&
                    html`<button
                        type="button"
                        class="copy"
                        title="Open it in the artifact viewer, at this version"
                        onClick=${actions.open}
                    >
                        Open
                    </button>`
                }
                ${parts.Copy && html`<${parts.Copy} />`}
            </div>
            ${
                state !== "ready" &&
                html`<p class="muted small rich-note">
                    ${state === "deleted" ? "This artifact was deleted." : state === "failed" ? "This version could not be loaded." : "Loading…"}
                </p>`
            }`;
    }

    pocket.contribute("core:artifacts", { id: "lists", title: "Artifact lists", component: Lists });
    pocket.contribute("core:artifact-viewer", {
        id: "viewer",
        title: "Artifact viewer",
        component: Viewer,
    });
    pocket.contribute("core:artifact-card", {
        id: "card",
        title: "Artifact cards",
        component: Card,
    });
}
