// The extension gallery's entry sheet: one drop-in or theme from the index or installed, with what it declares and
// reaches, its files, a review by Pi, and turning it on (`TurnOnDialog`); a theme's palette and its changes. The hub
// (gallery.js) shows it embedded for an installed module.
//
// Everything the index says is untrusted: it shows as text only, and links go only to addresses the server built.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    api,
    attempt,
    closeSheet,
    navigate,
    notify,
    openSheet,
    store,
    uid,
} from "../store.js";
import { featureOn } from "../store-state.js";
import { BASE_LOOK, chooseLook, prefs, setPrefs } from "../theme.js";
import { formatBytes, html, Icon, Loader, Sheet, timeAgo, usePresence } from "../ui.js";
import {
    ACCESS_WORDS,
    declared,
    foundFor,
    galleryApi,
    GROUPS,
    HEX,
    isTheme,
    liveStatus,
    modeWords,
    openGallerySheet,
    Out,
    paletteOf,
    plural,
    reachRows,
    revocation,
    RISK,
    sentence,
    short,
    Status,
    statusWhy,
    THEME_DOTS,
    THEME_RISK,
    ThemeDesk,
    Tile,
    useListing,
} from "./gallery-data.js";

/** What a module declares, group by group: "nothing" for an empty one. */
function Declares({ declares }) {
    return html`<dl class="pi-facts gallery-declares">
        ${GROUPS.map(
            ([key, label]) => html`<div key=${key}>
                <dt>${label}</dt>
                ${
                    declared(declares, key).length > 0
                        ? html`<dd class="mono">${declared(declares, key).join(", ")}</dd>`
                        : html`<dd class="muted">nothing</dd>`
                }
            </div>`,
        )}
        <div>
            <dt>Browser module</dt>
            ${
                declares.client === null
                    ? html`<dd class="muted">nothing</dd>`
                    : html`<dd>for ${ACCESS_WORDS[declares.client] ?? declares.client}</dd>`
            }
        </div>
        <div>
            <dt>Widest access</dt>
            <dd>${ACCESS_WORDS[declares.access] ?? declares.access}</dd>
        </div>
    </dl>`;
}

/**
 * Ask Pi to review an installed extension: a new session in the drop-in folder, in plan mode, with the review prompt.
 * Pi reads code that may hold instructions to it: without plan mode, which blocks its edits and commands that change
 * things, the review is not sent.
 */
async function askForReview(name) {
    if (!featureOn("plan")) {
        throw new Error(
            "The review runs in plan mode, which is off: turn Plan mode on in Extensions first.",
        );
    }

    const { cwd, prompt } = await galleryApi(`review/${encodeURIComponent(name)}`);
    const { id } = await actions.createSession(cwd);

    try {
        await api(`c/${id}/plan`, { on: true });
    } catch (error) {
        navigate(id);

        throw new Error(
            `Plan mode did not turn on (${error.message}), so the review was not sent.`,
        );
    }

    await api(`c/${id}/submit`, { text: prompt, requestId: uid() });
    closeSheet();
    navigate(id);
    notify("info", "Reviewing in plan mode (read-only).");
}

/** Turn an installed extension on (once the owner said they trust it, in its entry) or off. */
async function setEnabled(installed, enabled) {
    // The server tells every tab who turned it on or off, this one too.
    await api(`extensions/${encodeURIComponent(installed.file)}`, { enabled });

    return true;
}

/** Embedded detail is content, not a second dialog inside the hub. */
function EntryFrame({ embedded, title, children }) {
    return embedded
        ? html`<div class="gallery-entry-content">${children}</div>`
        : html`<${Sheet}
              title=${title}
              onClose=${closeSheet}
              wide=${true}
              className="gallery extension-detail-sheet"
          >
              ${children}
          <//>`;
}

/** A newer version waits: one calm line, and the review that shows what it changes. */
const UpdateCallout = ({ installed, name, busy }) =>
    installed?.update &&
    html`<div class="ext-callout">
        <span class="grow">Version ${installed.update.version} is available.</span>
        <button
            class="button small primary"
            disabled=${busy}
            onClick=${() => openGallerySheet("gallery-update", name)}
        >
            Review update
        </button>
    </div>`;

