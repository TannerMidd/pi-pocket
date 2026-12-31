// Artifacts and images, each in a viewer of its own; and sharing an artifact to anyone with a link.
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useArtifactBridge, useBoundFrame } from "../artifact-bridge.js";
import { artifactFacts, shownArtifacts } from "../artifact-service.js";
import { featureOn } from "../store-state.js";
import { browserModuleState, openExtPanel } from "../extension-ui.js";
import { control, decisionProps } from "../control-view.js";
import { reviewIndex } from "../review.js";
import { changedBody, screenRows, sheetBody, useOpenSheet } from "../screen-view.js";
import { api, attempt, closeSheet, notify, openSheet, store } from "../store.js";
import { renderView } from "../views.js";
import { ArtifactRows } from "./all-artifacts.js";
import { modeOf, paletteOf, themeVars } from "../theme.js";
import {
    copyText,
    formatWhen,
    html,
    Icon,
    Loader,
    ResetView,
    Sheet,
    SheetBack,
    SheetInfo,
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
    const { conversation } = store.state.view;
    const artifacts = shownArtifacts(store.state) ?? [];
    const canDelete = mayDelete(store.state.me);
    const items = [...artifacts].sort(
        (a, b) => (b.versions.at(-1)?.createdAt ?? 0) - (a.versions.at(-1)?.createdAt ?? 0),
    );

    return html`<${Sheet} title="Artifacts" onClose=${closeSheet} wide=${true} size="list">
        <${ArtifactRows}
            entries=${items}
            remove=${canDelete ? (entry) => deleteArtifact(conversation.id, entry) : undefined}
        />
    <//>`;
}

function useViewer() {
    const ref = useRef(null);
    const { navigationTrail, closing } = useContext(SheetInfo) ?? {};
    const back = useContext(SheetBack);

    useLayoutEffect(() => {
        const box = ref.current;
        const covered = () => store.state.launcher || store.state.auth;
        let displaced = null;

        // Focus that moves behind it comes back; a layer after it (the launcher, PiP, a notice) keeps its own.
        const keepFocus = ({ target }) => {
            if (
                store.state.sheet &&
                !covered() &&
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
                covered()
            ) {
                return;
            }

            event.preventDefault();
            (navigationTrail && back ? back : closeSheet)();
        };

        if (closing) {
            return;
        }

        if (!box.contains(document.activeElement)) {
            box.focus({ preventScroll: true });
        }

        document.addEventListener("focusin", keepFocus);
        addEventListener("keydown", escape);

        return () => {
            document.removeEventListener("focusin", keepFocus);
            removeEventListener("keydown", escape);

            const now = document.activeElement;

            // Closed with no opener to go back to (a session that All artifacts opened): its message box gets it.
            if (
                !store.state.sheet &&
                displaced?.isConnected &&
                (now === document.body || box.contains(now)) &&
                !(
                    matchMedia("(pointer: coarse)").matches &&
                    displaced.matches("input, textarea, [contenteditable]")
                )
            ) {
                displaced.focus({ preventScroll: true });
            }
        };
    }, [navigationTrail, closing, back]);

    return ref;
}

// Tab out of the page's frame lands here, not on the app behind: it goes round to the first control. Shift+Tab from
// the first control (the shared Tab loop) lands here too, and goes to the frame.
function wrapFocus(event) {
    const stops = [
        ...event.currentTarget.parentElement.querySelectorAll("a[href], button, select, iframe"),
    ].filter((each) => !each.disabled && each.getClientRects().length > 0);

    (event.relatedTarget === stops[0] ? stops.at(-1) : stops[0])?.focus({ preventScroll: true });
}

