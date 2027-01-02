// The canvas: a design's page in the artifact sandbox frame (the same frame and bridge as the artifact viewer), scaled to
// fit, with the page's side of Design mode (inspect, edit text, tweaks, pins, slides) spoken through the bridge.
import { nextZoom, percent, scaleOf, stepZoom, zoomOf, zoomWord } from "./devices.js";
import { checkOptions, pinsOfReport } from "./check.js";
import { pinsOf } from "./comments.js";
import { addEdit } from "./edits.js";
import { checkKey } from "./system-data.js";
import { forPage, normalizeKnobs, usable } from "./tweaks.js";

const MIN_CROP = 160;
const CROP_PAD = 24;

/** The height of a frame of `size` that shows no more than the page's content (`crop`: 0 when it is not known). */
const shownHeight = (size, crop) => (crop > 0 && crop < size.h ? Math.max(crop, MIN_CROP) : size.h);
const NO_KNOBS = [];
const NO_VALUES = {};
/** The bridge takes at most 100 values in one message. */
const BATCH = 100;

export function createCanvas(env) {
    const { pocket, store, data, parts } = env;
    const { html, useEffect, useRef, useState } = pocket;
    const { Ico, useSize } = parts;

    /** A page at its own size, scaled by `scale`: the box takes the scaled room, the frame inside the full one. */
    function Stage({ size, scale, children, label, crop }) {
        const shown = shownHeight(size, crop);

        return html`<div
            class="dsn-stage"
            style=${`width:${Math.round(size.w * scale)}px;height:${Math.round(shown * scale)}px`}
            title=${label}
        >
            <div
                class="dsn-stage-in"
                style=${`width:${size.w}px;height:${size.h}px;transform:scale(${scale})`}
            >
                ${children}
            </div>
        </div>`;
    }

    /** The zoom, the size, and the backdrop: a small bar over the canvas. */
    function ZoomBar({ s, size, scale }) {
        const dark = s.backdrop === "dark" || (s.backdrop === "auto" && env.darkTheme());
        const narrow = env.sizeClass(s) === "narrow";
        const zoom = zoomOf(s.zoom, narrow);
        const following = zoom === "width" || zoom === "fit";

        return html`<div class="dsn-zoom" role="group" aria-label="Zoom">
            <button
                type="button"
                title="Zoom out"
                aria-label="Zoom out"
                onClick=${() => env.setZoom(stepZoom(scale, -1))}
            >
                <${Ico} name="minus" size=${14} />
            </button>
            <button
                type="button"
                class="dsn-zoom-value"
                title=${
                    zoom === "width"
                        ? "Fit width (tap for fit page)"
                        : zoom === "fit"
                          ? "Fit page (tap for 100%)"
                          : "Tap to fit"
                }
                onClick=${() => env.setZoom(nextZoom(following ? zoom : 1, narrow))}
            >
                ${zoomWord(zoom)}${percent(scale)}
            </button>
            <button
                type="button"
                title="Zoom in"
                aria-label="Zoom in"
                onClick=${() => env.setZoom(stepZoom(scale, 1))}
            >
                <${Ico} name="plus" size=${14} />
            </button>
            <span class="dsn-zoom-size mono">${size.w}×${size.h}</span>
            <button
                type="button"
                title=${dark ? "Light backdrop" : "Dark backdrop"}
                aria-label=${dark ? "Light backdrop" : "Dark backdrop"}
                onClick=${() => env.setBackdrop(dark ? "light" : "dark")}
            >
                <${Ico} name=${dark ? "sun" : "moon"} size=${14} />
            </button>
        </div>`;
    }

    /** The design's page, in the frame with the bridge, scaled to the room. */
    function CanvasView({ s, design, version, size, readOnly }) {
        const room = useRef(null);
        const roomSize = useSize(room);
        const [ready, setReady] = useState(0);
        const [loaded, setLoaded] = useState(false);
        const [content, setContent] = useState(0);
        const sent = useRef({ at: "", values: {} });
        // The slide to go back to once a page that loads again says it is a deck (`pocket-deck`).
        const pendingSlide = useRef(0);
        // The zoom bar floats over the bottom of the room: the page fits above it.
        const zoom = zoomOf(s.zoom, env.sizeClass(s) === "narrow");
        const checking = s.dock === "check";
        const crop = checking && content > 0 ? content + CROP_PAD : 0;
        const scale = scaleOf(
            zoom,
            { w: size.w, h: shownHeight(size, crop) },
            { w: roomSize.w, h: roomSize.h - 40 },
        );
        const key = `${s.conversation}:${design.id}@${version}#${s.reload}`;
        const notes = s.notes[design.id];
        const comments = notes?.comments ?? [];
        const check = checkOptions(s, env.canvasDark(s));
        const pins = s.mode === "comment" || s.dock === "comments" ? pinsOf(comments, version) : [];
        const targets = checking
            ? pinsOfReport(
                  s.checks[checkKey(design.id, version, check.mode, check.size)]?.report,
                  s.checkFocus,
              )
            : pins.map((comment, index) => ({
                  ...(comment.target.pid ? { pid: comment.target.pid } : {}),
                  selector: comment.target.selector,
                  label: index + 1,
              }));
        // The knobs are this frame's: a page that was just replaced has none until it says so.
        const knobs = s.knobsKey === key ? s.knobs : NO_KNOBS;
        const values = s.tweaks[design.id] ?? NO_VALUES;

        // The app checks the inspector's data. A pick or an edit only applies while that mode is still on.
        const pick = (target) => {
            if (store.get().mode === "comment" && !readOnly) {
                store.set({ draft: { artifact: design.id, version, target }, dock: "comments" });
            }
        };

        const edit = (target, before, after) => {
            if (store.get().mode !== "edit" || readOnly) {
                return;
            }

            const at = `${design.id}@${version}`;

            store.set((now) => ({
                edits: {
                    ...now.edits,
                    [at]: addEdit(now.edits[at] ?? [], { target, before, after }),
                },
            }));
        };

        const pin = (label, rect) => {
            if (!rect) {
                const number = Number(label);
                const state = store.get();

                if (state.dock === "check" && Number.isInteger(number)) {
                    store.set({
                        checkFocus: { number, at: Date.now() },
                        checkSheet: Math.max(1, state.checkSheet),
                    });
                }

                return;
            }

            // The room can be smaller than the frame: scroll it to the pin too.
            const box = room.current?.querySelector(".dsn-scroll");
            const stage = box?.querySelector(".dsn-stage");

            if (box && stage) {
                box.scrollTo({
                    top: Math.max(
                        0,
                        stage.offsetTop + (rect.y + rect.height / 2) * scale - box.clientHeight / 2,
                    ),
                    left: Math.max(
                        0,
                        stage.offsetLeft + (rect.x + rect.width / 2) * scale - box.clientWidth / 2,
                    ),
                    behavior: "smooth",
                });
            }
        };

        const deck = (count, index) => {
            if (count === 0) {
                return;
            }

            const slides = Math.min(500, count);
            const want = pendingSlide.current;

            // A page that loaded again starts on its first slide: go back to the one the person was on, once.
            pendingSlide.current = 0;
            const moved =
                want > 0 && want < slides && index !== want && env.frame.current?.goto(want);
            const current = moved ? want : index;

            store.set({ deck: { slides, current }, slide: current });
        };

        const connected = (controls) => {
            env.frame.current = controls;
            setReady((count) => count + 1);
        };

        pocket.useLayoutEffect(() => () => (env.frame.current = null), [key]);

        // A new page: what it said about itself is gone until it says it again.
        useEffect(() => {
            setLoaded(false);
            setContent(0);
            pendingSlide.current = store.get().slide;
            store.set({ knobs: [], deck: null });
        }, [key]);

        // The mode: the page's inspector for a comment, contenteditable text for an edit.
        useEffect(() => {
            env.frame.current?.inspect(s.mode === "comment" && !readOnly);
            env.frame.current?.editText(s.mode === "edit" && !readOnly);
        }, [ready, s.mode, readOnly]);

        // Numbered pins on the elements that have open comments on this version.
        // (a tap on a finding again asks again: the key has the moment of it)
        const pinKey = `${checking ? (s.checkFocus?.at ?? "") : ""}\n${targets
            .map((target) => `${target.label}${target.selector}${target.reveal ? "!" : ""}`)
            .join("\n")}`;

        useEffect(() => {
            env.frame.current?.highlight(targets.slice(0, 100));
        }, [ready, pinKey]);

        // The saved tweaks, once the page has said what its knobs are and the server what was saved.
        useEffect(() => {
            if (knobs.length > 0 && notes?.loaded && s.tweaks[design.id] === undefined) {
                store.set((now) => ({
                    tweaks: { ...now.tweaks, [design.id]: usable(knobs, notes.tweaks) },
                }));
            }
        }, [knobs, notes?.loaded]);

        // Tweaks to the page: only what differs from what it was last told (a fresh page has been told nothing).
        useEffect(() => {
            if (sent.current.at !== `${key}:${ready}`) {
                sent.current = { at: `${key}:${ready}`, values: {} };
            }

            const out = {};
            const next = { ...sent.current.values };

            for (const knob of knobs) {
                const own = Object.hasOwn(values, knob.name);
                const want = own ? forPage(knob, values[knob.name]) : undefined;

                if (want !== sent.current.values[knob.name]) {
                    out[knob.name] = want === undefined ? forPage(knob, knob.value) : want;
                    next[knob.name] = want;
                }
            }

            if (Object.keys(out).length > 0 && env.frame.current?.tweak(out)) {
                sent.current.values = next;
            }
        }, [key, ready, knobs, values]);

        // Send only what differs from the last send; null removes a property.
        const sentVars = useRef({ at: "", vars: {} });
        const wanted = s.previewVars;

        useEffect(() => {
            if (sentVars.current.at !== `${key}:${ready}`) {
                sentVars.current = { at: `${key}:${ready}`, vars: {} };
            }

            const have = sentVars.current.vars;
            const out = {};

            for (const [name, css] of Object.entries(wanted)) {
                if (have[name] !== css) {
                    out[name] = css;
                }
            }

            for (const name of Object.keys(have)) {
                if (!Object.hasOwn(wanted, name)) {
                    out[name] = null;
                }
            }

            const names = Object.keys(out);

            if (names.length === 0) {
                return;
            }

            let all = true;

            for (let at = 0; at < names.length; at += BATCH) {
                const part = Object.fromEntries(
                    names.slice(at, at + BATCH).map((name) => [name, out[name]]),
                );

                all = env.frame.current?.tweak(part) && all;
            }

            if (all) {
                sentVars.current.vars = { ...wanted };
            }
        }, [key, ready, wanted]);

        return html`<div
            class="dsn-canvas has-zoom"
            ref=${room}
            data-backdrop=${s.backdrop}
            data-mode=${s.mode}
        >
            <div class="dsn-scroll" data-no-swipe>
                <${Stage} size=${size} scale=${scale} label=${design.title} crop=${crop}>
                    <${env.artifacts.Frame}
                        key=${key}
                        conversationId=${s.conversation}
                        id=${design.id}
                        version=${version}
                        mode="interactive"
                        class=${`dsn-frame wait ${loaded ? "loaded" : ""}`}
                        colorScheme=${s.backdrop === "auto" ? undefined : s.backdrop}
                        onLoad=${() => setLoaded(true)}
                        onReady=${connected}
                        onPick=${pick}
                        onEdit=${edit}
                        onSize=${setContent}
                        onPin=${pin}
                        onTweaks=${(knobs) => store.set({ knobs: normalizeKnobs(knobs), knobsKey: key })}
                        onDeck=${deck}
                    />
                <//>
            </div>
            ${!loaded && html`<div class="dsn-loading"><${pocket.Spinner} label="Loading the design" /></div>`}
            ${
                s.mode === "comment" &&
                !s.draft &&
                html`<div class="dsn-hint" key=${s.mode}>Tap an element to comment</div>`
            }
            ${
                s.mode === "edit" &&
                html`<div class="dsn-hint" key=${s.mode}>Tap text to change it</div>`
            }
            ${
                (roomSize.h === 0 || roomSize.h >= (s.dock === null ? 200 : 360)) &&
                html`<${ZoomBar} s=${s} size=${size} scale=${scale} />`
            }
        </div>`;
    }

    return { Stage, CanvasView, ZoomBar };
}
