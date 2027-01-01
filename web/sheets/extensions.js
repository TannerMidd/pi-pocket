import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { browserModuleState } from "../extension-ui.js";
import { canCustomize, startCustomizing } from "../customize.js";
import { directory } from "../review.js";
import { api, attempt, closeSheet, store } from "../store.js";
import { motionLevel } from "../theme.js";
import { focusLost, html, Icon, Loader, Sheet, shortPath, Switch } from "../ui.js";
import { ModuleInspector, SafeMode } from "./extension-inspector.js";
import { KnotStore } from "./knot-store.js";
import { groupOrder, iconOf, libraryRows, matchesRow } from "./extension-library-model.js";

const GUIDE = "https://tannermidd.github.io/pi-pocket/docs/extensions/first-extension/";
const split = matchMedia("(min-width: 1000px)");

function statusNote({ module, installed }) {
    if (installed?.revoked != null) {
        return "Revoked by the gallery";
    }

    if (module?.error) {
        return "Did not load";
    }

    const here = module && browserModuleState(module.file.replace(/\.ts$/, ""));

    if (module?.enabled && ["failed", "off"].includes(here?.status)) {
        return "Off in this tab";
    }

    if (installed?.changed.length) {
        return "Files changed since install";
    }

    return installed?.update ? "Update available" : null;
}

function LibraryRow({ row, current, select }) {
    const note = statusNote(row);

    return html`<button
        type="button"
        class="library-row"
        data-file=${row.file}
        aria-current=${current || undefined}
        onClick=${() => select(row)}
    >
        <span class="library-icon"><${Icon} name=${iconOf(row.module)} size=${18} /></span>
        <span class="library-copy">
            <span class="library-name">${row.title}</span>
            <span class=${`library-line ${note ? "warn" : ""}`}>${note ?? row.line}</span>
        </span>
        <span class=${`library-state ${row.enabled ? "enabled" : ""}`}>${row.state}</span>
        <${Icon} class="library-chevron" name="chevron" size=${13} />
    </button>`;
}

/**
 * "Let Pi update this app" (design §2.4 rule 7), for the owner: on by default for a local app. Turning it on for an app
 * from npm, the gallery or a build asks first, and says what it allows.
 */
const TRUST =
    "It came from npm, the gallery or a build. Pi's edits of its files then go live after a trial, with no card, and its server code runs with your rights. New releases and wider powers still ask.";

function AppUpdates({ app, onChanged }) {
    const [busy, setBusy] = useState(false);
    const [asking, setAsking] = useState(false);

    const set = (on) => {
        setBusy(true);
        setAsking(false);
        attempt(() => api(`apps/${encodeURIComponent(app.key)}/pi-updates`, { on }))
            .then(onChanged)
            .finally(() => setBusy(false));
    };

    const toggle = () => (app.on || app.local ? set(!app.on) : setAsking(!asking));

    return html`<div class="ext-inspector-toggle setting" data-part="app-pi-updates">
            <div class="grow">
                <div>Let Pi update this app</div>
                <div class="small muted">${app.name}: ${app.members.join(", ")}</div>
            </div>
            <${Switch}
                on=${app.on}
                disabled=${busy}
                label=${`Let Pi update ${app.name}: ${app.on ? "on" : "off"}`}
                onChange=${toggle}
            />
        </div>
        ${
            asking &&
            html`<div class="ext-confirm" role="alertdialog" aria-label=${`Let Pi update ${app.name}?`}>
                <strong>${`Let Pi update ${app.name}?`}</strong>
                <span>${TRUST}</span>
                <div class="sheet-actions">
                    <button class="button small" onClick=${() => setAsking(false)}>Not now</button>
                    <button class="button small primary" disabled=${busy} onClick=${() => set(true)}>
                        Let Pi update
                    </button>
                </div>
            </div>`
        }`;
}