/** The part of `box` that shows, and where in `stage`, as the style of what covers it. Empty when none of it does. */
function coverStyle(stage, box) {
    if (!box?.isConnected || !stage.contains(box)) {
        return "";
    }

    const from = stage.getBoundingClientRect();
    const { left, top, right, bottom } = box.getBoundingClientRect();
    const seen = { left, top, right, bottom };

    // The page is not inside what the view scrolls or clips, so it is cut to the same edges here.
    for (let around = box.parentElement; around !== stage; around = around.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(around);
        const edge = around.getBoundingClientRect();

        if (overflowX !== "visible") {
            seen.left = Math.max(seen.left, edge.left);
            seen.right = Math.min(seen.right, edge.right);
        }

        if (overflowY !== "visible") {
            seen.top = Math.max(seen.top, edge.top);
            seen.bottom = Math.min(seen.bottom, edge.bottom);
        }
    }

    if (seen.right - seen.left < 1 || seen.bottom - seen.top < 1) {
        return "";
    }

    // The viewer opens and closes with a scale, which its frame is inside of as well.
    const scale = from.width / stage.offsetWidth || 1;
    const px = (length) => `${Math.round((length / scale) * 100) / 100}px`;
    const cut = [seen.top - top, right - seen.right, bottom - seen.bottom, seen.left - left];

    return [
        `visibility: visible; left: ${px(left - from.left)}; top: ${px(top - from.top)}`,
        `width: ${px(right - left)}; height: ${px(bottom - top)}`,
        ...(cut.some((each) => each > 0) ? [`clip-path: inset(${cut.map(px).join(" ")})`] : []),
    ].join("; ");
}

/**
 * Lay `frame` over `place`, the empty element that stands for the page in a person's own view, while `on`. A page starts
 * again when its frame moves in the document, so the frame never does (as in `widget-layer.js`): only its rectangle
 * changes. It is read before each paint, because a view can scroll, animate or grow with no word to the app.
 */
function useCover(frame, place, on) {
    useLayoutEffect(() => {
        if (!on) {
            return;
        }

        let next;
        let page;
        let style;

        const cover = () => {
            const now = frame.current && coverStyle(frame.current.parentElement, place.current);

            if (frame.current && (page !== frame.current || style !== now)) {
                page = frame.current;
                style = now;
                page.style.cssText = style;
            }

            next = requestAnimationFrame(cover);
        };

        cover();

        return () => {
            cancelAnimationFrame(next);
            page?.removeAttribute("style");
        };
    }, [on]);
}

/**
 * An artifact's page under its bar. The bar is a view of its own (`core:artifact-viewer`). A person's own view of the
 * whole viewer (`screens.js`) places the bar and an empty element, which the page covers: the page itself stays in the
 * app, in 1 place, so it goes on with what it was doing when a view comes, fails or goes.
 */
