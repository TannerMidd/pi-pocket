// Appearance: the theme and the colors, and how the app looks and moves.
import { WHAT } from "./workspaces.js";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, attempt, closeSheet, notify, openSheet, store } from "../store.js";
import { startThemeEdit } from "../customize.js";
import {
    BASE_LOOK,
    chooseLook,
    chooseTheme,
    colorsOnly,
    DEFAULT_COLORS,
    folderPaletteIds,
    lookIds,
    paletteOf,
    prefs,
    preview,
    setPrefs,
    themeDefault,
    themeIds,
    textSizeOf,
    themeVars,
    THINKING_MODES,
    varsStyle,
    MAX_TEXT,
    MIN_TEXT,
    STEP_TEXT,
} from "../theme.js";
import { replaces, screenRows } from "../screen-view.js";
import { html, Icon, Sheet, Switch } from "../ui.js";
import { keyHint } from "../keys.js";
import {
    passagePreferences,
    plainPassagePreferences,
    plainWindowPreferences,
    windowPreferences,
} from "../pip-settings.js";
import { QUOTE_STYLES, quoteStyleOf } from "../quote-box.js";
import { galleryAvailable } from "./gallery.js";
import { LayoutParts, resetAll, SettingRow } from "./layout.js";
import { settingsRows } from "../settings-rows.js";

// Key hints are for people with a keyboard: a touch screen has none.
const touch = matchMedia("(pointer: coarse)").matches;

/** The colors in use. "Desktop" on a server without an Omarchy desktop shows Tokyo Night. */
const colorsOn = (id) =>
    prefs().theme === id ||
    (id === "tokyo-night" && prefs().theme === "desktop" && !store.state.desktopTheme);

/** Every choice of colors, in the order of the cards. */
const colorIds = (desktop) => [
    ...(desktop ? ["desktop"] : []),
    ...themeIds(),
    ...folderPaletteIds(),
];

/** A theme as a card: a tiny Hyprland desktop drawn in its own colors. */
export function ThemeCard({ id, desktop = false }) {
    const palette = paletteOf(id);
    const vars = varsStyle(themeVars(palette));
    const on = colorsOn(id);
    const dots = ["--o-red", "--o-yellow", "--o-green", "--o-cyan", "--o-blue", "--o-magenta"];
    const desk = html`<div class="tc-desk">
        <div class="tc-win"><i></i><i></i><i class="lit"></i></div>
        <div class="tc-win"><i></i><i></i><i class="lit"></i></div>
    </div>`;
    const name = html`<div class="tc-name">
        ${desktop ? `Desktop · ${palette.name}` : palette.name}
        ${palette.pair ? html`<small>light and dark</small>` : palette.colors.mode === "light" && html`<small>light</small>`}
    </div>`;

    return html`<button
        class=${`theme-card ${on ? "on" : ""} ${desktop ? "theme-desktop" : ""}`}
        aria-pressed=${on}
        style=${vars}
        title=${desktop ? "Follow your Omarchy desktop theme" : palette.name}
        onMouseEnter=${() => matchMedia("(hover: hover)").matches && preview(id)}
        onMouseLeave=${() => preview(null)}
        onFocus=${() => preview(id)}
        onBlur=${() => preview(null)}
        onClick=${(event) => chooseTheme(id, event)}
    >
        ${desk}
        ${
            desktop
                ? html`<div class="tc-text">
                    ${name}
                    <div class="tc-note">Follows your Omarchy theme.</div>
                    <div class="tc-dots">
                        ${dots.map((dot) => html`<i style=${`background:var(${dot})`}></i>`)}
                    </div>
                </div>`
                : html`${name}
                <div class="tc-dots">
                    ${dots.map((dot) => html`<i style=${`background:var(${dot})`}></i>`)}
                </div>`
        }
    </button>`;
}

/** A theme folder as the server lists it, or the app's own look. */
const lookInfo = (id) =>
    store.state.themeList?.find((each) => each.id === id) ??
    (id === BASE_LOOK ? { id, name: "Pocket", builtIn: true, usable: true, css: [] } : undefined);

