// Artifacts and images, each in a viewer of its own; and sharing an artifact to anyone with a link.
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useArtifactBridge } from "../artifact-bridge.js";
import { browserModuleState, openExtPanel } from "../extension-ui.js";
import { api, attempt, closeSheet, notify, openSheet, store } from "../store.js";
import { modeOf, paletteOf, themeVars } from "../theme.js";
import {
    copyText,
    formatBytes,
    formatWhen,
    html,
    Icon,
    Loader,
    Sheet,
    SheetBack,
    SheetInfo,
    timeAgo,
} from "../ui.js";

/**
 * The app's theme for a Markdown artifact's page, in its address: in its sandbox, the page cannot see the app's look,
 * and would otherwise take the browser's light or dark (`src/server/http/artifacts.ts`).
 */
function themeQuery() {
    const palette = paletteOf();
    const vars = themeVars(palette);
    const hex = (name) => vars[name].replace(/^#/, "");

    return `?${new URLSearchParams({
        mode: modeOf(palette),
        bg: hex("--o-bg"),
        fg: hex("--o-fg"),
        text: hex("--o-fg-bright"),
        accent: hex("--o-accent"),
        code: hex("--o-bg-dark"),
    })}`;
}

/** Whether this person may delete an artifact: anyone who steers the session, as the server checks. */
const mayDelete = (me) => me?.role !== undefined && me.role !== "viewer";

/** Resolves true when it is gone. */
export function deleteArtifact(conversationId, artifact) {
    const count = artifact.versions.length;
    const what =
        count > 1 ? `“${artifact.title}” and all ${count} versions` : `“${artifact.title}”`;

    if (
        !confirm(
            `Delete ${what}? Its links and its cards in replies stop working. Pi's own messages that made it still hold the text Pi sent. This cannot be undone.`,
        )
    ) {
        return Promise.resolve(false);
    }

    return attempt(async () => {
        await api(`c/${conversationId}/artifacts/${encodeURIComponent(artifact.id)}`, undefined, {
            method: "DELETE",
        });
        notify("info", `Deleted ${artifact.title}.`);

        return true;
    }).then((done) => done === true);
}

export function ArtifactsSheet() {
    const { artifacts, conversation } = store.state.view;
    const canDelete = mayDelete(store.state.me);
    const items = [...artifacts].sort(
        (a, b) => (b.versions.at(-1)?.createdAt ?? 0) - (a.versions.at(-1)?.createdAt ?? 0),
    );

    return html`<${Sheet} title="Artifacts" onClose=${closeSheet} wide=${true}>
        ${
            items.length === 0 &&
            html`<p class="muted">
                No artifacts yet. Ask Pi to create a chart, demo, or page.
            </p>`
        }
        <div class="artifact-grid">
            ${items.map((artifact) =>
                [...artifact.versions].reverse().map(
                    (version) => html`<div class="artifact-tile">
                        <button
                            class="artifact-card"
                            onClick=${() => openSheet({ type: "viewer", id: artifact.id, version: version.version })}
                        >
                            <span class="artifact-cover" aria-hidden="true">
                                <${Icon} name="file" size=${28} />
                                <span>${artifact.type}</span>
                            </span>
                            <span class="artifact-info">
                                <span class="artifact-name">${artifact.title}</span>
                                <span class="muted small mono">${artifact.id}</span>
                                <span class="muted small mono">
                                    ${artifact.type} v${version.version} · ${formatBytes(version.size)} · ${timeAgo(version.createdAt)}
                                </span>
                            </span>
                        </button>
                        ${
                            canDelete &&
                            html`<button
                                class="icon-button artifact-delete"
                                title="Delete this artifact"
                                aria-label=${`Delete ${artifact.title}`}
                                onClick=${() => deleteArtifact(conversation.id, artifact)}
                            >
                                <${Icon} name="trash" size=${16} />
                            </button>`
                        }
                    </div>`,
                ),
            )}
        </div>
    <//>`;
}

/**
 * A full-screen viewer in place of a `Sheet`: like one, it takes the keys from what is behind it (the shared Tab loop
 * keeps them there, `aria-modal`), and Esc closes it, or goes back along a navigation trail.
 */
function useViewer() {
    const ref = useRef(null);
    const { type, navigationTrail, closing } = useContext(SheetInfo) ?? {};
    const back = useContext(SheetBack);

    useLayoutEffect(() => {
        const box = ref.current;
        // What took focus from behind while it showed (the message box of a session All artifacts opened).
        let displaced = null;
        const active = () =>
            store.state.sheet?.type === type && !store.state.launcher && !store.state.auth;

        // Focus that moves behind it comes back; a layer after it (the launcher, PiP, a notice) keeps its own.
        const keepFocus = () => {
            const target = document.activeElement;

            if (
                active() &&
                target &&
                box.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_PRECEDING
            ) {
                displaced = target;
                box.focus({ preventScroll: true });
            }
        };

        const escape = (event) => {
            if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                event.isComposing ||
                event.keyCode === 229 ||
                !active()
            ) {
                return;
            }

            event.preventDefault();
            (navigationTrail && back ? back : closeSheet)();
        };

        if (closing) {
            return;
        }

        if (active() && !box.contains(document.activeElement)) {
            box.focus({ preventScroll: true });
        }

        document.addEventListener("focusin", keepFocus);
        addEventListener("keydown", escape);

        return () => {
            document.removeEventListener("focusin", keepFocus);
            removeEventListener("keydown", escape);

            const now = document.activeElement;

            // Closed with nothing to go back to (`sheets.js`): the focus it held away goes back there.
            if (
                !store.state.sheet &&
                displaced?.isConnected &&
                (now === null || now === document.body || box.contains(now)) &&
                !(
                    matchMedia("(pointer: coarse)").matches &&
                    displaced.matches("input, textarea, [contenteditable]")
                )
            ) {
                displaced.focus({ preventScroll: true });
            }
        };
    }, [type, navigationTrail, closing, back]);

    return ref;
}