/** Files that are not as installed: edited since, or gone. */
const Changed = ({ installed }) =>
    installed?.changed.length > 0 &&
    html`<div class="gallery-warn small">
        Not as installed (edited since, or gone): <span class="mono">${installed.changed.join(", ")}</span>
    </div>`;

/** Removing it, kept apart at the end and quiet, with what it does. */
const Remove = ({ label, text, busy, onClick }) =>
    html`<div class="ext-remove">
        <button
            class="button small ghost"
            aria-disabled=${busy ? "true" : undefined}
            onClick=${() => !busy && onClick()}
        >
            ${label}
        </button>
        ${text && html`<span class="muted small">${text}</span>`}
    </div>`;

/** The files the index pins, with their sizes. */
const Files = ({ files }) =>
    files &&
    html`<div class="group">
        <div class="group-title">Files</div>
        <div class="sheet-list gallery-files">
            ${files.map(
                (file) => html`<div class="gallery-file" key=${file.name}>
                    <span class="mono">${file.name}</span>
                    <span class="muted small">${formatBytes(file.size)}</span>
                </div>`,
            )}
        </div>
    </div>`;

/** The facts both kinds of entry show: who made it, its version, where its files are, what it needs, and when. */
function EntryFacts({ entry, installed, needs }) {
    const version = installed?.version ?? entry.version;
    const repo = installed?.repo ?? entry.source.repo;
    const commit = installed?.commit ?? entry.source.commit;

    return html`<dl class="pi-facts">
        ${
            entry &&
            html`<div>
                <dt>Author</dt>
                <dd>
                    ${entry.author.name}
                    ${
                        entry.author.github &&
                        html` · <${Out} href=${`https://github.com/${entry.author.github}`}>@${entry.author.github}<//>`
                    }
                </dd>
            </div>`
        }
        <div>
            <dt>Version</dt>
            <dd>
                ${version}${installed?.update ? html`<span class="warn"> · ${installed.update.version} available</span>` : ""}
            </dd>
        </div>
        <div>
            <dt>Source</dt>
            <dd class="mono">
                <${Out} href=${installed?.sourceUrl ?? entry.sourceUrl}>${repo} @ ${short(commit)}<//>
            </dd>
        </div>
        ${
            entry &&
            html`<div>
                <dt>Needs</dt>
                <dd>${needs}</dd>
            </div>`
        }
        ${
            installed &&
            html`<div>
                <dt>Installed</dt>
                <dd>
                    ${timeAgo(installed.installedAt)}${installed.unlisted ? ` · ${installed.unlisted}` : ""}
                </dd>
            </div>`
        }
    </dl>`;
}

function ReachSection({ declares, found, problem, edited = false }) {
    const rows = reachRows(declares, found);
    const missing = found?.scanned
        ? ["network", "keys", "programs", "files"].filter((key) => found.scanned[key].length === 0)
        : [];

    return html`<section class="ext-block">
        <h4 class="ext-label">What it can reach</h4>
        ${
            edited &&
            html`<p class="ext-why warn">
                Its files were edited since it was installed: this is what the pinned version reaches, not what runs here. Read its source.
            </p>`
        }
        <ul class="ext-reach">
            ${rows.map(
                (row) => html`<li key=${row.key}>
                    <${Icon} name=${row.glyph} size=${14} />
                    <span class="ext-reach-text">${row.text}</span>
                    <span class="ext-reach-from">${row.from}</span>
                </li>`,
            )}
            <li class="always">
                <${Icon} name="shield" size=${14} />
                <span class="ext-reach-text">${RISK}</span>
                <span class="ext-reach-from">Always</span>
            </li>
        </ul>
        ${
            missing.length > 0 &&
            html`<p class="ext-quiet">
                No ${sentence(missing)} references found. Static scan only — code can still reach more.
            </p>`
        }
        ${
            !found &&
            html`<p class="ext-quiet">${problem ?? "Code not scanned yet for this version."}</p>`
        }
    </section>`;
}