/** A theme as a card: its name, what it says it is, and why it cannot be used, if it cannot. */
function LookCard({ id }) {
    const look = lookInfo(id);
    const on = (prefs().look ?? BASE_LOOK) === id;

    if (!look) {
        return null;
    }

    return html`<button
        class=${`look-card ${on ? "on" : ""} ${look.usable ? "" : "broken"}`}
        aria-pressed=${on}
        disabled=${!look.usable}
        onClick=${(event) => chooseLook(id, event)}
    >
        <span class="look-name">
            ${look.name}
            ${look.builtIn && html`<small>built in</small>`}
            ${look.colors && html`<small>own colors</small>`}
        </span>
        ${look.description && html`<span class="look-detail">${look.description}</span>`}
        ${look.problem && html`<span class="look-problem">${look.problem}</span>`}
    </button>`;
}

/** Settles once the server's list of themes has `id` in it, or after two seconds. */
function listed(id) {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            stop();
            resolve();
        };

        const timer = setTimeout(done, 2000);
        const stop = store.subscribe((state) => {
            if (state.themeList?.some((each) => each.id === id)) {
                done();
            }
        });

        if (store.state.themeList?.some((each) => each.id === id)) {
            done();
        }
    });
}

/** Ask for a new theme's name, and make it from `from`: its id, or a palette's. */
function Duplicate({ from, label, colors = false, onDone }) {
    const [name, setName] = useState(`My ${label}`);
    const [busy, setBusy] = useState(false);
    const field = useRef(null);

    // Ready to type a name each time (`autofocus` works once a page load), where a keyboard is at hand: on a touch
    // screen, one would pop up over the sheet.
    useEffect(() => {
        if (!matchMedia("(pointer: coarse)").matches) {
            field.current?.focus();
            field.current?.select();
        }
    }, []);

    const make = async (event) => {
        event.preventDefault();
        setBusy(true);
        const made = await attempt(() => api("themes/duplicate", { from, name, colors }));

        setBusy(false);

        if (made) {
            // The server lists it a moment after it answers: choose it once this tab has heard.
            await listed(made.id);
            notify("info", `Made “${name}”.`);
            onDone(made.id);
        }
    };

    return html`<form class="look-duplicate" onSubmit=${make}>
        <input
            ref=${field}
            value=${name}
            aria-label="The new theme's name"
            maxlength="60"
            onInput=${(event) => setName(event.currentTarget.value)}
        />
        <button class="button primary" disabled=${busy || name.trim() === ""}>Make</button>
        <button class="button ghost" type="button" onClick=${() => onDone(null)}>Cancel</button>
    </form>`;
}

/** The owner's tools for the theme in use: copy it, change it with Pi, or remove it. */
function LookTools() {
    const [naming, setNaming] = useState(false);
    const id = prefs().look ?? BASE_LOOK;
    const look = lookInfo(id);

    if (naming) {
        return html`<${Duplicate}
            from=${id}
            label=${look?.name ?? "theme"}
            onDone=${(made) => {
                setNaming(false);

                if (made) {
                    chooseLook(made);
                }
            }}
        />`;
    }

    const remove = () =>
        confirm(
            `Remove the theme “${look.name}”?\n\nIts folder moves to themes/.removed/ in the data folder, so you can get it back from there.`,
        ) &&
        attempt(async () => {
            await api(`themes/${encodeURIComponent(id)}`, undefined, { method: "DELETE" });
            setPrefs({ look: BASE_LOOK });
        });

    return html`<div class="look-tools">
        <button class="button" disabled=${!look?.usable} onClick=${() => setNaming(true)}>
            <${Icon} name="copy" size=${14} /> Duplicate
        </button>
        ${
            look &&
            !look.builtIn &&
            html`<button class="button" onClick=${() => attempt(() => startThemeEdit(id))}>
                    <${Icon} name="sparkle" size=${14} /> Edit with Pi
                </button>
                ${
                    galleryAvailable() &&
                    html`<button
                        class="button"
                        onClick=${() => openSheet({ type: "gallery-share", id, theme: true })}
                    >
                        Share…
                    </button>`
                }
                <button class="button ghost" onClick=${remove}>Remove</button>`
        }
    </div>`;
}