/**
 * Tab out of the page's frame, or past an empty one, lands here, at the viewer's end, not on the app behind it: it goes
 * round to the first control. The shared Tab loop's Shift+Tab from that control lands here too, and goes to the frame.
 */
function wrapFocus(event) {
    const stops = [
        ...event.currentTarget.parentElement.querySelectorAll("a[href], button, select, iframe"),
    ].filter((each) => !each.disabled && each.getClientRects().length > 0);

    (event.relatedTarget === stops[0] ? stops.at(-1) : stops[0])?.focus({ preventScroll: true });
}

export function ArtifactViewer({ id, version }) {
    const { view, me } = store.state;
    const viewer = useViewer();
    const artifact = view.artifacts.find((each) => each.id === id);
    const frame = useRef(null);

    // What its page may ask: a follow-up in the message box, and its own saved state (`artifact-bridge.js`). Only an HTML
    // page has the bridge: a Markdown or SVG page has no script of the app's to open the line.
    useArtifactBridge(frame, {
        artifact: id,
        source: `the artifact “${artifact?.title ?? id}”`,
        enabled: artifact?.type === "html",
    });
    const [shown, setShown] = useState(version ?? artifact?.versions.at(-1)?.version);
    const [nonce, setNonce] = useState(0);
    const latest = artifact?.versions.at(-1)?.version;
    const theme = artifact?.type === "markdown" ? themeQuery() : "";
    const src = `/a/${view.conversation.id}/${encodeURIComponent(id)}/${shown ?? "latest"}${theme}`;
    // A published page is out of the reach of an invite to one session, so only those who see every session publish.
    const shareable = me?.role !== "viewer" && me?.sessions === undefined && me?.role !== undefined;
    // The Design canvas (a built-in module) shows an HTML page with its versions, comments, and tweaks.
    const designable =
        artifact?.type === "html" && browserModuleState("design")?.status === "ready";
    // Not in the session, and listed as deleted: someone deleted it.
    const deleted = artifact === undefined && Object.hasOwn(view.artifactsEnded ?? {}, id);

    const remove = () =>
        deleteArtifact(view.conversation.id, artifact).then((done) => done && closeSheet());

    const openInDesign = () => {
        dispatchEvent(
            new CustomEvent("pocket:design-open", {
                detail: { artifact: id, version: shown === latest ? null : shown },
            }),
        );
        openExtPanel("design", "design");
    };

    return html`<div
        class="viewer"
        ref=${viewer}
        role="dialog"
        aria-modal="true"
        aria-label=${artifact?.title ?? id}
        tabindex="-1"
    >
        <header class="viewer-head">
            <div class="viewer-title">
                <strong>${artifact?.title ?? id}</strong>
                <span class="muted small">
                    ${artifact?.type ?? ""} · version ${shown}
                    ${latest && shown !== latest ? html` · <button class="link" onClick=${() => setShown(latest)}>latest is v${latest}</button>` : ""}
                </span>
            </div>
            ${
                artifact &&
                artifact.versions.length > 1 &&
                html`<select
                    aria-label="Version"
                    value=${shown}
                    onChange=${(event) => setShown(Number(event.currentTarget.value))}
                >
                    ${[...artifact.versions]
                        .reverse()
                        .map(
                            (each) => html`<option value=${each.version}>v${each.version}</option>`,
                        )}
                </select>`
            }
            <button class="icon-button" title="Reload" onClick=${() => setNonce(nonce + 1)}>
                ↻
            </button>
            <div class="viewer-actions">
                ${
                    designable &&
                    html`<button
                        class="button small"
                        title="Open it in the Design canvas"
                        onClick=${openInDesign}
                    >
                        Open in Design
                    </button>`
                }
                ${
                    artifact &&
                    me?.role !== undefined &&
                    html`<button
                        class="button small"
                        title=${shareable ? "Download or publish a link" : "Download this artifact"}
                        onClick=${() => openSheet({ type: "artifact-share", id, version: shown })}
                    >
                        Share
                    </button>`
                }
                <a class="button small" href=${src} target="_blank" rel="noopener">Open tab</a>
                ${
                    mayDelete(me) &&
                    artifact &&
                    html`<button
                        class="icon-button danger"
                        title="Delete this artifact"
                        aria-label="Delete this artifact"
                        onClick=${remove}
                    >
                        <${Icon} name="trash" />
                    </button>`
                }
            </div>
            <button class="icon-button viewer-close" onClick=${closeSheet} aria-label="Close">
                <${Icon} name="close" />
            </button>
        </header>
        ${
            deleted
                ? html`<p class="muted viewer-gone">This artifact was deleted.</p>`
                : html`<iframe
                      ref=${frame}
                      key=${`${src}#${nonce}`}
                      src=${src}
                      sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads"
                      allow="fullscreen; clipboard-write; accelerometer; gyroscope"
                      title=${artifact?.title ?? id}
                  ></iframe>`
        }
        <span class="viewer-wrap" tabindex="0" aria-hidden="true" onFocus=${wrapFocus}></span>
    </div>`;
}