function AddsSection({ declares: d }) {
    const readOnly = d.readOnlyTools ?? [];
    const tools = [...new Set([...(d.tools ?? []), ...readOnly])];
    const commands = (d.commands ?? []).map((each) => {
        const [scope, name] = each.split(" ");

        return [`/${name}`, scope === "global" ? "owner" : "who can steer"];
    });
    const app = [
        d.client !== null && "pages and buttons",
        (d.routes ?? []).length > 0 && plural(d.routes.length, "server route"),
    ].filter(Boolean);

    if (tools.length + commands.length + app.length === 0) {
        return html`<section class="ext-block">
            <h4 class="ext-label">What it adds</h4>
            <p class="ext-quiet">No tools, commands, or pages.</p>
        </section>`;
    }

    return html`<section class="ext-block">
        <h4 class="ext-label">What it adds</h4>
        ${
            tools.length > 0 &&
            html`<div class="ext-codes">
                ${tools.map(
                    (tool) => html`<code key=${tool}>
                        ${tool}${readOnly.includes(tool) && html`<span>reads only</span>`}
                    </code>`,
                )}
            </div>`
        }
        ${
            commands.length > 0 &&
            html`<div class="ext-codes">
                ${commands.map(([name, who]) => html`<code key=${name}>${name}<span>${who}</span></code>`)}
            </div>`
        }
        ${
            app.length > 0 &&
            html`<p class="ext-quiet">
                <${Icon} name="tiles" size=${13} />
                ${`${sentence(app).charAt(0).toUpperCase()}${sentence(app).slice(1)} in the app, for ${ACCESS_WORDS[d.access] ?? d.access}`}
            </p>`
        }
    </section>`;
}

function TurnOnDialog({
    name,
    pin,
    title,
    declares,
    found,
    installed,
    busy,
    leaving,
    onCancel,
    onOff,
    onOn,
}) {
    const [browser, setBrowser] = useState(null);
    const [problem, setProblem] = useState(null);
    const reviewing = pin !== undefined && !browser;

    useEffect(() => {
        if (pin === undefined) {
            return;
        }

        const stop = new AbortController();

        galleryApi(`source/${encodeURIComponent(name)}`, undefined, { signal: stop.signal }).then(
            (source) => {
                if (stop.signal.aborted) {
                    return;
                }

                if (pin !== (installed ? source.commit : source.pin)) {
                    setProblem("The version changed. Open it again to review it.");
                } else {
                    setBrowser(source.browser ?? []);
                }
            },
            (error) => !stop.signal.aborted && setProblem(error.message),
        );

        return () => stop.abort();
    }, [name, pin, installed]);

    const box = useRef(null);
    const rows = reachRows(declares, found);
    // While it installs or turns on, the question stays: closing it would hide code about to run.
    const cancel = () => !busy && !leaving && onCancel();

    useEffect(() => {
        if (leaving) {
            return undefined;
        }

        const opener = document.activeElement;

        // On a short screen Cancel sits below the question: keep the question in sight.
        box.current?.querySelector("[data-cancel]")?.focus({ preventScroll: true });
        box.current?.scrollTo(0, 0);

        return () => {
            const active = document.activeElement;

            if (
                opener?.isConnected &&
                (active === document.body || active === null || box.current?.contains(active))
            ) {
                opener.focus({ preventScroll: true });
            }
        };
    }, [leaving]);

    const onKeyDown = (event) => {
        if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            event.stopPropagation();
            cancel();

            return;
        }

        if (event.key === "Tab") {
            const stops = [...box.current.querySelectorAll("button:not(:disabled)")];
            const at = stops.indexOf(document.activeElement);
            const next = event.shiftKey
                ? at <= 0
                    ? stops.at(-1)
                    : stops[at - 1]
                : at === stops.length - 1
                  ? stops[0]
                  : stops[at + 1];

            event.preventDefault();
            event.stopPropagation();
            next?.focus();
        }
    };

    return html`<div
        class=${`ext-dialog-scrim ${leaving ? "leaving" : ""}`}
        inert=${leaving}
        onMouseDown=${(event) => event.target === event.currentTarget && cancel()}
    >
        <div
            class="ext-dialog"
            data-state=${leaving ? "closing" : undefined}
            role="dialog"
            aria-modal="true"
            aria-labelledby="ext-dialog-title"
            ref=${box}
            onKeyDown=${onKeyDown}
        >
            <h3 id="ext-dialog-title">${installed ? "Turn on" : "Install and turn on"} ${title}?</h3>
            <p>${RISK}</p>
            ${problem && html`<p role="alert" class="ext-why warn">${problem}</p>`}
            ${reviewing && !problem && html`<p role="status">Checking the browser files…</p>`}
            ${browser?.length > 0 && html`<p>${browser.join(" ")}</p>`}
            ${
                installed?.changed.length > 0 &&
                html`<p class="ext-why warn">
                    Its files were edited since it was installed: this is what the pinned version reaches, not what runs here.
                </p>`
            }
            ${
                rows.length > 0
                    ? html`<ul class="ext-reach compact">
                          ${rows.map(
                              (row) => html`<li key=${row.key}>
                                  <${Icon} name=${row.glyph} size=${14} />
                                  <span class="ext-reach-text">${row.text}</span>
                              </li>`,
                          )}
                      </ul>
                      <p class="ext-quiet">
                          ${
                              found
                                  ? "The scan reads text, so the code can still reach more."
                                  : "Its code is not scanned yet: this is only what it declares. Read it with View source first."
                          }
                      </p>`
                    : found
                      ? html`<p class="ext-quiet">
                            Static scan found no network, key, program, or file access, and no hooks declared. Code can still reach more.
                        </p>`
                      : html`<p class="ext-quiet">Its code is not read yet: read it with View source first.</p>`
            }
            <div class="ext-dialog-actions">
                <button class="button small" data-cancel disabled=${busy} onClick=${cancel}>Cancel</button>
                ${
                    !installed &&
                    html`<button class="button small" disabled=${busy} onClick=${onOff}>
                        Install turned off
                    </button>`
                }
                <button
                    class="button small primary"
                    aria-disabled=${busy || reviewing ? "true" : undefined}
                    onClick=${() => !busy && !reviewing && onOn()}
                >
                    ${busy ? (installed ? "Turning on…" : "Installing…") : installed ? "Turn on" : "Install and turn on"}
                </button>
            </div>
        </div>
    </div>`;
}