/**
 * The conversation's text size: a few usual sizes, and a field for any other, MIN_TEXT to MAX_TEXT in half pixels. The
 * field takes a size once it is one (14 on the way to 145 shows at once); Enter or leaving it keeps it in range.
 */
function TextSize({ size }) {
    const [draft, setDraft] = useState(null);

    // A size set another way (a button, another tab) shows at once, over what was being typed; what is being typed
    // stays while it means this size.
    useEffect(() => {
        if (draft !== null && textSizeOf(draft) !== size) {
            setDraft(null);
        }
    }, [size]);

    const commit = (value) => {
        setDraft(null);
        setPrefs({ text: textSizeOf(value) });
    };

    return html`<div class="text-size" role="group" aria-label="Text size">
        <div class="segmented">
            ${[13, 15, 17, 20].map(
                (each) => html`<button
                    class=${size === each ? "on" : ""}
                    aria-pressed=${size === each}
                    onClick=${() => commit(each)}
                >
                    ${each}
                </button>`,
            )}
        </div>
        <label class="text-size-field">
            <input
                type="number"
                inputmode="decimal"
                min=${MIN_TEXT}
                max=${MAX_TEXT}
                step=${STEP_TEXT}
                aria-label="Text size in pixels"
                value=${draft ?? size}
                onInput=${(event) => {
                    const value = event.currentTarget.value;
                    const number = Number(value);

                    setDraft(value);

                    if (value !== "" && number >= MIN_TEXT && number <= MAX_TEXT) {
                        setPrefs({ text: textSizeOf(number) });
                    }
                }}
                onChange=${(event) =>
                    commit(event.currentTarget.value === "" ? size : event.currentTarget.value)}
                onBlur=${() => setDraft(null)}
                onKeyDown=${(event) => event.key === "Enter" && event.currentTarget.blur()}
            />
            <span>px</span>
        </label>
    </div>`;
}

/** The fonts Appearance sets in a theme (themes.ts THEME_FONTS): the family, and its name here. */
const TEXT_FONTS = [
    ["Pocket Sans", "Geist"],
    ["Pocket Inter", "Inter"],
    ["system-ui", "System Sans"],
    ["Pocket Mono", "JetBrains Mono"],
    ["Pocket Fira Code", "Fira Code"],
    ["Pocket IBM Plex Mono", "IBM Plex Mono"],
    ["Pocket Iosevka", "Iosevka"],
    ["ui-monospace", "System Mono"],
];
const CODE_FONTS = TEXT_FONTS.slice(3);

/** A font's name here, by the family a stylesheet names first; the app's own for none. */
const fontName = (fonts, family) =>
    (fonts.find(([each]) => each === family) ?? (family ? [family, family] : fonts[0]))[1];

/**
 * The fonts of the theme in use: for words, for code, and ligatures, with a preview. The owner sets them on a theme of
 * their own, saved into it (its `fonts.css`), so everyone who uses it sees them; a theme that comes with the app shows
 * its own, with a way to make a copy that can change.
 */
