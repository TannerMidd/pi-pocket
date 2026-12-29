// The voice screen's full-width Canvas 2D waveform: layered accent strands driven by voice level, output level, and
// state physics on a single requestAnimationFrame loop that eases to a still frame and stops while idle (and stays
// still under reduced motion).
const STRANDS = 4;
const ENTER_DELAY_MS = 72;

const TARGET = {
    exit: { amp: 0, think: 1, mirror: 0, spread: 0, speed: 0, reveal: 0, glow: 0 },
    ready: { amp: 0.04, think: 1, mirror: 0, spread: 0.45, speed: 0, reveal: 1, glow: 0.12 },
    "no-hush": { amp: 0.025, think: 1, mirror: 0, spread: 0.3, speed: 0, reveal: 1, glow: 0.08 },
    error: { amp: 0.03, think: 1, mirror: 0, spread: 0.35, speed: 0, reveal: 1, glow: 0.1 },
    listening: { amp: 0.06, think: 0, mirror: 0, spread: 1, speed: 1, reveal: 1, glow: 0.2 },
    transcribing: {
        amp: 0.1,
        think: 0.4,
        mirror: 0,
        spread: 0.15,
        speed: 0.6,
        reveal: 1,
        glow: 0.25,
    },
    thinking: { amp: 0.26, think: 1, mirror: 0, spread: 0.7, speed: 0.75, reveal: 1, glow: 0.35 },
    answering: { amp: 0.07, think: 1, mirror: 0, spread: 0.5, speed: 0.5, reveal: 1, glow: 0.2 },
    speaking: { amp: 0.05, think: 0, mirror: 1, spread: 0.6, speed: 0.8, reveal: 1, glow: 0.2 },
    done: { amp: 0.035, think: 1, mirror: 0, spread: 0.4, speed: 0, reveal: 1, glow: 0.1 },
};

const IDLE_STATES = new Set(["exit", "ready", "no-hush", "error", "done"]);

const REDUCED_ALPHA = {
    exit: 0,
    ready: 0.48,
    "no-hush": 0.38,
    error: 0.45,
    listening: 0.95,
    transcribing: 0.68,
    thinking: 0.78,
    answering: 0.58,
    speaking: 0.9,
    done: 0.38,
};

const reduceQuery =
    typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

/** The person's own choice of motion comes first, then the system's. */
function isReducedMotion() {
    const { motion } = document.documentElement.dataset;

    return motion === "reduced" || (!["full", "fluid"].includes(motion) && reduceQuery?.matches);
}

/** Gentle synthetic speech cadence when a speech provider does not report live output levels via `onlevel`. */
function syntheticSpeakLevel(ms) {
    const x = ms / 160;
    const f = x - Math.floor(x);
    const n = Math.floor(x);
    const gap = Math.floor(ms / 1350) % 3 === 2 && ms % 1350 > 940 ? 0.08 : 1;

    return (
        Math.pow(Math.sin(Math.PI * f), 0.72) * (0.45 + 0.45 * Math.abs(Math.sin(n * 1.7))) * gap
    );
}