function EntryHead({ name, title, entry, installed, theme, size }) {
    const meta = [
        entry?.author?.name ?? (installed?.unlisted ? "not in the index" : null),
        `v${installed?.version ?? entry?.version}`,
        entry && plural(entry.files.length, "file"),
        size > 0 && formatBytes(size),
        theme && "theme",
    ].filter(Boolean);

    return html`<header class="ext-detail-head">
        <${Tile} name=${name} title=${title} icon=${theme ? "palette" : null} large=${true} />
        <div class="ext-detail-name">
            <h3 class="pi-title">${title}</h3>
            <div class="ext-detail-by">${meta.join(" · ")}</div>
        </div>
    </header>`;
}

export function GalleryEntrySheet({
    name,
    listing,
    reach = null,
    reachProblem = null,
    module = null,
    management = null,
    embedded = false,
}) {
    const { data, problem, load } = useListing(listing);
    const [busy, setBusy] = useState(false);
    // Set at once, not at the next render: a second tap in the same moment must not run it twice.
    const going = useRef(false);
    const [asking, setAsking] = useState(false);
    const [askingShown, askingLeaving] = usePresence(asking ? true : null, 150);
    const entry = data?.entries.find((each) => each.name === name) ?? null;
    const installed =
        entry?.installed ?? data?.installed.find((each) => each.name === name) ?? null;

    const run = (work, reload = true) => {
        if (going.current) {
            return;
        }

        const from = document.activeElement;

        going.current = true;
        setBusy(true);
        attempt(work).finally(() => {
            going.current = false;
            setBusy(false);

            if (reload) {
                load();
            }

            requestAnimationFrame(() => {
                if (from?.isConnected && document.activeElement === document.body) {
                    from.focus({ preventScroll: true });
                }
            });
        });
    };

    if (!entry && !installed) {
        return html`<${EntryFrame} title="Extension" embedded=${embedded}>
            ${problem && html`<div class="error-box small">${problem}</div>`}
            ${
                data === null
                    ? !problem && html`<${Loader} label="Reading the index" />`
                    : html`<p class="muted">The index does not list ${name}, and it is not installed.</p>`
            }
        <//>`;
    }

    const found = foundFor(reach, entry, installed);

    if (isTheme(entry ?? installed)) {
        return html`<${ThemeEntry}
            name=${name}
            entry=${entry}
            installed=${installed}
            palette=${paletteOf(entry ?? installed, found)}
            problem=${problem}
            busy=${busy}
            run=${run}
            embedded=${embedded}
        />`;
    }

    const title = installed?.title ?? entry.title;
    const declares = installed?.declares ?? entry.declares;
    const files =
        entry && (!installed || entry.source.commit === installed.commit) ? entry.files : null;
    const offeredRevoked = !installed && entry ? revocation(entry, entry.source.commit) : undefined;
    const on = installed?.enabled && installed.revoked === null;
    const status = installed ? liveStatus(installed, module, "installed") : null;
    // The revocation banner above says why already.
    const why = installed ? statusWhy({ ...installed, revoked: null }, module) : null;

    // Bound to the manifest the owner saw (`pin`): when the index changed since, the server refuses with 409, and the
    // entry is read again (run's reload) for the owner to look at once more.
    const install = (andOn) =>
        run(async () => {
            const result = await galleryApi(`install/${encodeURIComponent(name)}`, {
                pin: entry.pin,
            });

            if (andOn) {
                await setEnabled(result, true);
            }

            setAsking(false);
        });

    const toggle = (enabled) =>
        run(async () => {
            await setEnabled(installed, enabled);
            setAsking(false);
        });

    const uninstall = () => {
        if (
            confirm(
                `Remove ${title}?\n\n${installed.enabled ? "It is turned off first, then its" : "Its"} files are deleted from the extensions folder.`,
            )
        ) {
            run(() => galleryApi(`uninstall/${encodeURIComponent(name)}`, {}));
        }
    };

    const source = html`<button
        class="button small"
        disabled=${busy}
        onClick=${() => openGallerySheet("gallery-source", name)}
    >
        View source
    </button>`;
    const askPi = html`<button class="button small" disabled=${busy} onClick=${() => run(() => askForReview(name), false)}>
        <${Icon} name="sparkle" size=${14} /> Ask Pi to review
    </button>`;
    const revoked = installed?.revoked ?? offeredRevoked;

    return html`<${EntryFrame} title=${title} embedded=${embedded}>
        ${problem && html`<div class="error-box small">${problem}</div>`}
        ${
            revoked !== null &&
            revoked !== undefined &&
            html`<div class="error-box gallery-revoked" role="alert">
                <strong>The gallery revoked this version.</strong> Its reason: ${revoked}
                ${
                    installed?.enabled &&
                    html`<div class="sheet-actions">
                        <button class="button small primary" disabled=${busy} onClick=${() => toggle(false)}>
                            Turn it off
                        </button>
                    </div>`
                }
            </div>`
        }
        <${EntryHead} name=${name} title=${title} entry=${entry} installed=${installed} />
        ${entry?.description && html`<p class="gallery-description">${entry.description}</p>`}
        <${UpdateCallout} installed=${installed} name=${name} busy=${busy} />
        ${
            status &&
            html`<div class="ext-standing">
                <${Status} status=${status} />
                ${on && html`<span class="muted small">Runs in every session.</span>`}
            </div>`
        }
        ${why && html`<div class=${`ext-why ${why.kind} small`}>${why.text}</div>`}
        <div class="ext-actions">
            ${
                !installed
                    ? html`<button
                              class="button small primary"
                              disabled=${busy || offeredRevoked !== undefined}
                              onClick=${() => setAsking(true)}
                          >
                              Install and turn on
                          </button>
                          <button
                              class="button small"
                              disabled=${busy || offeredRevoked !== undefined}
                              onClick=${() => install(false)}
                          >
                              Install turned off
                          </button>
                          ${source}`
                    : on
                      ? html`<button class="button small" disabled=${busy} onClick=${() => toggle(false)}>
                                Turn off
                            </button>
                            ${
                                !management &&
                                html`<button
                                class="button small"
                                disabled=${busy}
                                onClick=${() =>
                                    run(() =>
                                        api(
                                            `extensions/${encodeURIComponent(installed.file)}/reload`,
                                            {},
                                        ),
                                    )}
                            >
                                <${Icon} name="reload" size=${14} /> Reload
                            </button>`
                            }
                            ${source} ${askPi}`
                      : html`${
                            installed.revoked === null &&
                            html`<button class="button small primary" disabled=${busy} onClick=${() => setAsking(true)}>
                                Turn on
                            </button>`
                        }
                        ${source} ${askPi}`
            }
        </div>
        ${management}
        <${Changed} installed=${installed} />
        <${ReachSection}
            declares=${declares}
            found=${found}
            problem=${reachProblem}
            edited=${installed?.changed.length > 0}
        />
        <${AddsSection} declares=${declares} />
        ${
            entry?.tags.length > 0 &&
            html`<p class="ext-tags">${entry.tags.map((tag) => html`<span key=${tag}>#${tag}</span>`)}</p>`
        }
        <details class="gallery-technical">
            <summary>Technical details</summary>
            <${EntryFacts}
                entry=${entry}
                installed=${installed}
                needs=${entry && `Pi Pocket ${entry.minPocket} or newer · extension API ${entry.pocketApi}`}
            />
            <${Files} files=${files} />
            <div class="group">
                <div class="group-title">Everything it declares</div>
                <${Declares} declares=${declares} />
            </div>
        </details>
        ${installed && html`<${Remove} label="Uninstall" busy=${busy} onClick=${uninstall} />`}
        ${
            askingShown &&
            html`<${TurnOnDialog}
                key=${installed?.commit ?? entry.pin}
                name=${name}
                pin=${
                    declares.client || files?.some((file) => /\.(?:m?js|wasm)$/i.test(file.name))
                        ? (installed?.commit ?? entry.pin)
                        : undefined
                }
                title=${title}
                declares=${declares}
                found=${found}
                installed=${installed}
                busy=${busy}
                leaving=${askingLeaving}
                onCancel=${() => setAsking(false)}
                onOff=${() => install(false)}
                onOn=${() => (installed ? toggle(true) : install(true))}
            />`
        }
    <//>`;
}