function FontTools() {
    const [naming, setNaming] = useState(false);
    const id = prefs().look ?? BASE_LOOK;
    const look = lookInfo(id);

    if (!look?.usable) {
        return null;
    }

    const set = look.typography ?? { ligatures: false };
    const own = set.own ?? {};
    // Only what changed: the server keeps the rest as it was saved, and null goes back to the theme's own.
    const save = (patch) =>
        attempt(() => api(`themes/${encodeURIComponent(id)}/fonts`, patch, { method: "PUT" }));
    // A family of the theme's own, not one of these, shows as itself, as "": choosing it goes back to it.
    const custom = (fonts, key) =>
        [set[key], own[key]].find((family) => family && !fonts.some(([each]) => each === family));

    const menu = (label, fonts, key) => {
        const theirs = custom(fonts, key);
        const value = theirs !== undefined && set[key] === theirs ? "" : (set[key] ?? fonts[0][0]);

        return look.builtIn
            ? html`<div class="font-menu">
                  <span>${label}</span>
                  <strong>${fontName(fonts, set[key])}</strong>
              </div>`
            : html`<label class="font-menu">
                  <span>${label}</span>
                  <select
                      value=${value}
                      onChange=${(event) => save({ [key]: event.currentTarget.value || null })}
                  >
                      ${fonts.map(
                          ([family, name]) => html`<option value=${family}>${name}</option>`,
                      )}
                      ${theirs && html`<option value="">${theirs}</option>`}
                  </select>
              </label>`;
    };

    return html`<section class="font-tools" aria-label=${`Fonts for ${look.name}`}>
        <h4 class="font-title">Fonts for <em>${look.name}</em></h4>
        ${menu("Text font", TEXT_FONTS, "sans")}
        ${menu("Code font", CODE_FONTS, "mono")}
        <div class="font-menu">
            <span>Ligatures</span>
            ${
                look.builtIn
                    ? html`<strong>${set.ligatures ? "On" : "Off"}</strong>`
                    : html`<div class="font-ligatures">
                          <${Switch}
                              on=${set.ligatures}
                              label="Ligatures"
                              onChange=${() => save({ ligatures: !set.ligatures })}
                          />
                          <button
                              class="button small ghost"
                              onClick=${() => save({ ligatures: null })}
                          >
                              Theme's own
                          </button>
                      </div>`
            }
        </div>
        <div class="font-preview" role="group" aria-label="Font preview">
            The quick brown fox jumps over the lazy dog. <em>Emphasis.</em>
            <code>const ok = (x) => x !== 42; <span class="hl-com">// a comment</span></code>
        </div>
        ${
            look.builtIn &&
            (naming
                ? html`<div class="font-duplicate">
                      <${Duplicate}
                          from=${id}
                          label=${look.name}
                          onDone=${(made) => {
                              setNaming(false);

                              if (made) {
                                  chooseLook(made);
                              }
                          }}
                      />
                  </div>`
                : html`<div class="font-duplicate">
                      <button class="button" onClick=${() => setNaming(true)}>
                          <${Icon} name="copy" size=${14} /> Duplicate to change
                      </button>
                  </div>`)
        }
    </section>`;
}

/**
 * The owner's tools for the colors in use: a copy of them as a theme folder of colors, and for colors of their own, Edit
 * with Pi and Remove.
 */
function ColorsTools() {
    const [naming, setNaming] = useState(false);
    const id = prefs().theme;
    const palette = paletteOf(id);
    // The owner's own folder of colors alone (a theme with colors of its own has these in the Theme row).
    const own = palette.folder
        ? store.state.themeList?.find(
              (each) => each.id === palette.id.split("@")[0] && colorsOnly(each) && !each.builtIn,
          )
        : undefined;

    if (naming) {
        return html`<${Duplicate}
            from=${palette.id}
            label=${palette.name}
            colors=${true}
            onDone=${(made) => {
                setNaming(false);

                if (made) {
                    chooseTheme(made);
                }
            }}
        />`;
    }

    const remove = () =>
        confirm(
            `Remove the colors “${own.name}”?\n\nTheir folder moves to themes/.removed/ in the data folder, so you can get them back from there.`,
        ) &&
        attempt(async () => {
            await api(`themes/${encodeURIComponent(own.id)}`, undefined, { method: "DELETE" });
            setPrefs({ theme: DEFAULT_COLORS });
        });

    return html`<div class="look-tools">
        <button class="button" onClick=${() => setNaming(true)}>
            <${Icon} name="copy" size=${14} /> Duplicate colors
        </button>
        ${
            own &&
            html`<button class="button" onClick=${() => attempt(() => startThemeEdit(own.id))}>
                    <${Icon} name="sparkle" size=${14} /> Edit with Pi
                </button>
                <button class="button ghost" onClick=${remove}>Remove</button>`
        }
    </div>`;
}

