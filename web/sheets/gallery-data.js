// The extension gallery's shared parts: its API and routes, the index's listing and what each module reaches, the words
// for what a module declares, the hub's rows and theme cards, and the sheets that open an entry. Every sheet of the
// gallery (gallery.js, gallery-entry.js, gallery-update.js, gallery-share.js) uses them.
//
// Everything the index says is untrusted: it shows as text only, and links go only to addresses the server built.
import { useEffect, useRef, useState } from "preact/hooks";
import { personColor } from "../avatar.js";
import { browserModuleState } from "../extension-ui.js";
import { api, attempt, openSheet, store } from "../store.js";
import { html, Icon } from "../ui.js";

/** The owner's, while its module is on. */
export const galleryAvailable = () =>
    store.state.me?.role === "owner" &&
    store.state.server?.extensions?.includes("pocket-gallery") === true;

/** The gallery's routes: GET without a body, POST with one; `options.signal` stops it. */
export const galleryApi = (path, body, options) => api(`x/gallery/${path}`, body, options);

/**
 * Read a route while a sheet shows, and stop when it closes: a download of an extension's files goes no further, and
 * its answer reaches no sheet that is gone.
 */
export function useRoute(path, setData, setProblem) {
    useEffect(() => {
        const stop = new AbortController();

        galleryApi(path, undefined, { signal: stop.signal }).then(
            (result) => !stop.signal.aborted && setData(result),
            (error) => !stop.signal.aborted && setProblem(error.message),
        );

        return () => stop.abort();
    }, [path]);
}

export const short = (commit) => (commit ?? "").slice(0, 7);
export const plural = (count, word) =>
    `${count} ${count === 1 ? word : word.endsWith("y") ? `${word.slice(0, -1)}ies` : `${word}s`}`;
export const revocation = (entry, commit) =>
    entry.revoked.find((each) => each.commit === commit)?.reason;

/** Who a browser module or a route is for, in words. */
export const ACCESS_WORDS = {
    owner: "the owner",
    steer: "people who can steer",
    view: "everyone who sees every session",
};

/** What a module declares, by group, in the order the entry and the review list them. */
export const GROUPS = [
    ["extensions", "Extensions"],
    ["tools", "Tools"],
    ["readOnlyTools", "Read-only tools"],
    ["hooks", "Hooks"],
    ["sections", "Prompt sections"],
    ["wraps", "Wraps"],
    ["routes", "Routes"],
    ["commands", "Slash commands"],
];

/**
 * One group of what a module declares, as names to show: a command with its slash, and who may run it. Older entries
 * lack some groups.
 */
export const declared = (declares, key) =>
    (declares[key] ?? []).map((each) => {
        if (key !== "commands") {
            return each;
        }

        const [scope, name] = each.split(" ");

        return `/${name} (${scope === "global" ? "owner" : "who can steer"})`;
    });

export const RISK =
    "It runs inside the server with your rights, in every session. Lancet Guard does not see what its code does.";
export const THEME_RISK =
    "A theme is CSS, fonts, and images. It runs no code, and it loads nothing from other sites. But it can hide or relabel what people see, approvals too: install only themes you trust.";

export const isTheme = (item) => item?.kind === "theme";

/** A link out, to an address the server built (or a GitHub profile): never one the index wrote. */
export const Out = ({ href, class: className = "", children }) =>
    html`<a class=${className} href=${href} target="_blank" rel="noopener noreferrer">${children}</a>`;

/** The last index read, so an entry opened from the list shows at once while it is read again. */
let lastListing = null;

/** Preserve the hub tab through source/update sheets and their return to an entry. */
export function openGallerySheet(type, name) {
    const sheet = store.state.sheet;

    openSheet({
        type,
        id: name,
        tab: sheet?.tab,
        origin: sheet?.origin ?? (sheet?.type === "gallery" ? "gallery" : "extensions"),
    });
}

export function useListing(shared) {
    const [data, setData] = useState(lastListing);
    const [problem, setProblem] = useState(null);
    const [loading, setLoading] = useState(true);
    const live = useRef(true);

    const load = (refresh = false) => {
        setLoading(true);

        return galleryApi(`index${refresh ? "?refresh=1" : ""}`)
            .then(
                (result) => {
                    lastListing = result;

                    if (live.current) {
                        setData(result);
                        setProblem(null);
                    }
                },
                (error) => live.current && setProblem(error.message),
            )
            .finally(() => live.current && setLoading(false));
    };

    useEffect(() => {
        live.current = true;

        if (!shared) {
            load();
        }

        return () => {
            live.current = false;
        };
    }, []);

    return shared ?? { data, problem, loading, load };
}