function rgba(rgb, alpha) {
    const clamped = Math.max(0, Math.min(1, alpha));

    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${clamped.toFixed(3)})`;
}

function parseColor(computed, tinyCtx) {
    const match = computed.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);

    if (match) {
        return [Number(match[1]), Number(match[2]), Number(match[3])];
    }

    if (tinyCtx) {
        tinyCtx.clearRect(0, 0, 1, 1);
        tinyCtx.fillStyle = computed;
        tinyCtx.fillRect(0, 0, 1, 1);
        const data = tinyCtx.getImageData(0, 0, 1, 1).data;

        return [data[0], data[1], data[2]];
    }

    return [122, 162, 247];
}

function readPalette(probe, tinyCtx) {
    const readVar = (name) => {
        probe.style.color = `var(${name})`;

        return parseColor(getComputedStyle(probe).color, tinyCtx);
    };

    const accent = readVar("--accent");
    const text = readVar("--text");
    const bg = readVar("--bg");
    const light =
        document.documentElement.dataset.mode === "light" ||
        bg[0] * 0.3 + bg[1] * 0.59 + bg[2] * 0.11 > 140;
    // In both dark and light modes, tint the core strand 45% toward primary text so it reads crisply against the ground.
    const core = accent.map((channel, index) =>
        Math.round(channel + (text[index] - channel) * 0.45),
    );

    return { accent, text, core, light };
}

function strandY(u, i, A, H, P, ph) {
    const s = P.spread;
    const fi = 1 + i * 0.17;
    const voice =
        (Math.sin(2 * Math.PI * (1.5 + i * 0.23) * u + ph * 3.1 * fi + i * 1.9 * s) +
            0.55 * Math.sin(2 * Math.PI * (3.2 + i * 0.31) * u - ph * 4.3 * fi + i * 0.7 * s) +
            0.3 * Math.sin(2 * Math.PI * 6.1 * u + ph * 6.7 + i * 2.3 * s)) /
        1.85;
    const think = Math.sin(2 * Math.PI * 1.8 * u - ph * 2.4 + i * 0.55 * s);
    const sv = Math.sin(Math.PI * u);
    const env = Math.pow(sv, 2.4) * (1 - P.think) + Math.pow(sv, 1.3) * P.think;
    const sign = 1 - 2 * P.mirror * (i % 2);

    return H / 2 + A * env * (voice * (1 - P.think) + think * P.think) * sign * (1 - i * 0.14);
}

/** Draw a single crisp, still horizontal line for reduced motion (no strand motion; opacity changes via CSS). */
function drawStillLine(ctx, W, H, dpr, palette) {
    ctx.clearRect(0, 0, W, H);

    if (W <= 0 || H <= 0) {
        return;
    }

    const y = Math.round(H / 2) + 0.5;
    const g = ctx.createLinearGradient(0, 0, W, 0);

    g.addColorStop(0, rgba(palette.core, 0));
    g.addColorStop(0.2, rgba(palette.core, 0.35));
    g.addColorStop(0.5, rgba(palette.core, 1));
    g.addColorStop(0.8, rgba(palette.core, 0.35));
    g.addColorStop(1, rgba(palette.core, 0));

    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.strokeStyle = g;
    ctx.lineWidth = 1.6 * dpr;
    ctx.stroke();
}

export function createLine({ html, useEffect, useLayoutEffect, useRef, useState }) {
    /**
     * Full-width Canvas 2D line + soft radial halo.
     * Runs one requestAnimationFrame loop in full motion that eases to a still frame and stops once an idle state settles
     * (restarting on the next state change or audio level); draws a static line with CSS opacity cross-fades in reduced
     * motion (no rAF loop). It stops on unmount.
     */
    function VoiceLine({ state: visualState, levels, controls }) {
        const canvasRef = useRef(null);
        const haloRef = useRef(null);
        const probeRef = useRef(null);
        const stateRef = useRef(visualState);
        const wakeRef = useRef(null);
        const [reduced, setReduced] = useState(isReducedMotion);

        stateRef.current = visualState;

        // Watch both OS `prefers-reduced-motion` and the app's `data-motion="reduced"` setting.
        useEffect(() => {
            const update = () => setReduced(isReducedMotion());

            reduceQuery?.addEventListener?.("change", update);
            const observer = new MutationObserver(update);

            observer.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ["data-motion"],
            });

            return () => {
                reduceQuery?.removeEventListener?.("change", update);
                observer.disconnect();
            };
        }, []);

        // Wake an idled full-motion loop whenever the visual state changes.
        useEffect(() => {
            if (!reduced) {
                wakeRef.current?.();
            }
        }, [reduced, visualState]);

        // In reduced motion, update the still line's opacity directly when state changes (cross-fades via CSS).
        useEffect(() => {
            if (!reduced) {
                return;
            }

            const canvas = canvasRef.current;
            const halo = haloRef.current;
            const hold = controls.current;

            if (canvas) {
                canvas.style.opacity = String(REDUCED_ALPHA[visualState] ?? 0.45);
            }

            if (halo) {
                halo.style.setProperty("--glow", "0");
            }

            if (hold) {
                hold.style.setProperty("--lvl", "0");
            }
        }, [reduced, visualState]);

        useLayoutEffect(() => {
            const canvas = canvasRef.current;
            const probe = probeRef.current;

            if (!canvas || !probe) {
                return undefined;
            }

            const ctx = canvas.getContext("2d");

            if (!ctx) {
                return undefined;
            }

            const tinyCanvas = document.createElement("canvas");

            tinyCanvas.width = 1;
            tinyCanvas.height = 1;
            const tinyCtx = tinyCanvas.getContext("2d", { willReadFrequently: true });

            let W = 0;
            let H = 0;
            let dpr = 1;
            let palette = readPalette(probe, tinyCtx);
            let redrawIdle = null;

            const refreshColors = () => {
                palette = readPalette(probe, tinyCtx);

                if (reduced) {
                    drawStillLine(ctx, W, H, dpr, palette);
                } else {
                    redrawIdle?.();
                }
            };

            const resize = () => {
                const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
                const rect = canvas.getBoundingClientRect();
                const nextW = Math.max(0, Math.round(rect.width * nextDpr));
                const nextH = Math.max(0, Math.round(rect.height * nextDpr));

                if (nextW !== W || nextH !== H || nextDpr !== dpr) {
                    dpr = nextDpr;
                    W = nextW;
                    H = nextH;
                    canvas.width = W;
                    canvas.height = H;
                }

                if (reduced) {
                    drawStillLine(ctx, W, H, dpr, palette);
                } else {
                    redrawIdle?.();
                }
            };

            const resizeObserver = new ResizeObserver(resize);

            resizeObserver.observe(canvas);
            resize();

            // Watch for monitor/zoom devicePixelRatio changes that leave CSS box dimensions unchanged.
            let dprMedia = null;

            const onDprChange = () => {
                resize();
                watchDpr();
            };

            const watchDpr = () => {
                dprMedia?.removeEventListener?.("change", onDprChange);
                dprMedia =
                    typeof matchMedia === "function"
                        ? matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
                        : null;
                dprMedia?.addEventListener?.("change", onDprChange, { once: true });
            };

            watchDpr();

            const themeObserver = new MutationObserver(refreshColors);

            themeObserver.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ["data-mode", "data-colors", "data-theme", "style"],
            });

            if (reduced) {
                wakeRef.current = null;
                canvas.style.opacity = String(REDUCED_ALPHA[stateRef.current] ?? 0.45);
                drawStillLine(ctx, W, H, dpr, palette);

                return () => {
                    dprMedia?.removeEventListener?.("change", onDprChange);
                    resizeObserver.disconnect();
                    themeObserver.disconnect();
                };
            }

            canvas.style.opacity = "1";

            const heard = levels.read();
            let voiceTarget = heard.voice;
            let voiceAt = performance.now();
            let outTarget = heard.speech ?? 0;
            let outLive = heard.speech !== null;
            let outAt = performance.now();

            const P = { amp: 0, think: 0, mirror: 0, spread: 1, speed: 1, reveal: 0, glow: 0 };
            let ph = 0;
            let level = 0;
            let rt = 0;
            let last = performance.now();
            let colorsCountdown = 45;
            let rafId = 0;
            let stopped = false;
            let lastLvlEl = null;
            let lastLvl = "";
            let lastGlowEl = null;
            let lastGlow = "";

            const writeStyleVars = (lvlStr, glowStr) => {
                const hold = controls.current;
                const halo = haloRef.current;

                if (hold && (hold !== lastLvlEl || lvlStr !== lastLvl)) {
                    hold.style.setProperty("--lvl", lvlStr);
                    lastLvlEl = hold;
                    lastLvl = lvlStr;
                }

                if (halo && (halo !== lastGlowEl || glowStr !== lastGlow)) {
                    halo.style.setProperty("--glow", glowStr);
                    lastGlowEl = halo;
                    lastGlow = glowStr;
                }
            };

            const drawFrame = () => {
                ctx.clearRect(0, 0, W, H);

                if (P.reveal < 0.003 || W <= 0 || H <= 0) {
                    return;
                }

                const A = Math.min(H * 0.46, H * 0.44 * P.amp);
                const x0 = W * (0.5 - 0.5 * P.reveal);
                const x1 = W * (0.5 + 0.5 * P.reveal);

                if (x1 - x0 < 1) {
                    return;
                }

                const hx = 0.5 + 0.34 * Math.sin(ph * 1.1) * P.think;
                const c = Math.min(0.85, Math.max(0.15, (hx * W - x0) / (x1 - x0)));
                const step = 3 * dpr;

                ctx.globalCompositeOperation = palette.light ? "source-over" : "lighter";
                ctx.globalAlpha = 1;
                ctx.lineJoin = "round";
                ctx.lineCap = "round";

                const traceStrand = (index) => {
                    ctx.beginPath();

                    for (let x = x0; x <= x1 + step; x += step) {
                        const xx = Math.min(x, x1);
                        const y = strandY(xx / W, index, A, H, P, ph);

                        if (x === x0) {
                            ctx.moveTo(xx, y);
                        } else {
                            ctx.lineTo(xx, y);
                        }
                    }
                };

                const grad = (col, alpha) => {
                    const g = ctx.createLinearGradient(x0, 0, x1, 0);

                    g.addColorStop(0, rgba(col, 0));
                    g.addColorStop(c * 0.4, rgba(col, alpha * 0.3));
                    g.addColorStop(c, rgba(col, alpha));
                    g.addColorStop(c + (1 - c) * 0.6, rgba(col, alpha * 0.3));
                    g.addColorStop(1, rgba(col, 0));

                    return g;
                };

                for (let i = STRANDS - 1; i >= 1; i--) {
                    traceStrand(i);
                    ctx.strokeStyle = grad(
                        palette.accent,
                        (palette.light ? 0.75 : 0.62) - i * 0.09,
                    );
                    ctx.lineWidth = 1 * dpr;
                    ctx.stroke();
                }

                traceStrand(0);
                const boost = 0.6 + Math.min(1, level) * 0.8;

                ctx.strokeStyle = grad(palette.accent, (palette.light ? 0.06 : 0.09) * boost);
                ctx.lineWidth = 9 * dpr;
                ctx.stroke();
                ctx.strokeStyle = grad(palette.accent, (palette.light ? 0.12 : 0.2) * boost);
                ctx.lineWidth = 3.5 * dpr;
                ctx.stroke();
                ctx.strokeStyle = grad(palette.core, 1);
                ctx.lineWidth = 1.6 * dpr;
                ctx.stroke();
            };

            const frame = (now) => {
                if (stopped) {
                    return;
                }

                rafId = 0;
                const dt = Math.min(64, Math.max(0, now - last));

                last = now;
                rt += dt;

                if (--colorsCountdown <= 0) {
                    palette = readPalette(probe, tinyCtx);
                    colorsCountdown = 45;
                }

                const state = stateRef.current;
                const T = TARGET[state] ?? TARGET.done;

                let target = 0;

                if (state === "listening") {
                    if (now - voiceAt > 180) {
                        voiceTarget *= Math.exp(-dt / 140);
                    }

                    target = Math.max(0.02, voiceTarget);
                } else if (state === "speaking") {
                    if (outLive) {
                        if (now - outAt > 200) {
                            outTarget *= Math.exp(-dt / 140);
                        }

                        target = Math.max(0.02, outTarget);
                    } else {
                        target = syntheticSpeakLevel(rt);
                    }
                }

                const kLevel = 1 - Math.exp(-dt / (target > level ? 35 : 110));

                level += (target - level) * kLevel;

                const kp = 1 - Math.exp(-dt / 220);
                const revealTarget = state === "exit" ? 0 : rt < ENTER_DELAY_MS ? 0 : T.reveal;
                const kr = 1 - Math.exp(-dt / (revealTarget ? 380 : 200));

                P.think += (T.think - P.think) * kp;
                P.mirror += (T.mirror - P.mirror) * kp;
                P.spread += (T.spread - P.spread) * kp;
                P.speed += (T.speed - P.speed) * kp;
                P.glow += (T.glow - P.glow) * kp;

                let ampTarget = T.amp;

                if (state === "listening") {
                    ampTarget = T.amp + level * 1.1;
                } else if (state === "speaking") {
                    ampTarget = T.amp + level * 0.62;
                }

                P.amp += (ampTarget - P.amp) * (1 - Math.exp(-dt / 60));
                P.reveal += (revealTarget - P.reveal) * kr;
                ph += (dt / 1000) * P.speed * (state === "listening" ? 0.8 + level * 0.9 : 1);

                const settled =
                    IDLE_STATES.has(state) &&
                    (state === "exit" || rt >= ENTER_DELAY_MS) &&
                    Math.abs(P.speed) < 0.01 &&
                    Math.abs(P.amp - T.amp) < 0.002 &&
                    Math.abs(P.think - T.think) < 0.005 &&
                    Math.abs(P.mirror - T.mirror) < 0.005 &&
                    Math.abs(P.spread - T.spread) < 0.005 &&
                    Math.abs(P.glow - T.glow) < 0.005 &&
                    Math.abs(P.reveal - revealTarget) < 0.008 &&
                    level < 0.005;

                if (settled) {
                    P.amp = T.amp;
                    P.think = T.think;
                    P.mirror = T.mirror;
                    P.spread = T.spread;
                    P.speed = 0;
                    P.glow = T.glow;
                    P.reveal = revealTarget;
                    level = 0;
                    writeStyleVars("0", T.glow.toFixed(3));
                    drawFrame();

                    return;
                }

                const glowVal =
                    P.glow + (state === "listening" || state === "speaking" ? level * 0.6 : 0);

                writeStyleVars(state === "listening" ? level.toFixed(3) : "0", glowVal.toFixed(3));
                drawFrame();
                rafId = requestAnimationFrame(frame);
            };

            const wake = () => {
                if (!stopped && rafId === 0) {
                    last = performance.now();
                    rafId = requestAnimationFrame(frame);
                }
            };

            redrawIdle = () => {
                if (!stopped && rafId === 0) {
                    drawFrame();
                }
            };

            wakeRef.current = wake;

            const unsubscribe = levels.subscribe(() => {
                const { voice, speech } = levels.read();
                const now = performance.now();

                voiceTarget = voice;
                voiceAt = now;
                outTarget = speech ?? 0;
                outLive = speech !== null;
                outAt = now;

                if (voice > 0 || outLive) {
                    wake();
                }
            });

            rafId = requestAnimationFrame(frame);

            return () => {
                stopped = true;
                wakeRef.current = null;
                redrawIdle = null;
                cancelAnimationFrame(rafId);
                rafId = 0;
                unsubscribe();
                dprMedia?.removeEventListener?.("change", onDprChange);
                resizeObserver.disconnect();
                themeObserver.disconnect();
            };
        }, [reduced]);

        return html`<div class="assistant-line-wrap" data-part="assistant-line">
            <div class="assistant-halo" ref=${haloRef} aria-hidden="true"></div>
            <canvas class="assistant-line" ref=${canvasRef} aria-hidden="true"></canvas>
            <i class="assistant-color-probe" ref=${probeRef} aria-hidden="true"></i>
        </div>`;
    }

    return VoiceLine;
}