/**
 * The owner's default: the theme and colors of every browser whose person has not chosen their own, guests' included.
 * It takes the ones in use here.
 */
function DefaultTools() {
    const current = themeDefault();
    const p = prefs();
    // The theme and colors in use as the server knows them, as Appearance shows them: a theme that is gone or broken
    // shows Pocket, and "desktop" colors only where there is a desktop's.
    const look = store.state.themeList?.some((each) => each.id === p.look && each.usable)
        ? p.look
        : BASE_LOOK;
    const colors = paletteOf(p.theme).id;
    // What new browsers get already: the default, or with none, Pocket and Pocket neutral.
    const same = current
        ? current.look === look && current.colors === colors
        : look === BASE_LOOK && p.theme === DEFAULT_COLORS;
    // A theme with its own colors is named once: "My Lantern", not "My Lantern with My Lantern". The desktop's colors
    // are Tokyo Night where the server has no desktop.
    const name = (look, colors) =>
        colors.split("@")[0] === look
            ? (lookInfo(look)?.name ?? look)
            : `${lookInfo(look)?.name ?? look} with ${paletteOf(colors).desktop ? "the desktop's colors" : paletteOf(colors).name}`;
    const set = (value) =>
        attempt(async () => {
            await api("themes/default", { default: value }, { method: "PUT" });
            notify(
                "info",
                value
                    ? `Browsers that have not chosen start with ${name(value.look, value.colors)}.`
                    : "Browsers that have not chosen start with Pocket.",
            );
        });

    return html`<div class="look-tools">
        <span class="muted small grow">
            ${current ? `For new browsers: ${name(current.look, current.colors)}.` : `New browsers start with ${name(BASE_LOOK, DEFAULT_COLORS)}.`}
        </span>
        ${
            !same &&
            html`<button class="button" onClick=${() => set({ look, colors })}>
                Use these for new browsers
            </button>`
        }
        ${current && html`<button class="button ghost" onClick=${() => set(null)}>Reset</button>`}
    </div>`;
}

/** A new density, with the choice tapped kept where it was: the rows above it grow or shrink with the change. */
function chooseDensity(density, event) {
    const button = event.currentTarget;
    const before = button.getBoundingClientRect().top;

    setPrefs({ density });
    requestAnimationFrame(async () => {
        // Even reduced motion gives the changing row padding a short transition.
        const row = button.closest(".setting-row");
        const padding = row?.getAnimations().find((a) => a.transitionProperty === "padding-top");

        if (padding) {
            await padding.finished.catch(() => {});
        }

        const body = button.closest(".sheet-body");

        if (body) {
            body.scrollTop += button.getBoundingClientRect().top - before;
        }
    });
}

/** The sheet's parts: tabs where there is no room for two columns, all in view where there is. */
const SETTINGS = {
    density: ["comfortable", "compact", "tight"],
    motion: ["auto", "full", "fluid", "reduced"],
    width: ["comfortable", "wide", "full"],
    sidebar: ["open", "rail"],
    sessionsBy: ["folder", "workspace"],
    showThinking: THINKING_MODES.map(([value]) => value),
    tiling: [true, false],
    sessionDetails: [true, false],
    sessionTabs: [true, false],
    foldActivity: [true, false],
    quoteReply: [true, false],
    waitForUpdates: [true, false],
};

// Keep the choices and their effects together. No writable property names come from a module.
function preferences(p) {
    const rows = screenRows("setting", Object.entries(SETTINGS), ([id, options]) => ({
        id,
        value: String(p[id]),
        options: Object.freeze(options.map(String)),
    }));

    return {
        model: { settings: rows.list },
        actions: {
            set(id, value) {
                const option = rows.find(id)?.[1].find((each) => String(each) === value);

                if (option !== undefined) {
                    setPrefs({
                        [id]: option,
                        ...(id === "sessionsBy" && { group: "folder" }),
                        ...(id === "sessionTabs" && { sidebar: option ? "rail" : "open" }),
                        ...(id === "showThinking" &&
                            option !== "off" && { showThinkingLast: option }),
                    });
                }
            },
        },
    };
}