export function Tile({ name, title, icon = null, large = false }) {
    const letter = (title ?? name ?? "?").trim().charAt(0).toUpperCase() || "?";

    return html`<span
        class=${`ext-tile ${large ? "large" : ""}`}
        style=${`--tint:${personColor(name ?? title ?? "")}`}
        aria-hidden="true"
    >
        ${icon ? html`<${Icon} name=${icon} size=${large ? 17 : 11} />` : letter}
    </span>`;
}

export const sentence = (items) =>
    items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");

const HOOK_WORDS = {
    beforeTool: "tool calls, before they run",
    afterTool: "tool results",
    beforeRequest: "what goes to the model",
    afterResponse: "the model's replies",
    onYield: "the end of each turn",
};

let lastReach = null;

/** A server from before the reach route answers 404: the facts then wait for a restart. */
export function useReach(data) {
    const [reach, setReach] = useState(lastReach);
    const [problem, setProblem] = useState(null);

    useEffect(() => {
        if (!data) {
            return;
        }

        const stop = new AbortController();

        galleryApi("reach", undefined, { signal: stop.signal }).then(
            (result) => {
                if (!stop.signal.aborted) {
                    lastReach = result.entries ?? {};
                    setReach(lastReach);
                    setProblem(null);
                }
            },
            (error) =>
                !stop.signal.aborted &&
                setProblem(
                    error.status === 404 || error.status === 503
                        ? "What its code reaches shows after a server restart (menu → Restart server)."
                        : `Its code could not be read: ${error.message}`,
                ),
        );

        return () => stop.abort();
    }, [data?.fetchedAt, data?.address, data?.installed.length]);

    return { reach, problem };
}

/** A scan counts only for the same commit and pinned files, and the version installed here. */
export function foundFor(reach, entry, installed) {
    const found = entry?.source ? reach?.[entry.name] : undefined;

    if (
        !found ||
        found.error ||
        found.commit !== entry.source.commit ||
        found.pin !== entry.pin ||
        (installed && installed.commit !== entry.source.commit)
    ) {
        return undefined;
    }

    return found;
}

export function useModules(on, round) {
    const [modules, setModules] = useState(null);

    useEffect(() => {
        if (!on) {
            return;
        }

        let live = true;

        api("extensions").then(
            (result) => live && setModules(result.modules),
            () => {},
        );

        return () => {
            live = false;
        };
    }, [on, round]);

    return modules;
}

export function reachRows(declares, found) {
    const scanned = found?.scanned;
    const rows = [];

    if (scanned) {
        for (const [key, glyph, words] of [
            ["network", "globe", (items) => `Talks to ${sentence(items)}`],
            [
                "keys",
                "key",
                (items) =>
                    `Uses ${sentence(items.map((item) => item.replace(/^(.+) key from Pi$/, "your $1 key, from Pi")))}`,
            ],
            ["programs", "terminal", (items) => `Runs ${sentence(items)}`],
            ["files", "folder", (items) => `Uses ${sentence(items)}`],
        ]) {
            if (scanned[key]?.length > 0) {
                rows.push({ key, glyph, text: words(scanned[key]), from: "In its code" });
            }
        }
    }

    if ((declares.hooks ?? []).length > 0) {
        rows.push({
            key: "sees",
            glyph: "eye",
            text: `Sees ${sentence(declares.hooks.map((hook) => HOOK_WORDS[hook] ?? hook))}`,
            from: "Declared",
        });
    }

    const changes = [
        (declares.sections ?? []).length > 0 && "Adds to Pi's instructions",
        ...(declares.wraps ?? []).map((wrap) => `Wraps the ${wrap.replace(/^tool /, "")} tool`),
    ].filter(Boolean);

    if (changes.length > 0) {
        rows.push({ key: "changes", glyph: "chat", text: changes.join("; "), from: "Declared" });
    }

    return rows;
}

const RUN_TIME = /at run time/;

function rowFacts(entry, found) {
    if (isTheme(entry) || !entry.declares) {
        return [];
    }

    const d = entry.declares;
    const s = found?.scanned;
    const tools = new Set([...(d.tools ?? []), ...(d.readOnlyTools ?? [])]).size;

    return [
        s?.network.length > 0 && [
            "globe",
            s.network.length > 1
                ? `${s.network.length} hosts`
                : RUN_TIME.test(s.network[0])
                  ? "network"
                  : s.network[0],
        ],
        s?.keys.length > 0 && ["key", s.keys.length > 1 ? `${s.keys.length} keys` : "a key"],
        s?.programs.length > 0 && [
            "terminal",
            RUN_TIME.test(s.programs.join()) ? "programs" : s.programs.join(", "),
        ],
        (d.hooks ?? []).length > 0 && ["eye", "sees turns"],
        ((d.sections ?? []).length > 0 || (d.wraps ?? []).length > 0) && ["chat", "changes Pi"],
        tools > 0 && ["sparkle", plural(tools, "tool")],
        d.client !== null && ["tiles", "in the app"],
    ]
        .filter(Boolean)
        .slice(0, 3);
}

