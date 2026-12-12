// The extension gallery: drop-ins and themes other people wrote, from a reviewed index. Browse and search them, read
// one's code before it is installed, install it (a drop-in off; a theme into Appearance's list, not applied), ask Pi to
// review a drop-in, turn it on, update it with a diff, remove it; and share your own as a draft index entry. The
// owner's alone; the server side is src/server/gallery.ts. This file is the hub; the entry, source and update, and
// share sheets are in gallery-entry.js, gallery-update.js, and gallery-share.js, and what they share in gallery-data.js.
//
// Everything the index says is untrusted: it shows as text only, and links go only to addresses the server built.
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { closeSheet, openSheet, store } from "../store.js";
import { focusLost, html, Icon, Loader, Sheet, SheetBack, timeAgo } from "../ui.js";
import {
    EntryRow,
    foundFor,
    galleryApi,
    isTheme,
    Out,
    paletteOf,
    plural,
    revocation,
    Section,
    ThemeCard,
    useListing,
    useModules,
    useReach,
} from "./gallery-data.js";
import { GalleryEntrySheet } from "./gallery-entry.js";

export { ACCESS_WORDS, galleryApi, galleryAvailable, Tile } from "./gallery-data.js";
export { GalleryEntrySheet };
export { GalleryShareSheet } from "./gallery-share.js";
export { GallerySourceSheet, GalleryUpdateSheet } from "./gallery-update.js";

/** Where the index is read from, and changing it (empty is the default). */
function IndexAddress({ address, onChanged }) {
    const [editing, setEditing] = useState(false);
    const [value, setValue] = useState(address);
    const [fallback, setFallback] = useState(null);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState(null);
    const input = useRef(null);
    const change = useRef(null);
    const saveButton = useRef(null);
    // Where focus goes once the form closes or says what is wrong.
    const after = useRef(null);

    useEffect(() => {
        if (editing && fallback === null) {
            galleryApi("settings").then(
                (result) => setFallback(result.default),
                () => {},
            );
        }
    }, [editing]);

    useEffect(() => {
        // Only from where the person left it (Save, or the form that closed): one who moved on keeps their place.
        const to =
            after.current === "input" &&
            (focusLost() || document.activeElement === saveButton.current)
                ? input.current
                : after.current === "change" && focusLost()
                  ? change.current
                  : null;

        after.current = null;
        to?.focus();
    }, [editing, problem]);

    const close = () => {
        after.current = "change";
        setEditing(false);
    };

    const save = async (index) => {
        if (busy) {
            return;
        }

        setBusy(true);
        setProblem(null);

        try {
            const result = await galleryApi("settings", { index });

            setValue(result.index);
            close();
            onChanged();
        } catch (error) {
            after.current = "input";
            setProblem(error.message);
        } finally {
            setBusy(false);
        }
    };

    if (!editing) {
        return html`<div class="setting wrap">
            <div class="grow small">
                <div class="muted">Index</div>
                <div class="mono gallery-address">${address}</div>
            </div>
            <button
                ref=${change}
                class="button small"
                onClick=${() => {
                    setValue(address);
                    setProblem(null);
                    setEditing(true);
                }}
            >
                Change
            </button>
        </div>`;
    }

    return html`<form
        class="field gallery-index-form"
        onSubmit=${(event) => {
            event.preventDefault();
            save(value.trim());
        }}
    >
        <label class="label" for="gallery-index">
            Index (GitHub owner/name or https URL to index.json)
        </label>
        <input
            ref=${input}
            id="gallery-index"
            class="mono"
            value=${value}
            autofocus
            spellcheck=${false}
            autocapitalize="off"
            aria-invalid=${problem ? "true" : undefined}
            aria-describedby=${problem ? "gallery-index-problem" : undefined}
            onInput=${(event) => setValue(event.currentTarget.value)}
        />
        ${
            problem &&
            html`<div class="error-box small" id="gallery-index-problem" role="alert">${problem}</div>`
        }
        <div class="sheet-actions gallery-wrap">
            ${
                fallback !== null &&
                fallback !== address &&
                html`<button
                    type="button"
                    class="button small ghost"
                    aria-disabled=${busy ? "true" : undefined}
                    onClick=${() => save("")}
                >
                    Use the default (${fallback})
                </button>`
            }
            <button type="button" class="button small" onClick=${close}>Cancel</button>
            <button
                ref=${saveButton}
                class="button small primary"
                aria-disabled=${busy ? "true" : undefined}
            >
                ${busy ? "Saving…" : "Save"}
            </button>
        </div>
    </form>`;
}