const TABS = [
    ["theme", "Theme"],
    ["layout", "Layout"],
    ["conversation", "Conversation"],
];

/** `openSheet({ type: "appearance", tab, area })`: at one of the tabs, and in Layout at a part of the app (`layout.js`). */
export function AppearanceSheet() {
    const p = prefs();
    const desktop = store.state.desktopTheme;
    const { sheet } = store.state;
    const { tab: asked, area } = sheet?.type === "appearance" ? sheet : {};
    const wanted = asked ?? (area ? "layout" : "theme");
    const [tab, setTab] = useState(wanted);

    useEffect(() => () => preview(null), []);
    // A link to another place in the sheet, while it is open.
    useEffect(() => setTab(wanted), [wanted, area]);

    // The same sections and choices for a person's own view of this sheet. The ids are the themes' own, so it can name
    // the ones it is for. Each choice goes through the list as it is now.
    const describe = () => {
        const themes = screenRows("theme", colorIds(desktop), (id) => ({
            id,
            name: paletteOf(id).name,
            light: paletteOf(id).colors.mode === "light",
            current: colorsOn(id),
        }));
        const looks = screenRows("look", lookIds(), (id) => ({
            id,
            name: lookInfo(id)?.name ?? id,
            usable: lookInfo(id)?.usable === true,
            current: (p.look ?? BASE_LOOK) === id,
        }));

        return {
            model: { themes: themes.list, looks: looks.list, textSize: textSizeOf(p.text) },
            replace: () => preferences(p),
            actions: {
                chooseTheme: (id) => themes.find(id) && chooseTheme(id),
                chooseLook: (id) => looks.find(id) && lookInfo(id)?.usable && chooseLook(id),
                setTextSize: (size) =>
                    Number.isFinite(size) && setPrefs({ text: textSizeOf(size) }),
            },
            parts: {
                Themes: () => html`<${AppearanceThemes} desktop=${desktop} />`,
                Layout: () => html`<${AppearanceLayout} p=${p} desktop=${desktop} area=${area} />`,
                Conversation: () => html`<${AppearanceConversation} p=${p} />`,
            },
        };
    };

    return html`<${Sheet}
        title="Appearance"
        onClose=${closeSheet}
        wide=${true}
        className=${`appearance-sheet show-${tab}`}
        actions=${
            replaces("appearance") &&
            html`<button class="button ghost small" onClick=${resetAll}>Reset all</button>`
        }
        describe=${describe}
    >
        <div class="segmented appearance-tabs" role="group" aria-label="Show">
            ${TABS.map(
                ([value, label]) => html`<button
                    class=${tab === value ? "on" : ""}
                    aria-pressed=${tab === value}
                    onClick=${(event) => {
                        event.currentTarget.closest(".sheet-body").scrollTop = 0;
                        setTab(value);
                    }}
                >
                    ${label}
                </button>`,
            )}
        </div>
        <${AppearanceThemes} desktop=${desktop} />
        <div class="appearance-settings">
            <${AppearanceLayout} p=${p} desktop=${desktop} area=${area} />
            <${AppearanceConversation} p=${p} />
        </div>
    <//>`;
}