function newReach(before, after) {
    const added = (key) =>
        declared(after, key).filter((each) => !declared(before, key).includes(each));
    const tools = [...new Set([...added("tools"), ...added("readOnlyTools")])];

    return [
        added("hooks").length > 0 &&
            `sees ${sentence(added("hooks").map((hook) => HOOK_WORDS[hook] ?? hook))}`,
        added("sections").length > 0 && "adds to Pi's instructions",
        ...added("wraps").map((wrap) => `wraps the ${wrap.replace(/^tool /, "")} tool`),
        tools.length > 0 && plural(tools.length, "new tool"),
        added("commands").length > 0 && plural(added("commands").length, "new command"),
        (added("routes").length > 0 || (before.client === null && after.client !== null)) &&
            "adds to the app",
        before.access !== after.access && `now for ${ACCESS_WORDS[after.access] ?? after.access}`,
    ].filter(Boolean);
}

export function liveStatus(item, module, tab) {
    if (item.revoked !== null && item.revoked !== undefined) {
        return { kind: "bad", text: "Revoked" };
    }

    if (module?.error) {
        return { kind: "bad", text: "Did not load" };
    }

    if (module && browserModuleState(module.file.replace(/\.ts$/, ""))?.status === "failed") {
        return { kind: "warn", text: "Off in this tab" };
    }

    if (item.changed?.length > 0) {
        return { kind: "warn", text: "Edited since install" };
    }

    if (item.enabled) {
        return { kind: "on", text: "On" };
    }

    return { kind: "off", text: tab === "discover" ? "Installed" : "Off" };
}

export const Status = ({ status }) =>
    html`<span class=${`ext-state ${status.kind}`}>
        <span class="ext-mark" aria-hidden="true"></span>${status.text}
    </span>`;

export function statusWhy(item, module) {
    if (module?.error) {
        return { kind: "bad", text: `Did not load: ${module.error}` };
    }

    const here = module && browserModuleState(module.file.replace(/\.ts$/, ""));

    if (here?.status === "failed") {
        return {
            kind: "warn",
            text: `In this browser: ${here.error}. Reloading the page tries again.`,
        };
    }

    if (item?.revoked) {
        return { kind: "bad", text: `The gallery revoked this version: ${item.revoked}` };
    }

    return null;
}

export function EntryRow({ entry, found, module, tab, selected, onOpen, onChanged }) {
    const [busy, setBusy] = useState(false);
    const going = useRef(false);
    const installed = entry.installed ?? (entry.listed === false ? entry : null);
    const theme = isTheme(entry);
    const update = tab === "updates" && installed?.update;
    const added =
        update && !theme && entry.declares && installed.declares
            ? newReach(installed.declares, entry.declares)
            : null;
    const facts = rowFacts(entry, found);
    const why = tab !== "discover" && installed && !theme ? statusWhy(installed, module) : null;

    const install = () => {
        if (going.current) {
            return;
        }

        going.current = true;
        setBusy(true);
        attempt(() =>
            galleryApi(`install/${encodeURIComponent(entry.name)}`, { pin: entry.pin }),
        ).finally(() => {
            going.current = false;
            setBusy(false);
            onChanged();
        });
    };

    const end = !installed
        ? html`<button class="button small ext-get" disabled=${busy} onClick=${install}>
              ${busy ? "Installing…" : "Install"}
          </button>`
        : installed.update && tab !== "installed"
          ? html`<button
                class=${`button small ${added?.length > 0 ? "" : "primary"}`}
                onClick=${() => openGallerySheet("gallery-update", entry.name)}
            >
                ${added?.length > 0 ? "Review" : "Update"}
            </button>`
          : theme
            ? html`<span class="ext-state on"><${Icon} name="check" size=${13} stroke=${2.5} />Installed</span>`
            : html`<${Status} status=${liveStatus(installed, module, tab)} />`;

    return html`<div
        class=${`ext-row ${selected ? "selected" : ""} ${installed && !theme && !installed.enabled ? "off" : ""}`}
    >
        <button class="ext-row-open" aria-current=${selected ? "true" : undefined} onClick=${onOpen}>
            <span class="ext-row-line">
                <${Tile} name=${entry.name} title=${entry.title} icon=${theme ? "palette" : null} />
                <span class="ext-row-title">${entry.title}</span>
                <span class="ext-row-by">
                    ${update ? `${installed.version} → ${installed.update.version}` : (entry.author?.name ?? entry.unlisted ?? "")}
                </span>
            </span>
            ${entry.description && html`<span class="ext-row-desc">${entry.description}</span>`}
            ${
                why
                    ? html`<span class=${`ext-why ${why.kind}`}>${why.text}</span>`
                    : added !== null
                      ? html`<span class="ext-facts">
                            ${
                                added.length > 0
                                    ? html`<span class="ext-fact new">
                                          <${Icon} name="eye" size=${12} /><span>Declares more: ${added.join("; ")}</span>
                                      </span>`
                                    : html`<span class="ext-fact"><${Icon} name="check" size=${12} /><span>Declares nothing new</span></span>`
                            }
                        </span>`
                      : facts.length > 0 &&
                        html`<span class="ext-facts">
                            ${facts.map(
                                ([glyph, text]) => html`<span class="ext-fact" key=${glyph}>
                                    <${Icon} name=${glyph} size=${12} /><span>${text}</span>
                                </span>`,
                            )}
                        </span>`
            }
        </button>
        <div class="ext-row-end">${end}</div>
    </div>`;
}