function themeChanges(files, palette) {
    const names = (files ?? []).map((file) => file.name);
    const fonts = [
        ...new Set(
            names
                .filter((file) => /\.(woff2?|ttf|otf)$/i.test(file))
                .map((file) =>
                    file
                        .split("/")
                        .pop()
                        .replace(/\.(woff2?|ttf|otf)$/i, "")
                        .replace(/[-_](Roman|Italic|Regular|Bold|Variable|VF).*$/i, "")
                        .replace(/([a-z])([A-Z0-9])/g, "$1 $2"),
                ),
        ),
    ];
    const images = names.filter((file) => /\.(png|jpe?g|webp|avif|gif|svg)$/i.test(file));

    return [
        ["swatch", palette ? `Colors, ${modeWords(palette)}` : "Its own colors"],
        names.some((file) => file.endsWith("layout.css")) && ["tiles", "Custom app layout"],
        fonts.length > 0 && [
            "file",
            `Its own ${fonts.length === 1 ? "font" : "fonts"}: ${sentence(fonts)}`,
        ],
        images.length > 0 && ["artifact", plural(images.length, "image")],
    ].filter(Boolean);
}

const Swatches = ({ colors }) =>
    html`<div class="ext-swatches">
        ${["background", "foreground", "accent", ...THEME_DOTS]
            .filter((key) => HEX.test(colors[key] ?? ""))
            .map(
                (key) =>
                    html`<i key=${key} style=${`background:${colors[key]}`} title=${`${key} ${colors[key]}`}></i>`,
            )}
        <span class="mono">
            ${[
                ["background", "background"],
                ["foreground", "text"],
                ["accent", "accent"],
            ]
                .filter(([key]) => HEX.test(colors[key] ?? ""))
                .map(([key, label]) => `${label} ${colors[key]}`)
                .join(" · ")}
        </span>
    </div>`;