function AppearanceThemes({ desktop }) {
    const owner = store.state.me?.role === "owner";
    const themes = useRef(null);

    // Stacking the color cards above the settings can move the focused control far off screen.
    useEffect(() => {
        const body = themes.current.closest(".sheet-body");
        const resize = new ResizeObserver(() => {
            const field = document.activeElement;

            if (body.contains(field)) {
                const bounds = body.getBoundingClientRect();
                const rect = field.getBoundingClientRect();

                if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
                    field.scrollIntoView({ block: "center" });
                }
            }
        });

        resize.observe(themes.current);

        return () => resize.disconnect();
    }, []);

    return html`<div class="appearance-themes" ref=${themes}>
        <div class="label">Theme</div>
        <div class="look-grid">
            ${lookIds().map((id) => html`<${LookCard} key=${id} id=${id} />`)}
        </div>
        ${
            owner &&
            html`<div class="look-actions">
                ${
                    galleryAvailable() &&
                    html`<button class="link small" onClick=${() => openSheet({ type: "gallery" })}>
                        Browse the gallery
                    </button>`
                }
                <${LookTools} />
            </div>`
        }
        ${owner && html`<${FontTools} />`}
        <div class="label">Colors</div>
        <div class="theme-grid">
            ${colorIds(desktop).map(
                (id) => html`<${ThemeCard} key=${id} id=${id} desktop=${id === "desktop"} />`,
            )}
        </div>
        ${owner && html`<${ColorsTools} />`}
        ${owner && html`<${DefaultTools} />`}
    </div>`;
}