/** How long a new share lasts: until it is ended, a day, a week, or a month. */
const SHARE_LIFE = [
    [0, "Until I end it"],
    [24, "A day"],
    [168, "A week"],
    [720, "A month"],
];

/** A share's full address: the server's public one when it has one, else the one this browser uses. */
const shareAddress = (base, share) =>
    `${(base ?? location.origin).replace(/\/$/, "")}${share.path}`;

/** One published page: what it shows, how long it has left, its address and a button to end it. */
function ShareRow({ share, base, fresh, canEnd, onRevoke }) {
    const copy = () =>
        copyText(shareAddress(base, share)).then(
            () => notify("info", "Link copied. Anyone with it can open the page."),
            () => notify("error", "Could not copy."),
        );

    return html`<div class=${`hook ${fresh ? "fresh" : ""}`}>
        <div class="hook-head">
            <strong class="grow">${share.title}</strong>
            <span class="muted small">
                ${share.type}${share.version === null ? " · follows the newest version" : ` · version ${share.version}, pinned`}
            </span>
        </div>
        <div class="mono small hook-address">${shareAddress(base, share)}</div>
        <div class="hook-actions">
            <span class="muted small grow">
                ${share.expiresAt === null ? "stays until you end it" : `ends ${formatWhen(share.expiresAt)}`}
            </span>
            <button class="button small" onClick=${copy}>Copy link</button>
            <a class="button small" href=${share.path} target="_blank" rel="noopener">Open</a>
            ${canEnd && html`<button class="button small ghost" onClick=${onRevoke}>End</button>`}
        </div>
    </div>`;
}

/**
 * Share one artifact version: publish it to anyone with a link, which needs no sign-in. A version that is named stays as
 * it is; the newest one follows the artifact. Give both up by ending the link.
 */