const TABS = [
    ["installed", "Installed"],
    ["discover", "Discover"],
    ["updates", "Updates"],
];

const KINDS = [
    ["all", "All", null],
    ["extensions", "Extensions", null],
    ["themes", "Themes", "palette"],
];
const WANTS = [
    ["tools", "Tools for Pi", "sparkle"],
    ["app", "In the app", "tiles"],
    ["changes", "Changes Pi", "chat"],
];

function wanted(entry, want) {
    const d = entry.declares;

    if (want === null) {
        return true;
    }

    if (isTheme(entry) || !d) {
        return false;
    }

    if (want === "tools") {
        return (d.tools ?? []).length + (d.readOnlyTools ?? []).length > 0;
    }

    if (want === "app") {
        return d.client !== null || (d.routes ?? []).length > 0;
    }

    return (d.hooks ?? []).length + (d.sections ?? []).length + (d.wraps ?? []).length > 0;
}

// The Installed list needs no code scan. Read reach when its inspector actually shows a gallery item,
// including the first search match shown automatically in the desktop split.
function InstalledGalleryDetail({ listing, ...props }) {
    const { reach, problem } = useReach(listing.data);

    return html`<${GalleryEntrySheet}
        ...${props}
        embedded=${true}
        listing=${listing}
        reach=${reach}
        reachProblem=${problem}
    />`;
}

function moveTab(event) {
    const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]')];
    const at = tabs.indexOf(event.target);
    const index = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[
        event.key
    ];

    if (at >= 0 && index !== undefined && !event.altKey && !event.metaKey && !event.ctrlKey) {
        const next = tabs[(index + tabs.length) % tabs.length];

        event.preventDefault();
        next.focus();
        next.click();
    }
}