function AppearanceLayout({ p, desktop, area }) {
    return html`<div class="appearance-layout">
        <${LayoutParts} key=${area} area=${area} />
        <div class="label">Window</div>
        <div class="sheet-list">
            <${SettingRow} title="Tiled windows" detail="Wide screens: pane gaps and active border">
                <${Switch}
                    on=${p.tiling}
                    label="Tiled windows"
                    onChange=${() => setPrefs({ tiling: !p.tiling })}
                />
            <//>
            <${SettingRow} title="Group sessions by" detail=${WHAT}>
                <div class="segmented">
                    ${[
                        ["folder", "Folder"],
                        ["workspace", "Workspace"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                class=${p.sessionsBy === value ? "on" : ""}
                                aria-pressed=${p.sessionsBy === value}
                                onClick=${() => setPrefs({ sessionsBy: value, group: "folder" })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>
            ${settingsRows("window")}
            ${
                desktop?.wallpaper &&
                html`<${SettingRow}
                    title="Desktop wallpaper"
                    detail="Requires Tiled windows and Desktop colors"
                >
                    <${Switch}
                        on=${p.wallpaper}
                        disabled=${!p.tiling || p.theme !== "desktop"}
                        label="Desktop wallpaper"
                        onChange=${() => setPrefs({ wallpaper: !p.wallpaper })}
                    />
                <//>`
            }
            <${SettingRow}
                title="Switch sessions with"
                detail="Tabs shows the first 9 sessions above the chat and folds the sidebar"
            >
                <div class="segmented">
                    ${[
                        [false, "Sidebar"],
                        [true, "Tabs"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                class=${Boolean(p.sessionTabs) === value ? "on" : ""}
                                aria-pressed=${Boolean(p.sessionTabs) === value}
                                onClick=${() =>
                                    Boolean(p.sessionTabs) !== value &&
                                    setPrefs({
                                        sessionTabs: value,
                                        sidebar: value ? "rail" : "open",
                                    })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>
            <${SettingRow} title="Sidebar">
                <div class="segmented">
                    ${[
                        ["open", "Open"],
                        ["rail", "Folded"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                class=${p.sidebar === value ? "on" : ""}
                                aria-pressed=${p.sidebar === value}
                                onClick=${() => setPrefs({ sidebar: value })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>
            ${settingsRows("placement", windowPreferences, plainWindowPreferences)}
            <${SettingRow}
                title="Motion"
                detail="Auto follows your system setting; Fluid adds spring motion"
            >
                <div class="segmented">
                    ${[
                        ["auto", "Auto"],
                        ["full", "Full"],
                        ["fluid", "Fluid"],
                        ["reduced", "Reduced"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                class=${p.motion === value ? "on" : ""}
                                aria-pressed=${p.motion === value}
                                onClick=${() => setPrefs({ motion: value })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>
            <${SettingRow} title="Density">
                <div class="segmented">
                    ${[
                        ["comfortable", "Comfortable"],
                        ["compact", "Compact"],
                        ["tight", "Tight"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                class=${p.density === value ? "on" : ""}
                                aria-pressed=${p.density === value}
                                onClick=${(event) => chooseDensity(value, event)}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>
            <${SettingRow}
                title="Session details"
                detail="Show the folder and tags under each session title."
            >
                <${Switch}
                    on=${p.sessionDetails}
                    label="Session details"
                    onChange=${() => setPrefs({ sessionDetails: !p.sessionDetails })}
                />
            <//>
        </div>
    </div>`;
}

function AppearanceConversation({ p }) {
    return html`<div class="appearance-conversation">
        <div class="label">Conversation</div>
        <div class="sheet-list">
            <${SettingRow}
                title="Text size"
                detail=${`Conversation text (${MIN_TEXT}–${MAX_TEXT} px)`}
            >
                <${TextSize} size=${textSizeOf(p.text)} />
            <//>
            <${SettingRow} title="Width" detail="Wide screens only">
                <div class="segmented">
                    ${[
                        ["comfortable", "Comfortable"],
                        ["wide", "Wide"],
                        ["full", "Full"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                class=${(p.width ?? "comfortable") === value ? "on" : ""}
                                aria-pressed=${(p.width ?? "comfortable") === value}
                                onClick=${() => setPrefs({ width: value })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>
            <${SettingRow}
                title="Show thinking"
                detail=${
                    `Live and finished thoughts${touch ? "" : keyHint("core:thinking")}.` +
                    " Folded keeps a thought's words shut until you open it"
                }
            >
                <div class="segmented">
                    ${THINKING_MODES.map(
                        ([value, label]) =>
                            html`<button
                                class=${p.showThinking === value ? "on" : ""}
                                aria-pressed=${p.showThinking === value}
                                onClick=${() =>
                                    setPrefs({
                                        showThinking: value,
                                        ...(value === "off" ? {} : { showThinkingLast: value }),
                                    })}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>
            <${SettingRow}
                title="Keep activity folded"
                detail="Keep thinking and tool calls collapsed, even while running"
            >
                <${Switch}
                    on=${p.foldActivity}
                    label="Keep activity folded"
                    onChange=${() => setPrefs({ foldActivity: !p.foldActivity })}
                />
            <//>
            ${settingsRows("conversation")}
            <${SettingRow}
                title="Reply to a passage"
                detail="Show a Reply button when selecting text in Pi's replies"
            >
                <${Switch}
                    on=${p.quoteReply}
                    label="Reply to a passage"
                    onChange=${() => setPrefs({ quoteReply: !p.quoteReply })}
                />
            <//>
            ${
                p.quoteReply &&
                html`<${SettingRow}
                    title="Quotes in the message box"
                    detail="Inline style or a separate strip above the box"
                >
                    <div class="segmented">
                        ${QUOTE_STYLES.map(
                            ([value, label]) =>
                                html`<button
                                    class=${quoteStyleOf(p) === value ? "on" : ""}
                                    aria-pressed=${quoteStyleOf(p) === value}
                                    onClick=${() => setPrefs({ quoteStyle: value })}
                                >
                                    ${label}
                                </button>`,
                        )}
                    </div>
                <//>`
            }
            ${settingsRows("passages", passagePreferences, plainPassagePreferences)}
            <${SettingRow}
                title="Wait for updates"
                detail="Wait for fresh updates before showing a session you return to"
            >
                <${Switch}
                    on=${p.waitForUpdates}
                    label="Wait for updates"
                    onChange=${() => setPrefs({ waitForUpdates: !p.waitForUpdates })}
                />
            <//>
            <${SettingRow} title="Reply speed" detail="Show tokens/sec and time to first token">
                <${Switch}
                    on=${p.speed}
                    label="Reply speed"
                    onChange=${() => setPrefs({ speed: !p.speed })}
                />
            <//>
        </div>
        ${
            !touch &&
            html`<button
                class="button ghost wide sheet-footer"
                onClick=${() => openSheet({ type: "shortcuts" })}
            >
                <${Icon} name="keyboard" size=${16} /> Keyboard shortcuts
            </button>`
        }
    </div>`;
}