export function ArtifactViewer({ id, version }) {
    const info = useContext(SheetInfo);
    const open = useOpenSheet("viewer");
    const { view, me } = store.state;
    const artifact = artifactFacts(
        store.state,
        view.artifacts.find((each) => each.id === id),
    );
    const frame = useRef(null);
    const place = useRef(null);
    const mounted = useRef(false);
    const own = changedBody("viewer");

    useCover(frame, place, own);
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
    // Not in the session, and listed as deleted: someone deleted it.
    const deleted = !artifact && Object.hasOwn(view.artifactsEnded ?? {}, id);
    const frameSrc = useBoundFrame(frame, src, {
        enabled: !deleted && artifact?.type === "html",
        reset: nonce,
    });

    if (frameSrc) {
        mounted.current = true;
    }

    const viewerReady = mounted.current || deleted || artifact?.type !== "html";
    const viewer = useViewer();
    // The Design canvas (a built-in module) shows an HTML page with its versions, comments, and tweaks.
    const designable =
        artifact?.type === "html" && browserModuleState("design")?.status === "ready";

    const { sheet } = store.state;
    const here = () =>
        me &&
        me.id === store.state.me?.id &&
        me.role === store.state.me.role &&
        sheet === store.state.sheet &&
        shownArtifacts(store.state)?.includes(artifact);

    const remove = () => {
        if (here() && mayDelete(store.state.me)) {
            deleteArtifact(view.conversation.id, artifact).then((done) => {
                if (done && sheet === store.state.sheet) {
                    closeSheet();
                }
            });
        }
    };

    const openInDesign = () => {
        dispatchEvent(
            new CustomEvent("pocket:design-open", {
                detail: { artifact: id, version: shown === latest ? null : shown },
            }),
        );
        openExtPanel("design", "design");
    };

    const model = {
        ...artifact,
        available: featureOn("artifacts"),
        version: shown,
    };
    const actions = {
        show: (next) =>
            here() && artifact.versions.some((row) => row.version === next) && setShown(next),
        reload: () => here() && setNonce((n) => n + 1),
        design: designable
            ? () => here() && browserModuleState("design")?.status === "ready" && openInDesign()
            : undefined,
        share:
            artifact && me?.role !== undefined
                ? () => here() && openSheet({ type: "artifact-share", id, version: shown })
                : undefined,
    };
    const parts = {
        Tab: () =>
            html`<a class="button small" href=${src} target="_blank" rel="noopener">Open tab</a>`,
        Close: () => html`<button class="icon-button viewer-close" onClick=${closeSheet} aria-label="Close">
            <${Icon} name="close" />
        </button>`,
    };

    if (mayDelete(me) && artifact) {
        parts.Delete = () => html`<button
            class="icon-button danger"
            title="Delete this artifact"
            aria-label="Delete this artifact"
            onClick=${remove}
        >
            <${Icon} name="trash" />
        </button>`;
    }

    const plain = () => html`<strong class="viewer-title">${model.title ?? id} · v${shown}</strong>
        ${actions.share && html`<button class="button small" onClick=${actions.share}>Share</button>`}
        ${parts.Close()}`;

    const bar = html`<header class="viewer-head">
        ${artifact ? renderView("core:artifact-viewer", plain, () => ({ model, actions, parts, required: ["Close"] })) : plain()}
    </header>`;
    const page = deleted
        ? html`<p class="muted viewer-gone">This artifact was deleted.</p>`
        : own && html`<div class="viewer-place" ref=${place}></div>`;
    const body = sheetBody(open, "Artifact viewer", closeSheet, html`${bar}${page}`, () => {
        const { list, find } = screenRows("version", artifact?.versions ?? [], (row) => ({
            id: `v${row.version}`,
            version: row.version,
            current: row.version === shown,
        }));

        return {
            model: { versions: list },
            actions: {
                show: (row) => find(row) && actions.show(find(row).version),
                reload: actions.reload,
            },
            parts: { Bar: () => bar, Page: () => page },
        };
    });

    // Keep Close/Escape live while the pre-mount binding prepares; defer only the entrance animation until the iframe mounts.
    return html`<div
        class="viewer"
        data-state=${info?.closing ? "closing" : undefined}
        style=${viewerReady ? undefined : "animation:none"}
        ref=${viewer}
        role="dialog"
        aria-modal="true"
        aria-label=${artifact?.title ?? id}
        tabindex="-1"
    >
        ${own && html`<div class="viewer-head viewer-own"><${ResetView} type="viewer" /></div>`}
        <div class="viewer-stage" data-own=${own || undefined}>
            ${own ? html`<div class="viewer-view">${body}</div>` : body}
            ${
                !deleted &&
                frameSrc &&
                html`<iframe
                    ref=${frame}
                    key=${`${src}#${nonce}`}
                    src=${frameSrc}
                    sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads"
                    allow="fullscreen; clipboard-write; accelerometer; gyroscope"
                    title=${artifact?.title ?? id}
                ></iframe>`
            }
        </div>
        <span tabindex="0" aria-hidden="true" onFocus=${wrapFocus}></span>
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

    const fields = {
        Expiry: html`<span class="muted small grow">
            ${share.expiresAt === null ? "stays until you end it" : `ends ${formatWhen(share.expiresAt)}`}
        </span>`,
        Copy: html`<button class="button small" onClick=${copy}>Copy link</button>`,
        Open: html`<a class="button small" href=${share.path} target="_blank" rel="noopener">Open</a>`,
        Confirm:
            canEnd && html`<button class="button small ghost" onClick=${onRevoke}>End</button>`,
    };
    const row = control("publish", fields);

    return html`<div class=${`hook ${fresh ? "fresh" : ""}`}>
        <div class="hook-head">
            <strong class="grow">${share.title}</strong>
            <span class="muted small">
                ${share.type}${share.version === null ? " · follows the newest version" : ` · version ${share.version}, pinned`}
            </span>
        </div>
        <div class="mono small hook-address">${shareAddress(base, share)}</div>
        <div class="hook-actions" ...${decisionProps(row, "publish")}>
            ${row?.body ?? Object.values(fields)}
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
    const root = useRef(null);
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

    const close = () => (fromDesign ? closeSheet() : openSheet({ type: "viewer", id, version }));
    const fields = {
        Notice: html`<p class="muted small" data-review-section="publish">
            Anyone with the link can view this page without signing in. It runs sandboxed with no access to Pi Pocket.
        </p>`,
        Version: html`<div class="field dialog-setting">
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
            <p class="muted small">
                ${pin ? "Pinned to this version." : "Always shows the latest version."}
            </p>
        </div>`,
        Expiry: html`<div class="field dialog-setting">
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
        </div>`,
        Confirm: html`<button class="button primary" disabled=${making} onClick=${make}>
            ${making ? "Publishing…" : "Publish link"}
        </button>`,
    };
    const custom = steer && control("publish", fields, { busy: making });

    return html`<${Sheet}
        title=${`Share ${artifact?.title ?? id}`}
        size="form"
        onClose=${close}
        bodyRef=${root}
        wide=${true}
    >
        ${
            steer &&
            reviewIndex(
                "sharing",
                [
                    ["download", "Download"],
                    ["publish", "Public links"],
                ],
                root,
                close,
            )
        }
        <div class="hook" data-review-section="download">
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
            html`${!custom && fields.Notice}
                <div class="hook-form" ...${decisionProps(custom, "publish")}>
                    ${custom?.body ?? [fields.Version, fields.Expiry, fields.Confirm]}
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

/**
 * An image full screen. Tap anywhere to close; Open shows it in its own tab to zoom, save, or share. In a person's own
 * view of it, a press in the view is the view's: only the bar, Back, and the space around it close.
 */
export function ImageViewer({ src, alt }) {
    const info = useContext(SheetInfo);
    const viewer = useViewer();
    const open = useOpenSheet("image");
    const own = changedBody("image");
    const image = (close) => html`<img src=${src} alt=${alt ?? ""} onClick=${close} />`;
    const body = sheetBody(open, "Image viewer", closeSheet, image(closeSheet), () => ({
        parts: { Image: () => image() },
        actions: { open: () => window.open(src, "_blank", "noopener") },
    }));

    return html`<div
        class="lightbox"
        data-state=${info?.closing ? "closing" : undefined}
        ref=${viewer}
        tabindex="-1"
        role="dialog"
        aria-modal="true"
        aria-label=${alt || "Image"}
        onClick=${(event) => event.target === event.currentTarget && closeSheet()}
    >
        ${own ? html`<div class="lightbox-view">${body}</div>` : body}
        <div class="lightbox-bar">
            <span class="lightbox-title">${alt ?? ""}</span>
            <${ResetView} type="image" />
            <a class="button small" href=${src} target="_blank" rel="noopener">Open</a>
            <button class="icon-button" onClick=${closeSheet} aria-label="Close">
                <${Icon} name="close" />
            </button>
        </div>
    </div>`;
}