/** One hub, whether opened from Extensions or Appearance's gallery link. */
export function GallerySheet({
    selected = null,
    tab = "discover",
    origin = "extensions",
    selectedFile,
    bookmark,
    onSelect,
    onBack,
    Management,
}) {
    const listing = useListing();
    const { data, problem, loading, load } = listing;
    const { reach, problem: reachProblem } = useReach(tab === "installed" ? null : data);
    // The sheet's own Back returns to the list on a phone; this one is for an entry opened on its own.
    const sheetBack = useContext(SheetBack);
    const modules = useModules(
        tab === "updates" || (tab === "discover" && selected !== null),
        data,
    );
    const list = useRef(null);
    const detail = useRef(null);
    const returnTo = useRef(null);
    const [query, setQuery] = useState("");
    const [kind, setKind] = useState("all");
    const [want, setWant] = useState(null);
    const needle = query.trim().toLowerCase();
    const installed = data?.installed ?? [];
    const updates = installed.filter((item) => item.update).length;
    // Revoked offered versions stay hidden unless one is already installed here.
    const offered = (data?.entries ?? []).filter(
        (entry) => entry.installed !== null || revocation(entry, entry.source.commit) === undefined,
    );
    const entries =
        tab === "discover"
            ? offered
            : [
                  ...offered.filter(
                      (entry) => entry.installed && (tab !== "updates" || entry.installed.update),
                  ),
                  ...installed.filter((item) => !item.listed && (tab !== "updates" || item.update)),
              ];
    const foundOf = (entry) =>
        foundFor(reach, entry.listed === false ? null : entry, entry.installed ?? null);
    const matches = entries.filter(
        (entry) =>
            (tab !== "discover" || kind === "all" || (kind === "themes") === isTheme(entry)) &&
            (tab !== "discover" || wanted(entry, want)) &&
            (needle === "" ||
                [entry.name, entry.title, entry.description ?? "", ...(entry.tags ?? [])].some(
                    (text) => text.toLowerCase().includes(needle),
                )),
    );
    const extensionMatches = matches.filter((entry) => !isTheme(entry));
    const themeMatches = matches.filter(isTheme);
    const detailName = selected ?? extensionMatches[0]?.name ?? themeMatches[0]?.name;
    const hidden = data?.hidden ?? { incompatible: 0, invalid: [] };

    const select = (name, button) => {
        if (button && list.current) {
            returnTo.current = {
                button,
                listTop: list.current.scrollTop,
                bodyTop: list.current.closest(".sheet-body").scrollTop,
            };
        }

        openSheet({ type: "gallery-entry", id: name, tab, origin });
    };

    useLayoutEffect(() => {
        const saved = returnTo.current;
        const body = list.current?.closest(".sheet-body");

        if (!body) {
            return;
        }

        if (selected) {
            body.scrollTop = 0;
            detail.current.scrollTop = 0;
            detail.current.focus({ preventScroll: true });
        } else if (saved) {
            list.current.scrollTop = saved.listTop;
            body.scrollTop = saved.bodyTop;
            saved.button.focus({ preventScroll: true });
            returnTo.current = null;
        }
    }, [selected]);
    const moduleOf = (entry) =>
        modules?.find((each) => each.file === (entry.installed ?? entry).file) ?? null;

    const changeTab = (next) => {
        if (bookmark) {
            delete bookmark.from;
        }

        returnTo.current = null;
        setQuery("");
        setKind("all");
        setWant(null);
        openSheet({ type: origin, tab: next });
    };

    const chip = (key, label, glyph, on, onClick) => html`<button
        key=${key}
        class=${`gallery-tag ${on ? "on" : ""}`}
        aria-pressed=${on}
        onClick=${onClick}
    >
        ${glyph && html`<${Icon} name=${glyph} size=${12} />`}${label}
    </button>`;

    const row = (entry) => html`<${EntryRow}
        key=${entry.name}
        entry=${entry}
        found=${foundOf(entry)}
        module=${moduleOf(entry)}
        tab=${tab}
        selected=${detailName === entry.name}
        onOpen=${(event) => select(entry.name, event.currentTarget)}
        onChanged=${load}
    />`;

    const card = (entry) => html`<${ThemeCard}
        key=${entry.name}
        entry=${entry}
        palette=${paletteOf(entry, foundOf(entry))}
        selected=${detailName === entry.name}
        state=${tab === "discover" && entry.installed ? "Installed" : null}
        onOpen=${(event) => select(entry.name, event.currentTarget)}
    />`;

    const tabs = html`<div
        class="ext-tabs"
        role="tablist"
        aria-label="Extensions"
        onKeyDown=${moveTab}
    >
        ${TABS.map(
            ([value, label]) => html`<button
                key=${value}
                class=${tab === value ? "on" : ""}
                role="tab"
                aria-selected=${tab === value}
                tabindex=${tab === value ? 0 : -1}
                onClick=${() => changeTab(value)}
            >
                ${label}
                ${
                    value === "updates" &&
                    updates > 0 &&
                    html`<span class="ext-count" aria-label=${`${updates} available`}>${updates}</span>`
                }
            </button>`,
        )}
    </div>`;

    const getThemes = (query) => {
        const words = query.trim().toLowerCase();

        return [
            ...installed
                .filter(isTheme)
                .map((item) => offered.find((entry) => entry.name === item.name) ?? item),
            ...(store.state.themeList ?? [])
                .filter((look) => !look.builtIn && !installed.some((item) => item.name === look.id))
                .map((look) => ({ ...look, name: look.id, title: look.name, own: true })),
        ].filter((entry) =>
            [entry.name, entry.title, entry.description, ...(entry.tags ?? [])].some((word) =>
                word?.toLowerCase().includes(words),
            ),
        );
    };

    const renderThemes = (themes, current, onSelectTheme) => html`<${Section}
        title="Themes"
        count=${themes.length}
    >
        <div class="ext-themes">
            ${themes.map(
                (entry) => html`<${ThemeCard}
                    key=${entry.name}
                    entry=${entry}
                    palette=${
                        entry.own
                            ? entry.colors && {
                                  colors: entry.colors,
                                  colorsLight: entry.colorsLight,
                              }
                            : paletteOf(entry, foundOf(entry))
                    }
                    selected=${current === entry.name}
                    state=${entry.own ? "Yours" : "Installed"}
                    onOpen=${
                        entry.own
                            ? () => openSheet({ type: "appearance" })
                            : () => onSelectTheme(entry.name)
                    }
                />`,
            )}
        </div>
    <//>`;

    if (tab === "installed") {
        return html`<${Sheet}
            eyebrow="Pi Pocket / Settings"
            title="Extensions"
            onClose=${closeSheet}
            wide=${true}
            className="extension-hub gallery"
            actions=${tabs}
        >
            <${Management}
                galleryInstalled=${data?.installed}
                galleryEntries=${data?.entries}
                bookmark=${bookmark}
                selectedFile=${selectedFile}
                selectedGallery=${selected}
                onSelect=${onSelect}
                onSelectGallery=${select}
                onBack=${onBack}
                getThemes=${getThemes}
                renderThemes=${renderThemes}
                galleryProblem=${
                    (problem || data?.error) &&
                    html`<div class="error-box small">${problem ?? data.error}</div>`
                }
                onChanged=${load}
                renderGalleryDetail=${(item, module, management) => html`<${InstalledGalleryDetail}
                    key=${item.name}
                    name=${item.name}
                    listing=${listing}
                    module=${module}
                    management=${management}
                />`}
            />
        <//>`;
    }

    return html`<${Sheet}
        eyebrow="Pi Pocket / Settings"
        title="Extensions"
        onClose=${closeSheet}
        wide=${true}
        className="extension-hub gallery"
        actions=${tabs}
    >
        <div class=${`extension-hub-layout ${tab} ${selected ? "has-selection" : ""}`}>
            <div class="extension-hub-list" ref=${list}>
                <div class="ext-toolbar">
                    <div class="extension-hub-toolbar">
                        <label class="ext-search">
                            <${Icon} name="search" size=${15} />
                            <input
                                type="search"
                                placeholder=${
                                    tab === "updates"
                                        ? "Search updates"
                                        : `Search ${offered.length || ""} extensions and themes`.replace(
                                              "  ",
                                              " ",
                                          )
                                }
                                aria-label="Search extensions and themes"
                                value=${query}
                                onInput=${(event) => setQuery(event.currentTarget.value)}
                            />
                        </label>
                        <button
                            class="button small ext-icon-button"
                            aria-label="Refresh"
                            title="Read the index again"
                            disabled=${loading}
                            onClick=${() => load(true)}
                        >
                            <${Icon} name="reload" size=${15} />
                        </button>
                    </div>
                    ${
                        tab === "discover" &&
                        data &&
                        html`<div class="gallery-tags ext-filters" role="group" aria-label="Filters">
                            ${KINDS.map(([value, label, glyph]) =>
                                chip(`kind-${value}`, label, glyph, kind === value, () =>
                                    setKind(value),
                                ),
                            )}
                            <span class="ext-filters-gap"></span>
                            ${WANTS.map(([value, label, glyph]) =>
                                chip(value, label, glyph, want === value, () =>
                                    setWant(want === value ? null : value),
                                ),
                            )}
                        </div>`
                    }
                </div>
                ${problem && html`<div class="error-box small">${problem}</div>`}
                ${data?.error && html`<div class="error-box small">${data.error}</div>`}
                ${!data && !problem && html`<${Loader} label="Reading the index" />`}
                ${
                    tab === "discover" &&
                    extensionMatches.length > 0 &&
                    html`<${Section} title="Extensions" count=${extensionMatches.length}>
                        <div class="ext-list">${extensionMatches.map(row)}</div>
                    <//>`
                }
                ${
                    tab === "discover" &&
                    themeMatches.length > 0 &&
                    html`<${Section} title="Themes" count=${themeMatches.length}>
                        <div class="ext-themes">${themeMatches.map(card)}</div>
                    <//>`
                }
                ${
                    tab === "updates" &&
                    matches.length > 0 &&
                    html`<${Section} title="Updates" count=${matches.length}>
                        <div class="ext-list">${matches.map(row)}</div>
                    <//>`
                }
                ${
                    data &&
                    matches.length === 0 &&
                    html`<div class="extension-hub-empty">
                        ${
                            tab === "updates" && !needle
                                ? html`<span class="ext-empty-mark"><${Icon} name="check" size=${20} /></span>
                                      <span>Everything is up to date.</span>`
                                : needle || kind !== "all" || want
                                  ? "Nothing matches. Try other words, or All."
                                  : "The index has nothing for this Pi Pocket yet."
                        }
                    </div>`
                }
                ${
                    tab === "discover" &&
                    data &&
                    html`<details class="gallery-technical ext-where">
                        <summary>Where these come from</summary>
                        <${IndexAddress} address=${data.address} onChanged=${() => load(true)} />
                        <p class="muted small">
                            ${data.fetchedAt ? `Read ${timeAgo(data.fetchedAt)}` : "Not read yet"}
                        </p>
                        ${
                            hidden.incompatible > 0 &&
                            html`<p class="muted small">
                                ${plural(hidden.incompatible, "entry")} need a newer Pi Pocket.
                            </p>`
                        }
                        ${
                            hidden.invalid.length > 0 &&
                            html`<ul class="gallery-problems small">
                                ${hidden.invalid.map(
                                    (each, index) => html`<li key=${index}>
                                        ${each.name ? `${each.name}: ` : ""}${each.problem}
                                    </li>`,
                                )}
                            </ul>`
                        }
                        ${
                            data.repoUrl &&
                            html`<${Out} class="button small" href=${data.repoUrl}>
                                Submit yours <${Icon} name="external" size=${14} />
                            <//>`
                        }
                    </details>`
                }
            </div>
            <div
                class="extension-hub-detail"
                ref=${detail}
                tabindex="-1"
                role="region"
                aria-label="Gallery details"
            >
                ${
                    detailName
                        ? html`${
                              !sheetBack &&
                              html`<button class="ext-back" onClick=${() => openSheet({ type: origin, tab })}>
                                  <${Icon} name="back" size=${16} /> Back to ${TABS.find(([value]) => value === tab)[1]}
                              </button>`
                          }
                          <${GalleryEntrySheet}
                              key=${detailName}
                              name=${detailName}
                              listing=${listing}
                              reach=${reach}
                              reachProblem=${reachProblem}
                              module=${modules?.find((each) => each.file === `${detailName}.ts`) ?? null}
                              embedded=${true}
                          />`
                        : html`<div class="extension-hub-empty">
                              ${
                                  (problem || data?.error) && offered.length === 0
                                      ? "Nothing to show while the index cannot be read. Refresh to try again."
                                      : tab === "updates" && matches.length === 0 && !needle
                                        ? "No updates to review."
                                        : "Choose one to see what it does."
                              }
                          </div>`
                }
            </div>
        </div>
    <//>`;
}