function ThemeEntry({ name, entry, installed, palette, problem, busy, run, embedded }) {
    const title = installed?.title ?? entry.title;
    const files =
        entry && (!installed || entry.source.commit === installed.commit) ? entry.files : null;
    const offeredRevoked = !installed && entry ? revocation(entry, entry.source.commit) : undefined;
    const usable = store.state.themeList?.some((each) => each.id === name && each.usable);
    const inUse = (prefs().look ?? BASE_LOOK) === name;
    const size = (entry?.files ?? []).reduce((sum, file) => sum + file.size, 0);

    const install = () =>
        run(() => galleryApi(`install/${encodeURIComponent(name)}`, { pin: entry.pin }));

    const uninstall = () => {
        if (
            confirm(
                `Remove the theme ${title}?\n\nIts folder moves to themes/.removed/ in the data folder. Browsers that use it go back to Pocket.`,
            )
        ) {
            run(async () => {
                await galleryApi(`uninstall/${encodeURIComponent(name)}`, {});

                if (prefs().look === name) {
                    setPrefs({ look: BASE_LOOK });
                }
            });
        }
    };

    return html`<${EntryFrame} title=${title} embedded=${embedded}>
        ${problem && html`<div class="error-box small">${problem}</div>`}
        ${
            (installed?.revoked ?? offeredRevoked) &&
            html`<div class="error-box gallery-revoked" role="alert">
                <strong>The gallery revoked this version.</strong> Its reason: ${installed?.revoked ?? offeredRevoked}
            </div>`
        }
        <${EntryHead}
            name=${name}
            title=${title}
            entry=${entry}
            installed=${installed}
            theme=${true}
            size=${size}
        />
        <div class=${`ext-preview ${palette?.colorsLight ? "pair" : ""}`}>
            <figure>
                <${ThemeDesk} colors=${palette?.colors ?? null} big=${true} />
                <figcaption>${palette ? (palette.colorsLight || palette.colors.mode !== "light" ? "Dark" : "Light") : "Colors not scanned yet"}</figcaption>
            </figure>
            ${
                palette?.colorsLight &&
                html`<figure>
                    <${ThemeDesk} colors=${palette.colorsLight} big=${true} />
                    <figcaption>Light</figcaption>
                </figure>`
            }
        </div>
        ${entry?.description && html`<p class="gallery-description">${entry.description}</p>`}
        <${UpdateCallout} installed=${installed} name=${name} busy=${busy} />
        <div class="ext-actions">
            ${
                !installed
                    ? html`<button
                          class="button small primary"
                          disabled=${busy || offeredRevoked !== undefined}
                          onClick=${install}
                      >
                          Install
                      </button>`
                    : html`<button
                              class="button small primary"
                              disabled=${!usable || inUse}
                              onClick=${(event) => chooseLook(name, event)}
                          >
                              ${inUse ? "In use in this browser" : "Use it in this browser"}
                          </button>
                          <button class="button small" onClick=${() => openSheet({ type: "appearance" })}>
                              Open Appearance
                          </button>`
            }
            <button
                class="button small"
                disabled=${busy}
                onClick=${() => openGallerySheet("gallery-source", name)}
            >
                View source
            </button>
        </div>
        <p class="ext-quiet">
            ${installed ? "Applies to this browser only." : "Adds to Appearance without applying it."}
        </p>
        ${
            installed?.problem &&
            html`<div class="gallery-warn small">Appearance does not offer it as it is: ${installed.problem}</div>`
        }
        <${Changed} installed=${installed} />
        <section class="ext-block">
            <h4 class="ext-label">What it changes</h4>
            <ul class="ext-reach">
                ${themeChanges(entry?.files, palette).map(
                    ([glyph, text]) => html`<li key=${glyph}>
                        <${Icon} name=${glyph} size=${14} />
                        <span class="ext-reach-text">${text}</span>
                        <span class="ext-reach-from">In its files</span>
                    </li>`,
                )}
                <li class="always">
                    <${Icon} name="shield" size=${14} />
                    <span class="ext-reach-text">${THEME_RISK}</span>
                    <span class="ext-reach-from">Always</span>
                </li>
            </ul>
        </section>
        ${
            palette &&
            html`<section class="ext-block">
                <h4 class="ext-label">Palette</h4>
                <${Swatches} colors=${palette.colors} />
                ${palette.colorsLight && html`<${Swatches} colors=${palette.colorsLight} />`}
            </section>`
        }
        ${
            entry?.tags.length > 0 &&
            html`<p class="ext-tags">${entry.tags.map((tag) => html`<span key=${tag}>#${tag}</span>`)}</p>`
        }
        <details class="gallery-technical">
            <summary>Technical details</summary>
            <${EntryFacts}
                entry=${entry}
                installed=${installed}
                needs=${entry && `Pi Pocket ${entry.minPocket} or newer · theme API ${entry.themeApi}`}
            />
            <${Files} files=${files} />
        </details>
        ${
            installed &&
            html`<${Remove}
                label="Remove"
                text="Moves to themes/.removed/."
                busy=${busy}
                onClick=${uninstall}
            />`
        }
    <//>`;
}