/** Only a color written as #rgb to #rrggbbaa reaches a style: a theme's palette is the index's text. */
export const HEX = /^#[0-9a-f]{3,8}$/i;
export const THEME_DOTS = ["red", "yellow", "green", "cyan", "blue", "magenta"];

function paletteStyle(colors) {
    if (!colors) {
        return "";
    }

    const pick = (...keys) => keys.map((key) => colors[key]).find((value) => HEX.test(value ?? ""));

    return [
        ["--t-bg", pick("background")],
        ["--t-bg-dark", pick("dark_background", "background")],
        ["--t-bg-darker", pick("darker_background", "background")],
        ["--t-bg-light", pick("lighter_background", "background")],
        ["--t-fg", pick("foreground")],
        ["--t-accent", pick("accent")],
        ...THEME_DOTS.map((color) => [`--t-${color}`, pick(color)]),
    ]
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}:${value}`)
        .join(";");
}

export function paletteOf(entry, found) {
    const listed = store.state.themeList?.find((each) => each.id === entry.name);

    if ((entry.installed || entry.listed === false) && listed?.colors) {
        return { colors: listed.colors, colorsLight: listed.colorsLight ?? null };
    }

    return found?.palette?.colors ? found.palette : null;
}

export const modeWords = (palette) =>
    !palette
        ? "theme"
        : palette.colorsLight
          ? "dark and light"
          : palette.colors.mode === "light"
            ? "light"
            : "dark";

export const ThemeDesk = ({ colors, big = false }) =>
    html`<span
        class=${`ext-desk ${big ? "big" : ""} ${colors ? "" : "unknown"}`}
        style=${paletteStyle(colors)}
        aria-hidden="true"
    >
        <span class="ext-win side"><i></i><i></i><i></i></span>
        <span class="ext-win main">
            ${big ? html`<i></i><i></i><i class="bubble"></i><i></i>` : html`<i></i><i></i>`}
            <i class="lit"></i>
        </span>
    </span>`;

export function ThemeCard({ entry, palette, selected, state = null, onOpen }) {
    return html`<button
        class=${`ext-theme ${selected ? "selected" : ""}`}
        data-theme-name=${entry.name}
        aria-current=${selected ? "true" : undefined}
        onClick=${onOpen}
    >
        <${ThemeDesk} colors=${palette?.colors ?? null} />
        <span class="ext-theme-name">
            <span>${entry.title ?? entry.name}</span>
            ${state && html`<small><${Icon} name="check" size=${11} stroke=${2.5} />${state}</small>`}
        </span>
        <span class="ext-theme-meta">${modeWords(palette)} · ${entry.author?.name ?? entry.author ?? "yours"}</span>
        <span class="ext-theme-dots" style=${paletteStyle(palette?.colors)} aria-hidden="true">
            ${THEME_DOTS.map((color) => html`<i key=${color} style=${`background:var(--t-${color}, var(--hair-2))`}></i>`)}
        </span>
    </button>`;
}

export const Section = ({ title, count, children }) =>
    html`<section class="ext-section">
        <h3 class="ext-section-title">${title} <span>${count}</span></h3>
        ${children}
    </section>`;