export function ArtifactShareSheet({ id, version }) {
    const { view, me } = store.state;
    const artifact = view.artifacts.find((each) => each.id === id);
    // Opened from the Design canvas, closing it goes back there, not to the viewer.
    const fromDesign = store.state.sheet?.back === "design";
    const [list, setList] = useState(null);
    const [base, setBase] = useState(null);
    const [life, setLife] = useState(0);
    const [pin, setPin] = useState(true);
    const [making, setMaking] = useState(false);
    const [fresh, setFresh] = useState(null);
    const makingNow = useRef(false);
    // As the server checks: only people who steer and see every session publish or end a link.
    const steer = me?.role !== undefined && me.role !== "viewer" && me.sessions === undefined;
    const selectedVersion = version ?? artifact?.versions.at(-1)?.version;
    const assets = artifact?.versions.find((each) => each.version === selectedVersion)?.assets ?? 0;
    const downloadHref = `/api/c/${view.conversation.id}/artifacts/${encodeURIComponent(id)}/download${selectedVersion !== undefined ? `?version=${selectedVersion}` : ""}`;
    const format =
        assets > 0
            ? `ZIP (${assets} ${assets === 1 ? "asset" : "assets"})`
            : artifact?.type === "markdown"
              ? "Markdown (.md)"
              : artifact?.type === "svg"
                ? "SVG (.svg)"
                : "HTML (.html)";

    const load = () =>
        attempt(async () => {
            const result = await api(`c/${view.conversation.id}/shares`);

            setList(result.shares);
            setBase(result.base ?? null);
        });

    useEffect(() => {
        if (steer) {
            void load();
        }
    }, [steer]);

    // One share per tap: a second tap while the first is on its way would publish another.
    const make = () => {
        if (makingNow.current) {
            return;
        }

        makingNow.current = true;
        setMaking(true);
        attempt(async () => {
            const share = await api(`c/${view.conversation.id}/shares`, {
                id,
                ...(pin && version !== undefined && version !== null ? { version } : {}),
                ...(life === 0 ? {} : { hours: life }),
            });

            setFresh(share.token);
            await load();
        }).finally(() => {
            makingNow.current = false;
            setMaking(false);
        });
    };

    const revoke = (share) =>
        attempt(async () => {
            if (
                !confirm(`End the link to ${share.title}? Anyone who has it can no longer open it.`)
            ) {
                return;
            }

            await api(`c/${view.conversation.id}/shares/${share.token}`, {});
            setFresh(null);
            await load();
        });

    return html`<${Sheet}
        title=${`Share ${artifact?.title ?? id}`}
        onClose=${() => (fromDesign ? closeSheet() : openSheet({ type: "viewer", id, version }))}
        wide=${true}
    >
        <div class="hook">
            <div class="hook-head">
                <strong class="grow">Download</strong>
                <span class="muted small">${format}</span>
            </div>
            <div class="hook-actions">
                <span class="muted small grow">
                    Saves locally without publishing a link.
                </span>
                <a class="button" href=${downloadHref} download>
                    ${selectedVersion !== undefined ? `Download v${selectedVersion}` : "Download"}
                </a>
            </div>
        </div>
        ${
            steer &&
            html`<p class="muted small">
                    Anyone with the link can view this page without signing in. It runs sandboxed with no access to Pi Pocket.
                </p>
                <div class="hook-form">
                    <div class="field">
                        <div class="label">Shows</div>
                        <div class="segmented">
                            <button
                                class=${pin ? "on" : ""}
                                aria-pressed=${pin}
                                onClick=${() => setPin(true)}
                            >
                                Version ${version ?? artifact?.versions.at(-1)?.version ?? 1}
                            </button>
                            <button
                                class=${pin ? "" : "on"}
                                aria-pressed=${!pin}
                                onClick=${() => setPin(false)}
                            >
                                Newest
                            </button>
                        </div>
                        <div class="muted small">
                            ${pin ? "Pinned to this version." : "Always shows the latest version."}
                        </div>
                    </div>
                    <div class="field">
                        <div class="label">Lasts</div>
                        <div class="segmented">
                            ${SHARE_LIFE.map(
                                ([hours, label]) => html`<button
                                    class=${life === hours ? "on" : ""}
                                    aria-pressed=${life === hours}
                                    onClick=${() => setLife(hours)}
                                >
                                    ${label}
                                </button>`,
                            )}
                        </div>
                    </div>
                    <button class="button primary" disabled=${making} onClick=${make}>
                        ${making ? "Publishing…" : "Publish link"}
                    </button>
                </div>
                ${!list && html`<${Loader} label="Reading the links" />`}
                ${list?.length === 0 && html`<p class="muted small">No published links yet.</p>`}
                ${list?.map((share) =>
                    ShareRow({
                        share,
                        base,
                        fresh: fresh === share.token,
                        canEnd: steer,
                        onRevoke: () => revoke(share),
                    }),
                )}
                ${
                    base
                        ? ""
                        : html`<p class="muted small">
                              Links use ${location.origin} and require network access to this server.
                          </p>`
                }`
        }
    <//>`;
}

/** An image full screen. Tap anywhere to close; Open shows it in its own tab to zoom, save, or share. */
export function ImageViewer({ src, alt }) {
    const viewer = useViewer();

    return html`<div
        class="lightbox"
        ref=${viewer}
        tabindex="-1"
        role="dialog"
        aria-modal="true"
        aria-label=${alt || "Image"}
        onClick=${closeSheet}
    >
        <img src=${src} alt=${alt ?? ""} />
        <div class="lightbox-bar" onClick=${(event) => event.stopPropagation()}>
            <span class="lightbox-title">${alt ?? ""}</span>
            <a class="button small" href=${src} target="_blank" rel="noopener">Open</a>
            <button class="icon-button" onClick=${closeSheet} aria-label="Close">
                <${Icon} name="close" />
            </button>
        </div>
    </div>`;
}
