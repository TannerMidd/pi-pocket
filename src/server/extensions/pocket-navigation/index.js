// The navigation that ships with Pocket. The same view also draws the pieces a different layout asks for.
import { menuBody } from "./menu.js";
import { indicators } from "./tiles.js";

export default function setup(pocket) {
    const { html, Icon, useMemo, useLayoutEffect, useRef, useState, useScrollMore } = pocket;
    const { RailTiles, RailEdge } = indicators(pocket);

    pocket.view({ id: "rail", title: "Navigation", slot: "navigation", component: Rail });
    pocket.contribute("core:navigation-menu", {
        id: "menus",
        title: "Navigation menus",
        component: menuBody(pocket),
    });

    function PinGroup({ children }) {
        const more = useScrollMore();

        return html`<div class="rail-pins" ref=${more} role="group" aria-label="Pinned shortcuts">
            ${children}
        </div>`;
    }

    function Rail({ model, actions, parts }) {
        const { folded, location, part, needsYou: needs, working, waiting, agents } = model;
        const me = pocket.me();
        const mobile = location === "bar";
        const slim = !mobile && innerWidth < 960;
        const role = me?.role === "owner" ? "owner" : me?.role === "viewer" ? "view only" : "guest";
        const more = useScrollMore();
        const rail = useRef(null);
        const track = useMemo(
            () => (element) => {
                rail.current = element;
                more(element);
            },
            [more],
        );
        const [horizontal, setHorizontal] = useState(false);
        const across = part ? model.across : horizontal;
        const flat = mobile || across;

        useLayoutEffect(() => {
            const element = rail.current;

            if (element) {
                setHorizontal(
                    !mobile &&
                        !element.closest(".sidebar") &&
                        getComputedStyle(element.parentElement).flexDirection.startsWith("column"),
                );
            }
        });

        const listShown = model.listOver ? model.drawer || model.conversationId === null : !folded;
        const pins = mobile ? [] : model.entries.filter((entry) => entry.pin);
        const pinned = (id) => pins.some((item) => item.id === id && item.active);
        const active =
            model.sheetPin && pinned(model.sheetPin)
                ? null
                : (model.root ??
                  (model.board
                      ? pinned(`core:${model.board}`)
                          ? null
                          : "activity"
                      : model.page || model.panel
                        ? pins.some((item) => item.id.startsWith("ext:") && item.active)
                            ? null
                            : "tools"
                        : "sessions"));

        const place = (
            id,
            label,
            icon,
            { title = label, description, count, alert, news } = {},
        ) => {
            const current = id === active;
            const sessions = id === "sessions";
            const expanded = sessions ? (mobile ? undefined : listShown) : model.root === id;
            const state = [
                (sessions && !mobile ? listShown : current) && "open",
                !sessions && (count || news) && "busy",
            ]
                .filter(Boolean)
                .join(" ");

            return html`<button
                class=${`rail-button rail-place rail-${id} ${current ? "on" : ""}`}
                data-nav=${id}
                data-part="rail-button"
                data-state=${state || undefined}
                aria-current=${current ? "page" : undefined}
                aria-expanded=${expanded}
                aria-label=${description ?? label}
                title=${title}
                onClick=${() => actions.open(`core:${id}`)}
            >
                ${icon}
                <span class="rail-label">${label}</span>
                ${
                    count > 0 &&
                    (sessions
                        ? html`<span class="rail-count attn" data-part="rail-needs">${count}</span>`
                        : html`<span class="rail-count">${count}</span>`)
                }
                ${alert && html`<span class="rail-trouble" aria-hidden="true"></span>`}
                ${news && html`<span class="rail-news" aria-hidden="true"></span>`}
            </button>`;
        };

        const failed = agents.failed - agents.dealt;
        const tiles = () => html`<${RailTiles} model=${model} actions=${actions} />`;
        const places = {
            sessions: () =>
                place("sessions", "Sessions", html`<${Icon} name="chat" size=${19} />`, {
                    title: mobile ? "Sessions" : `Sessions${model.sidebarHint}`,
                    description: needs
                        ? `Sessions, ${needs} ${needs === 1 ? "needs" : "need"} ${model.steer ? "you" : "attention"}`
                        : "Sessions",
                    count: needs,
                }),
            new: () =>
                folded &&
                !slim &&
                actions.newSession &&
                html`<button
                    class="rail-button rail-new"
                    data-part="rail-button"
                    title=${`New session${model.newHint}`}
                    aria-label="New session"
                    onClick=${actions.newSession}
                >
                    <${Icon} name="plus" size=${19} />
                </button>`,
            tiles: () => folded && !slim && !across && tiles(),
            activity: () =>
                place("activity", "Activity", html`<${Icon} name="pulse" size=${19} />`, {
                    count: working + waiting,
                    alert: failed > 0 || agents.waiting > 0,
                    description: [
                        "Activity",
                        working && `${working} ${working === 1 ? "session" : "sessions"} working`,
                        waiting && `${waiting} waiting`,
                        failed > 0 && `${failed} failed ${failed === 1 ? "subagent" : "subagents"}`,
                    ]
                        .filter(Boolean)
                        .join(", "),
                }),
            assistant: () =>
                (mobile || model.touchWide) &&
                model.assistant &&
                html`<button
                    type="button"
                    class="rail-button rail-place rail-assistant"
                    data-part="rail-button"
                    data-assistant-trigger="rail"
                    title="Assistant"
                    aria-label="Assistant: tap to open, hold to talk"
                    onPointerDown=${actions.hold}
                    onClick=${() => actions.open("core:assistant")}
                >
                    <${Icon} name="mic" size=${19} />
                    <span class="rail-label">Assistant</span>
                </button>`,
            tools: () =>
                place("tools", "Tools", html`<${Icon} name="grid" size=${19} />`, {
                    news: model.pipBusy || model.pipUnread,
                }),
            account: () =>
                place("account", "Account", html`<${parts.Avatar} />`, {
                    title: `${me?.name ?? "Account"} · ${role}`,
                }),
        };

        // The original parts contract: Items includes the brand but not Account, which stays outside an override.
        if (part === "Tiles") {
            return tiles();
        }

        if (part && part !== "Pins" && part !== "Items") {
            return places[part.toLowerCase()]();
        }

        const nodes = [];
        const shown = [];
        let group = null;
        let groups = 0;

        for (const { id, pin } of part === "Pins" ? pins : model.entries) {
            if (pin) {
                if (mobile) {
                    continue;
                }

                if (!group) {
                    group = [];
                    nodes.push(html`<${PinGroup} key=${`pins:${groups++}`}>${group}<//>`);
                }

                group.push(html`<${parts[id]} key=${id} />`);
                shown.push(id);
            } else if (!(part && id === "core:account")) {
                // A module's own place comes as its drawn button.
                const node = places[id.replace(/^core:/, "")]
                    ? places[id.replace(/^core:/, "")]()
                    : parts[id] && html`<${parts[id]} />`;

                if (node) {
                    group = null;
                    shown.push(id);
                    nodes.push(html`<${pocket.Fragment} key=${id}>${node}<//>`);
                }
            }
        }

        const content = html`
            ${
                !part &&
                html`<${RailEdge}
                    rail=${rail}
                    mobile=${flat}
                    at=${`${active}:${folded}:${across}:${shown.join()}:${model.shortcuts.length}:${model.density}`}
                />`
            }
            ${
                !mobile &&
                !slim &&
                part !== "Pins" &&
                html`<button
                    class="rail-brand"
                    data-part="brand-mark"
                    title="Home"
                    aria-label="Home"
                    onClick=${actions.home}
                >
                    <span aria-hidden="true">π</span>
                </button>`
            }
            ${nodes}
        `;

        return part
            ? content
            : html`<nav
                  class=${`rail places-rail ${mobile ? "mobile-rail" : "desktop-rail"} ${across ? "across" : ""}`}
                  style=${mobile ? `--places:${shown.length}` : undefined}
                  data-part="rail"
                  aria-label="Main navigation"
                  ref=${track}
              >
                  ${content}
              </nav>`;
    }
}