export function ExtensionsSheet(props) {
    return html`<${Sheet}
        title="Extensions"
        onClose=${closeSheet}
        wide=${true}
        className="extension-library-sheet"
        eyebrow="Pi Pocket / Settings"
    >
        <${ExtensionsContent} ...${props} />
    <//>`;
}

export function ExtensionsContent({
    galleryInstalled,
    galleryEntries,
    bookmark,
    selectedFile,
    selectedGallery,
    onSelect,
    onSelectGallery,
    onBack,
    onChanged,
    getThemes,
    renderThemes,
    renderGalleryDetail,
    galleryProblem,
}) {
    const [data, setData] = useState(null);
    const [apps, setApps] = useState([]);
    const [error, setError] = useState(null);
    const [query, setQuery] = useState(bookmark?.from?.query ?? "");
    const [filter, setFilter] = useState(bookmark?.from?.filter ?? "All");
    const [wide, setWide] = useState(split.matches);
    const root = useRef(null);
    const search = useRef(null);
    const groups = useRef(null);
    const detail = useRef(null);
    const localBookmark = useRef({});
    const position = bookmark ?? localBookmark.current;
    const pending = useRef(null);
    const owner = store.state.me?.role === "owner";
    const modelState = store.state.guard?.model?.state;
    const modelDetail = store.state.guard?.model?.detail;
    const serverExtensions = store.state.server?.extensions?.join("\n");
    const selected = selectedFile || selectedGallery;

    const load = async () => {
        pending.current?.abort();
        const request = new AbortController();

        pending.current = request;

        try {
            const answer = await api("extensions", undefined, { signal: request.signal });
            // The owner's switch for each app. Another person, or an older server, has none.
            const found = owner
                ? await api("apps", undefined, { signal: request.signal }).catch(() => null)
                : null;

            if (!request.signal.aborted) {
                setData(answer);
                setApps(found?.apps ?? []);
                setError(null);
            }
        } catch (failure) {
            if (!request.signal.aborted) {
                setError(
                    failure.status === 404
                        ? "Restart the server to manage extensions here."
                        : failure.message,
                );
            }
        }
    };

    useEffect(() => {
        load();

        return () => pending.current?.abort();
    }, [modelState, modelDetail, serverExtensions, galleryInstalled]);
    useEffect(() => {
        const resize = () => setWide(split.matches);

        split.addEventListener("change", resize);

        return () => split.removeEventListener("change", resize);
    }, []);

    useLayoutEffect(() => {
        groups.current.scrollTop = 0;
    }, [query, filter]);

    useLayoutEffect(() => {
        if (selected) {
            detail.current.scrollTop = 0;
            detail.current.focus({ preventScroll: true });
        }
    }, [selected]);

    useLayoutEffect(() => {
        const from = position.from;

        if (!selected && from && data) {
            const button = groups.current.querySelector(from.selector);

            groups.current.scrollTop = from.top;
            (button ?? search.current).focus({ preventScroll: true });
            delete position.from;
        }
    }, [selected, data]);

    useEffect(() => {
        const sheet = root.current.closest(".sheet");

        const shortcut = (event) => {
            // A phone detail has its own Back step. Escape inside a confirmation belongs to that question.
            if (
                selected &&
                !wide &&
                event.key === "Escape" &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !event.defaultPrevented &&
                !sheet.querySelector(':is([role="alertdialog"], .ext-dialog):not([inert] *)')
            ) {
                event.preventDefault();
                event.stopPropagation();
                onBack();

                return;
            }

            if (
                event.key === "/" &&
                !event.altKey &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.isComposing &&
                !event.defaultPrevented &&
                (!selected || wide) &&
                !event.target.closest(
                    "input, textarea, select, [contenteditable], [role=alertdialog], .ext-dialog",
                )
            ) {
                event.preventDefault();
                event.stopPropagation();
                search.current.focus();
            }
        };

        sheet.addEventListener("keydown", shortcut);

        return () => sheet.removeEventListener("keydown", shortcut);
    }, [selected, wide]);

    const rows = libraryRows(data?.modules ?? [], galleryInstalled, galleryEntries);
    const visible = rows.filter((row) => matchesRow(row, query, filter));
    const row = selectedFile
        ? rows.find((row) => row.file === selectedFile)
        : selectedGallery
          ? rows.find((row) => row.installed?.name === selectedGallery)
          : wide && visible[0];
    const themesFor = (query, filter) => (filter === "All" && getThemes?.(query)) || [];
    const themes = themesFor(query, filter);
    const theme =
        selectedGallery ??
        (wide && !selectedFile && !row ? themes.find((each) => !each.own)?.name : null);
    const item = row?.installed ?? galleryInstalled?.find((each) => each.name === theme);
    const changed = () => Promise.all([load(), item && onChanged?.()]);
    const gone = Boolean(selected && data && !row && !item);

    useLayoutEffect(() => {
        if (gone && focusLost()) {
            detail.current.focus({ preventScroll: true });
        }
    }, [gone]);

    function changeList(nextQuery, nextFilter) {
        if (nextQuery === query && nextFilter === filter) {
            return;
        }

        setQuery(nextQuery);
        setFilter(nextFilter);

        // Only a list edit dismisses a hidden selection. A toggle keeps its own result in view.
        if (wide && selected) {
            const stillVisible = row
                ? matchesRow(row, nextQuery, nextFilter)
                : themesFor(nextQuery, nextFilter).some((each) => each.name === selectedGallery);

            if (!stillVisible) {
                delete position.from;
                onBack();
            } else if (position.from) {
                Object.assign(position.from, { query: nextQuery, filter: nextFilter, top: 0 });
            }
        }
    }

    function remember(selector) {
        position.from = { query, filter, selector, top: groups.current.scrollTop };
    }

    const select = (row) => {
        remember(`[data-file="${CSS.escape(row.file)}"]`);
        onSelect(row.file);
    };

    const activeDetail = row?.file ?? item?.id ?? selectedGallery ?? null;
    const prevDetail = useRef(activeDetail);
    const detailAnim = useRef(null);

    useLayoutEffect(() => {
        const previous = prevDetail.current;

        prevDetail.current = activeDetail;

        if (!wide || !activeDetail || previous === null || previous === activeDetail) {
            return;
        }

        detailAnim.current?.cancel();
        detailAnim.current = null;

        if (motionLevel() === "reduced" || typeof detail.current?.animate !== "function") {
            return;
        }

        detailAnim.current = detail.current.animate(
            [
                { opacity: 0.72, transform: "translateY(4px)" },
                { opacity: 1, transform: "none" },
            ],
            { duration: 150, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        );
    }, [activeDetail, wide]);
    useEffect(() => () => detailAnim.current?.cancel(), []);

    const management =
        row?.module &&
        html`<${ModuleInspector}
        module=${row.module}
        data=${data}
        installed=${item ?? (galleryInstalled ? null : undefined)}
        galleryManaged=${Boolean(item && renderGalleryDetail)}
        onChanged=${changed}
    />`;

    const step = (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) {
            return;
        }

        const fromSearch = event.target === search.current;
        const buttons = [...groups.current.querySelectorAll(".library-row")];
        const at = buttons.indexOf(event.target);

        if (at < 0 && !(fromSearch && event.key === "ArrowDown")) {
            return;
        }

        const index = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 }[
            event.key
        ];

        if (index !== undefined && buttons.length) {
            event.preventDefault();
            buttons[Math.max(0, Math.min(buttons.length - 1, index))].focus();
        }
    };

    const sheet = store.state.sheet;
    const listed = (plain) =>
        directory(
            "extensions",
            visible.map((entry) => ({
                id: entry.file,
                label: entry.title,
                group: entry.group,
                detail: entry.state,
                current: entry.file === row?.file,
                visit: () => select(entry),
            })),
            plain,
            {
                instance: sheet,
                current: () =>
                    store.state.sheet === sheet && !store.state.auth && !store.state.launcher,
                close: closeSheet,
            },
        );

    return html`<div ref=${root} class=${`extension-library ${selected ? "has-selection" : ""}`}>
        <div class="library-list" onKeyDown=${step}>
            <div class="library-tools">
                <label class="library-search">
                    <${Icon} name="search" size=${16} />
                    <input
                        ref=${search}
                        type="search"
                        value=${query}
                        placeholder="Find an extension…"
                        aria-label="Search installed extensions and themes"
                        onInput=${(event) => changeList(event.currentTarget.value, filter)}
                    />
                    ${query === "" && html`<kbd aria-hidden="true">/</kbd>`}
                </label>
                <div class="library-filters" role="group" aria-label="Extension state">
                    ${["All", "On", "Off"].map(
                        (value) => html`<button
                        key=${value}
                        aria-pressed=${value === filter}
                        onClick=${() => changeList(query, value)}
                    >${value}</button>`,
                    )}
                </div>
            </div>
            <div ref=${groups} class="library-groups">
                <${SafeMode} />
                <${KnotStore} />
                ${error && html`<div class="error-box small">${error} <button class="link" onClick=${load}>Retry</button></div>`}
                ${!data && !error && html`<${Loader} label="Loading extensions" />`}
                ${listed(
                    groupOrder.map((group) => {
                        const members = visible.filter((each) => each.group === group);

                        return (
                            members.length > 0 &&
                            html`<section key=${group} class="library-group">
                        <h3>${group}</h3>
                        ${members.map(
                            (each) => html`<${LibraryRow}
                            key=${each.file}
                            row=${each}
                            current=${(wide || selected) && each.file === row?.file}
                            select=${select}
                        />`,
                        )}
                    </section>`
                        );
                    }),
                )}
                ${
                    themes.length > 0 &&
                    renderThemes(themes, theme, (name) => {
                        remember(`[data-theme-name="${CSS.escape(name)}"]`);
                        onSelectGallery(name);
                    })
                }
                ${data && !visible.length && !themes.length && html`<p class="library-empty">No installed extensions match.</p>`}
                ${galleryProblem}
                ${
                    owner &&
                    data?.dropIns &&
                    html`<details class="library-guide">
                    <summary>Add your own extension</summary>
                    ${
                        canCustomize() &&
                        html`<button class="button" onClick=${() => attempt(() => startCustomizing())}>
                            <${Icon} name="sparkle" size=${14} /> Make one with Pi
                        </button>`
                    }
                    <p>Or put a <code>.ts</code> module in <code>${shortPath(data.dropIns, store.state.server?.home)}</code>. It stays off until you enable it.</p>
                    <a
                        class="link"
                        href=${GUIDE}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        Extension guide <${Icon} name="external" size=${13} />
                    </a>
                </details>`
                }
            </div>
        </div>
        <section
            class="library-detail"
            ref=${detail}
            tabindex="-1"
            aria-label=${row?.title ?? item?.title ?? "Extension details"}
        >
            ${
                selected &&
                html`<div class="library-detail-head">
                    <button class="library-back" onClick=${onBack}>
                        <${Icon} name="back" size=${16} /> Back to Installed
                    </button>
                    <button
                        type="button"
                        class="icon-button library-close"
                        aria-label="Close"
                        onClick=${closeSheet}
                    >
                        <${Icon} name="close" />
                    </button>
                </div>`
            }
            ${row || item ? html`<div class="library-crumb">Installed <span>/</span> ${row?.group ?? "Themes"}</div>` : null}
            ${
                item && renderGalleryDetail
                    ? renderGalleryDetail(item, row?.module, management)
                    : management ||
                      html`<p class="library-empty">${selected && data ? "This extension is no longer listed." : "Choose an extension to see its details."}</p>`
            }
            ${
                owner &&
                row &&
                apps
                    .filter((each) => each.members.includes(row.file))
                    .map(
                        (each) =>
                            html`<${AppUpdates} key=${each.key} app=${each} onChanged=${load} />`,
                    )
            }
        </section>
    </div>`;
}
