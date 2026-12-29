// The same sheet frame handles history, arrow keys and focus for all menus. This module chooses the rows.
export function menuBody({ html, Icon, me }) {
    const quick = new Set(["core:files", "core:browser", "core:artifacts"]);
    const sliders = "M4 6h6m4 0h6M4 12h10m4 0h2M4 18h3m4 0h9 M10 4v4 M16 10v4 M9 16v4";

    function group(title, rows, pins = true) {
        const visible = rows.flat(Infinity).filter(Boolean);

        return (
            visible.length > 0 &&
            html`<section class="group menu-group">
                <div class="menu-group-head"><h3 class="group-title">${title}</h3></div>
                ${visible.map((row) =>
                    !pins || row.props.class === "pinnable-row"
                        ? row
                        : html`<div key=${row.key} class="pinnable-row">
                              ${row}
                              <span class="rail-pin-spacer" aria-hidden="true"></span>
                          </div>`,
                )}
            </section>`
        );
    }

    return function Menu({ model, actions, parts }) {
        const { type, routes, pinned, buttons, places } = model;
        const available = (id) => routes.includes(id);
        const row = (id, label, icon, hint = null, next = true) =>
            available(id) &&
            html`<button
                key=${id}
                type="button"
                class="list-item menu-row"
                onClick=${() => actions.open(id)}
            >
                <${Icon}
                    name=${icon}
                    path=${icon === "sliders" ? sliders : undefined}
                    size=${19}
                    stroke=${1.65}
                />
                <span class="menu-row-label">
                    <span class="menu-name">${label}</span>${hint && html`<small>${hint}</small>`}
                </span>
                ${next && html`<${Icon} class="menu-chevron" name="chevron" size=${16} stroke=${1.65} />`}
            </button>`;

        const pin = (id, label, node) => {
            const on = pinned.includes(id);

            return (
                node &&
                html`<div
                    key=${id}
                    class="pinnable-row"
                    onPointerDown=${id === "core:running" ? actions.prefetch : undefined}
                >
                    ${node}
                    <button
                        type="button"
                        class=${`icon-button rail-pin-toggle ${on ? "pinned" : ""}`}
                        title=${on ? "Unpin from rail" : "Pin to rail"}
                        aria-label=${on ? `Unpin ${label} from rail` : `Pin ${label} to rail`}
                        aria-pressed=${on}
                        onClick=${() => actions.pin(id)}
                    >
                        <${Icon} name="pin" size=${14} />
                    </button>
                </div>`
            );
        };

        const shortcut = (id, label, icon, hint) =>
            pin(`core:${id}`, label, row(id, label, icon, hint));

        if (type === "activity") {
            const { working, waiting, agents } = model;
            const failed = agents.failed - agents.dealt;
            const work = [working && `${working} working`, waiting && `${waiting} waiting`]
                .filter(Boolean)
                .join(" · ");
            const summary = [
                agents.working && `${agents.working} working`,
                agents.waiting && `${agents.waiting} waiting for approval`,
                failed > 0 && `${failed} failed`,
            ]
                .filter(Boolean)
                .join(" · ");

            return [
                group("Across sessions", [
                    shortcut("running", "Running now", "pulse", work || null),
                    shortcut("subagents", "Subagents", "fork", summary),
                ]),
                group("This session", [
                    row("background", "Background", "terminal"),
                    row("schedules", "Scheduled messages", "clock"),
                ]),
            ];
        }

        if (type === "account") {
            const elsewhere = (id) => model.custom || model.hidden.includes(`core:${id}`);

            return [
                group(
                    "Go to",
                    [
                        elsewhere("activity") && row("activity", "Activity", "pulse"),
                        elsewhere("tools") && row("tools", "Tools", "grid"),
                    ],
                    false,
                ),
                group(
                    "Your account",
                    [
                        row("name", "Your name", "users", me()?.name),
                        row("people", "People", "users"),
                        row("invite", "Sign in another device", "phone"),
                        row("notifications", "Notifications", "unread"),
                        html`<${parts.SignOut} />`,
                    ],
                    false,
                ),
                group(
                    "Preferences",
                    [
                        row("appearance", "Appearance", "palette"),
                        row("settings", "App settings", "sliders"),
                    ],
                    false,
                ),
            ];
        }

        const button = ({ id, title }) => pin(id, title, html`<${parts[id]} />`);
        const rows = (show) =>
            places.filter(show).map((id) => {
                const matching = buttons.filter(({ panelPlace }) => panelPlace === id);

                return matching.length
                    ? matching.map(button)
                    : html`<div key=${id} class="tool-place-row">
                          <${parts[`place:${id}`]} />
                      </div>`;
            });

        return [
            group(
                "Session results",
                rows((id) => id === "core:changes"),
            ),
            group("Session panels", [
                rows((id) => quick.has(id) || id.startsWith("ext:")),
                row("all", "All places", "grid"),
            ]),
            group("Application", [
                matchMedia("(pointer: coarse)").matches &&
                    row("launcher", "Launcher", "command", null, false),
                shortcut("extensions", "Extensions", "grid"),
                row("setup", "Set up features", "sparkle", null, false),
            ]),
            group("Across sessions", [
                shortcut("widgets", "Widgets", "widget"),
                shortcut("all-artifacts", "All artifacts", "artifact"),
                parts.Pip && pin("core:pip", "PiP", html`<${parts.Pip} />`),
                parts.Peeks && pin("core:peeks", "Peek tiles", html`<${parts.Peeks} />`),
                buttons.filter(({ panelPlace }) => !places.includes(panelPlace)).map(button),
            ]),
        ];
    };
}
