/**
 * Screenshot harness for pocket-tui: starts `test/tui-demo.ts` on a free port in 18850..18899, drives scripted
 * scenarios across 3 tmux pane sizes (44x30, 80x24, 120x40), converts captured ANSI (truecolor + 256 + 16-color) to
 * HTML, and writes one self-contained gallery (`index.html`) with a Dark / Light terminal background toggle.
 *
 *   node test/tui-shots.ts [output-dir]     (default: /tmp/tui-shots)
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PocketClient } from "../src/tui/client.ts";

interface SizeSpec {
    id: string;
    label: string;
    cols: number;
    rows: number;
}

const SIZES: readonly SizeSpec[] = [
    { id: "44x30", label: "44×30 (iPhone)", cols: 44, rows: 30 },
    { id: "80x24", label: "80×24 (Classic)", cols: 80, rows: 24 },
    { id: "120x40", label: "120×40 (Desktop)", cols: 120, rows: 40 },
];

const WIDE_SIZE: SizeSpec = { id: "200x60", label: "200×60 (Ultrawide)", cols: 200, rows: 60 };

function sizesForScenario(scenarioId: string): readonly SizeSpec[] {
    return scenarioId === "picker-recent" ? [...SIZES, WIDE_SIZE] : SIZES;
}

interface ScenarioMeta {
    id: string;
    title: string;
    note: string;
}

const SCENARIOS: readonly ScenarioMeta[] = [
    {
        id: "start",
        title: "Start screen",
        note: "Calm initial startup view with Needs you (waiting/failed) and Recent numbered rows",
    },
    {
        id: "start-quiet",
        title: "Start screen (All quiet)",
        note: "Initial startup view when nothing needs attention (Recent section only)",
    },
    {
        id: "picker-recent",
        title: "Home screen (Recent)",
        note: "Full session list grouped by recency with brand block, summary, and wide preview",
    },
    {
        id: "picker-folders",
        title: "Home screen (Folders)",
        note: "Home screen grouped by project folder",
    },
    {
        id: "home-empty",
        title: "Home screen (Empty)",
        note: "Centered empty state with quick-start keys when no sessions exist",
    },
    {
        id: "home-quiet",
        title: "Home screen (All quiet)",
        note: "Sessions exist with nothing needing attention (All quiet summary)",
    },
    {
        id: "markdown",
        title: "Rich Markdown answer",
        note: "Headings, lists, blockquote, table, and fenced code blocks",
    },
    {
        id: "tools-folded",
        title: "Tool calls (folded)",
        note: "Multi-tool run folded into one calm activity group line with failed count",
    },
    {
        id: "tools-expanded",
        title: "Tool calls (open group)",
        note: "Open activity group listing short step descriptions with status and duration",
    },
    {
        id: "heavy",
        title: "Heavy turn (folded)",
        note: "Realistic 45-tool working turn folded into 2 calm activity groups around Pi's prose",
    },
    {
        id: "heavy-open",
        title: "Heavy turn (open group)",
        note: "One activity group opened inside the 45-tool turn showing short steps without repeated web links",
    },
    {
        id: "heavy-working",
        title: "Heavy turn (working)",
        note: "Halfway through a 45-tool turn: quiet working mark, count so far, and only the current step",
    },
    {
        id: "turns",
        title: "Five turns (sticky line, dark)",
        note: "Five short turns scrolled past a turn header so the sticky turn line pins under the header (dark tint)",
    },
    {
        id: "turns-light",
        title: "Five turns (sticky line, light)",
        note: "Same five short turns rendered with a light terminal color scheme (light band tint on light canvas)",
    },
    {
        id: "thinking-folded",
        title: "Thinking (folded)",
        note: "Collapsed thinking block above the final answer",
    },
    {
        id: "thinking-expanded",
        title: "Thinking (expanded)",
        note: "Expanded thinking block showing reasoning steps",
    },
    {
        id: "approval",
        title: "Approval waiting",
        note: "Interactive owner approval card for a risky command",
    },
    { id: "ask", title: "Ask card", note: "Multi-question form card from Pi's ask tool" },
    {
        id: "long-paging",
        title: "Long session (paging)",
        note: "Scrolled up in a 220-entry session as earlier entries load",
    },
    {
        id: "composer-multiline",
        title: "Multi-line composer",
        note: "Composer holding several wrapped lines before sending",
    },
    {
        id: "slash-autocomplete",
        title: "Slash-command autocomplete",
        note: "Command popup triggered by typing /",
    },
    {
        id: "at-files",
        title: "@ file completion",
        note: "Workspace file picker triggered by typing @",
    },
    {
        id: "queue-working",
        title: "Queue while Pi works",
        note: "Busy run with a follow-up queued message and queue overlay",
    },
    {
        id: "model-picker",
        title: "Model picker",
        note: "Provider-grouped model and thinking-level selector",
    },
    { id: "help", title: "Help overlay", note: "Keyboard shortcut reference overlay" },
    {
        id: "new-session",
        title: "New session overlay",
        note: "Folder chooser, favorites, and worktree option",
    },
    {
        id: "subagents",
        title: "Subagents overlay",
        note: "Live list of spawned subagents and their status",
    },
    {
        id: "background",
        title: "Background tasks overlay",
        note: "Running background shell watcher with output preview",
    },
    {
        id: "error",
        title: "Model error",
        note: "Session showing a failed turn with model error details",
    },
    {
        id: "lost-connection",
        title: "Lost connection",
        note: "Reconnect banner after the server stops",
    },
];

interface DemoManifest {
    base: string;
    token: string;
    folders: { shopWeb: string; apiCore: string; pocketOps: string };
    sessions: {
        markdown: number;
        tools: number;
        heavy: number;
        approval: number;
        ask: number;
        subagents: number;
        background: number;
        error: number;
        longAnswer: number;
        longPaging: number;
        turns: number;
    };
    pid: number;
}

interface CapturedShot {
    scenario: string;
    size: string;
    cols: number;
    rows: number;
    ansi: string;
    plain: string;
}

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const LOOPBACK = process.platform === "darwin" ? "127.0.0.1" : "127.0.0.2";
const PORT_MIN = 18850;
const PORT_MAX = 18899;

// ─── Utilities ───────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

async function isPortFree(port: number, host: string): Promise<boolean> {
    return new Promise((resolveFree) => {
        const srv = createServer();

        srv.once("error", () => resolveFree(false));
        srv.once("listening", () => srv.close(() => resolveFree(true)));
        srv.listen(port, host);
    });
}

async function findFreePort(host: string): Promise<number> {
    const span = PORT_MAX - PORT_MIN + 1;
    const start = Math.floor(Math.random() * span);

    for (let i = 0; i < span; i++) {
        const port = PORT_MIN + ((start + i) % span);

        if (await isPortFree(port, host)) {
            return port;
        }
    }

    throw new Error(`No free port found in ${PORT_MIN}..${PORT_MAX} on ${host}`);
}

function stripAnsi(text: string): string {
    return text
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
        .replace(/\x1b\[[0-9:;?]*[ -/]*[@-~]/g, "");
}

/** Unique run ID and private tmux socket (finding 46: never touch the default tmux server or user sessions). */
const RUN_ID = `${process.pid}-${randomBytes(4).toString("hex")}`;
const TMUX_SOCKET = `pt-shots-${RUN_ID}`;

/** Build isolated tmux argv using a private socket `-L` so user tmux servers and configs are untouched. */
export function buildIsolatedTmuxArgs(socket: string, args: readonly string[]): string[] {
    return ["-L", socket, "-f", "/dev/null", ...args];
}

function tmux(...args: string[]): string {
    return execFileSync("tmux", buildIsolatedTmuxArgs(TMUX_SOCKET, args), {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
}

function tmuxQuiet(...args: string[]): void {
    try {
        execFileSync("tmux", buildIsolatedTmuxArgs(TMUX_SOCKET, args), { stdio: "ignore" });
    } catch {
        // Ignore teardown failures if session already closed.
    }
}

function capturePane(session: string): { ansi: string; plain: string } {
    const ansi = tmux("capture-pane", "-t", session, "-e", "-p");

    return { ansi, plain: stripAnsi(ansi) };
}

async function waitForPane(
    session: string,
    predicate: (plain: string) => boolean,
    label: string,
    timeoutMs = 12_000,
): Promise<{ ansi: string; plain: string }> {
    const started = Date.now();
    let last = { ansi: "", plain: "" };

    while (Date.now() - started < timeoutMs) {
        last = capturePane(session);

        if (predicate(last.plain)) {
            return last;
        }

        await sleep(80);
    }

    throw new Error(`Timed out waiting for [${session}] ${label}. Last screen:\n${last.plain}`);
}

/** Poll until two consecutive captures match so redraws and animations finish settling. */
async function settlePane(
    session: string,
    predicate: (plain: string) => boolean,
    label: string,
    timeoutMs = 12_000,
    stableChecks = 2,
    pollMs = 90,
): Promise<{ ansi: string; plain: string }> {
    const started = Date.now();
    let prev = "";
    let stable = 0;
    let last = { ansi: "", plain: "" };

    while (Date.now() - started < timeoutMs) {
        last = capturePane(session);

        if (predicate(last.plain)) {
            if (last.plain === prev) {
                stable++;

                if (stable >= stableChecks) {
                    return last;
                }
            } else {
                prev = last.plain;
                stable = 0;
            }
        } else {
            prev = "";
            stable = 0;
        }

        await sleep(pollMs);
    }

    if (predicate(last.plain)) {
        return last;
    }

    throw new Error(`Timed out settling [${session}] ${label}. Last screen:\n${last.plain}`);
}

function sendKeys(session: string, ...keys: string[]): void {
    tmux("send-keys", "-t", session, ...keys);
}

function sendLiteral(session: string, text: string): void {
    tmux("send-keys", "-t", session, "-l", text);
}

// ─── ANSI to HTML converter (truecolor, 256-color, 16-color, SGR) ────────────

const ANSI_16_CLASS_PREFIX = "ansi";

function color256ToCss(n: number): string {
    if (n < 16) {
        return `var(--c${n})`;
    }

    if (n < 232) {
        const idx = n - 16;
        const r = Math.floor(idx / 36);
        const g = Math.floor((idx % 36) / 6);
        const b = idx % 6;
        const toVal = (v: number) => (v === 0 ? 0 : 55 + v * 40);

        return `rgb(${toVal(r)}, ${toVal(g)}, ${toVal(b)})`;
    }

    const gray = 8 + (n - 232) * 10;

    return `rgb(${gray}, ${gray}, ${gray})`;
}

interface SgrState {
    fg?: string;
    bg?: string;
    bold: boolean;
    dim: boolean;
    italic: boolean;
    underline: boolean;
    inverse: boolean;
    strike: boolean;
}

function defaultState(): SgrState {
    return {
        bold: false,
        dim: false,
        italic: false,
        underline: false,
        inverse: false,
        strike: false,
    };
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function applySgr(state: SgrState, rawParams: string): void {
    if (rawParams === "") {
        Object.assign(state, defaultState());

        return;
    }

    // Handle both semicolon-separated and colon-separated subparameters (e.g. 38:2::r:g:b).
    const parts = rawParams.split(";");

    for (let i = 0; i < parts.length; i++) {
        const token = parts[i]!;

        if (token.includes(":")) {
            const sub = token.split(":");
            const head = Number(sub[0]);

            if ((head === 38 || head === 48) && sub[1] === "5" && sub[2] !== undefined) {
                const css = color256ToCss(Number(sub[2]));

                if (head === 38) {
                    state.fg = css;
                } else {
                    state.bg = css;
                }

                continue;
            }

            if ((head === 38 || head === 48) && sub[1] === "2") {
                const offset = sub.length >= 6 ? 3 : 2;
                const r = Number(sub[offset] ?? 0);
                const g = Number(sub[offset + 1] ?? 0);
                const b = Number(sub[offset + 2] ?? 0);
                const css = `rgb(${r}, ${g}, ${b})`;

                if (head === 38) {
                    state.fg = css;
                } else {
                    state.bg = css;
                }

                continue;
            }
        }

        const code = token === "" ? 0 : Number(token);

        if (code === 0) {
            Object.assign(state, defaultState());
        } else if (code === 1) {
            state.bold = true;
        } else if (code === 2) {
            state.dim = true;
        } else if (code === 3) {
            state.italic = true;
        } else if (code === 4) {
            state.underline = true;
        } else if (code === 7) {
            state.inverse = true;
        } else if (code === 9) {
            state.strike = true;
        } else if (code === 22) {
            state.bold = false;
            state.dim = false;
        } else if (code === 23) {
            state.italic = false;
        } else if (code === 24) {
            state.underline = false;
        } else if (code === 27) {
            state.inverse = false;
        } else if (code === 29) {
            state.strike = false;
        } else if (code >= 30 && code <= 37) {
            state.fg = `var(--c${code - 30})`;
        } else if (code === 39) {
            state.fg = undefined;
        } else if (code >= 40 && code <= 47) {
            state.bg = `var(--c${code - 40})`;
        } else if (code === 49) {
            state.bg = undefined;
        } else if (code >= 90 && code <= 97) {
            state.fg = `var(--c${code - 90 + 8})`;
        } else if (code >= 100 && code <= 107) {
            state.bg = `var(--c${code - 100 + 8})`;
        } else if (code === 38 || code === 48) {
            const mode = Number(parts[i + 1]);

            if (mode === 5 && parts[i + 2] !== undefined) {
                const css = color256ToCss(Number(parts[i + 2]));

                if (code === 38) {
                    state.fg = css;
                } else {
                    state.bg = css;
                }

                i += 2;
            } else if (mode === 2 && parts[i + 4] !== undefined) {
                const r = Number(parts[i + 2]);
                const g = Number(parts[i + 3]);
                const b = Number(parts[i + 4]);
                const css = `rgb(${r}, ${g}, ${b})`;

                if (code === 38) {
                    state.fg = css;
                } else {
                    state.bg = css;
                }

                i += 4;
            }
        }
    }
}

function styleForState(state: SgrState): { cls: string; style: string } {
    const classes: string[] = [];
    const styles: string[] = [];

    if (state.bold) {
        classes.push(`${ANSI_16_CLASS_PREFIX}-b`);
    }

    if (state.dim) {
        classes.push(`${ANSI_16_CLASS_PREFIX}-d`);
    }

    if (state.italic) {
        classes.push(`${ANSI_16_CLASS_PREFIX}-i`);
    }

    if (state.underline) {
        classes.push(`${ANSI_16_CLASS_PREFIX}-u`);
    }

    if (state.strike) {
        classes.push(`${ANSI_16_CLASS_PREFIX}-s`);
    }

    let fg = state.fg;
    let bg = state.bg;

    if (state.inverse) {
        const nextFg = bg ?? "var(--term-bg)";
        const nextBg = fg ?? "var(--term-fg)";

        fg = nextFg;
        bg = nextBg;
    }

    if (fg !== undefined) {
        styles.push(`color:${fg}`);
    }

    if (bg !== undefined) {
        styles.push(`background-color:${bg}`);
    }

    return { cls: classes.join(" "), style: styles.join(";") };
}

function ansiToHtml(ansi: string, rows: number): string {
    const rawLines = ansi.replace(/\r\n/g, "\n").split("\n");
    const lines = rawLines.slice(0, rows);

    while (lines.length < rows) {
        lines.push("");
    }

    const state = defaultState();
    const outLines: string[] = [];

    for (const line of lines) {
        let html = "";
        let idx = 0;

        while (idx < line.length) {
            const esc = line.indexOf("\x1b", idx);
            const chunk = esc === -1 ? line.slice(idx) : line.slice(idx, esc);

            if (chunk.length > 0) {
                const { cls, style } = styleForState(state);

                if (cls === "" && style === "") {
                    html += escapeHtml(chunk);
                } else {
                    const clsAttr = cls === "" ? "" : ` class="${cls}"`;
                    const styleAttr = style === "" ? "" : ` style="${style}"`;

                    html += `<span${clsAttr}${styleAttr}>${escapeHtml(chunk)}</span>`;
                }
            }

            if (esc === -1) {
                break;
            }

            const next = line[esc + 1];

            if (next === "[") {
                const match = /^\x1b\[([0-9:;?]*)([ -/]*[@-~])/.exec(line.slice(esc));

                if (match !== null) {
                    if (match[2] === "m") {
                        applySgr(state, match[1]!);
                    }

                    idx = esc + match[0].length;
                    continue;
                }
            } else if (next === "]") {
                const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(line.slice(esc));

                if (osc !== null) {
                    idx = esc + osc[0].length;
                    continue;
                }
            }

            idx = esc + 1;
        }

        outLines.push(html);
    }

    return outLines.join("\n");
}

// ─── Scenario runner for one pane size ───────────────────────────────────────

async function switchToSession(
    tmuxSession: string,
    query: string,
    expectInScreen: (plain: string) => boolean,
    label: string,
): Promise<{ ansi: string; plain: string }> {
    sendKeys(tmuxSession, "C-o");
    await settlePane(
        tmuxSession,
        (plain) =>
            (plain.includes("/ filter") || plain.includes("Filter:")) && plain.includes("Recent"),
        `open picker for ${label}`,
    );
    sendLiteral(tmuxSession, `/${query}`);
    await settlePane(
        tmuxSession,
        (plain) =>
            plain.includes("Filter:") &&
            plain.toLowerCase().includes(query.toLowerCase().slice(0, 12)),
        `filter picker for ${label}`,
    );
    sendKeys(tmuxSession, "Enter");

    return settlePane(tmuxSession, expectInScreen, label);
}

interface SizeRunHandle {
    size: SizeSpec;
    tmuxSession: string;
    shots: Map<string, CapturedShot>;
}

async function startSizeAndCapturePicker(
    size: SizeSpec,
    manifest: DemoManifest,
    xdgDir: string,
): Promise<SizeRunHandle> {
    const tmuxSession = `pt-shots-${RUN_ID}-${size.id}`;
    const shots = new Map<string, CapturedShot>();

    const record = (scenario: string, cap: { ansi: string; plain: string }) => {
        shots.set(scenario, {
            scenario,
            size: size.id,
            cols: size.cols,
            rows: size.rows,
            ansi: cap.ansi,
            plain: cap.plain,
        });
    };

    const bin = join(REPO_ROOT, "bin", "pocket-tui.js");

    tmux(
        "new-session",
        "-d",
        "-s",
        tmuxSession,
        "-x",
        String(size.cols),
        "-y",
        String(size.rows),
        "-e",
        "TERM=xterm-256color",
        "-e",
        "COLORTERM=truecolor",
        "-e",
        `XDG_CONFIG_HOME=${xdgDir}`,
        "-e",
        `PI_POCKET_URL=${manifest.base}`,
        "-e",
        `PI_POCKET_TOKEN=${manifest.token}`,
        "-e",
        "POCKET_TUI_HERDR=0",
        "-e",
        "POCKET_TUI_THEME=dark",
        "node",
        bin,
    );

    // 0. Start screen (initial startup view)
    const startShot = await settlePane(
        tmuxSession,
        (p) => p.includes("Needs you") && p.includes("Deploy v2.4") && p.includes("Recent"),
        "start",
    );

    record("start", startShot);

    // 1. Full list: Picker (Recent) via `s`
    sendLiteral(tmuxSession, "s");
    const pickerRecent = await settlePane(
        tmuxSession,
        (p) => (p.includes("/ filter") || p.includes("Filter:")) && p.includes("Checkout v2"),
        "picker-recent",
    );

    record("picker-recent", pickerRecent);

    // 2. Picker (Folders)
    sendKeys(tmuxSession, "Tab");
    const pickerFolders = await settlePane(
        tmuxSession,
        (p) =>
            (p.includes("/ filter") || p.includes("Filter:")) &&
            (p.includes("shop-web") || p.includes("/dev/")),
        "picker-folders",
    );

    record("picker-folders", pickerFolders);
    sendKeys(tmuxSession, "Tab");
    await waitForPane(tmuxSession, (p) => p.includes("Today"), "back to Recent");

    // 3. New session overlay (from picker via Ctrl+N)
    sendKeys(tmuxSession, "C-n");
    const newSessionShot = await settlePane(
        tmuxSession,
        (p) => p.includes("New session"),
        "new-session",
    );

    record("new-session", newSessionShot);
    sendKeys(tmuxSession, "Escape");
    await waitForPane(
        tmuxSession,
        (p) => p.includes("/ filter") || p.includes("Filter:"),
        "close new-session",
    );

    return { size, tmuxSession, shots };
}

async function runSizeSessionScenarios(
    handle: SizeRunHandle,
    scratchSessionId: number,
    scratchTitle: string,
): Promise<SizeRunHandle> {
    const { size, tmuxSession, shots } = handle;

    const record = (scenario: string, cap: { ansi: string; plain: string }) => {
        shots.set(scenario, {
            scenario,
            size: size.id,
            cols: size.cols,
            rows: size.rows,
            ansi: cap.ansi,
            plain: cap.plain,
        });
    };

    // 4. Thinking folded + expanded (open "Checkout v2 architecture")
    sendLiteral(tmuxSession, "/Checkout v2");
    await settlePane(
        tmuxSession,
        (p) => p.includes("Checkout v2") && p.includes("Filter:"),
        "filter checkout v2",
    );
    sendKeys(tmuxSession, "Enter");
    const thinkingFolded = await settlePane(
        tmuxSession,
        (p) => p.includes("sameSite") && p.toLowerCase().includes("thought"),
        "thinking-folded",
    );

    record("thinking-folded", thinkingFolded);

    // Expand the thinking block (Ctrl+E expands selected or latest expandable entry)
    sendKeys(tmuxSession, "C-e");
    const thinkingExpanded = await settlePane(
        tmuxSession,
        (p) =>
            p.includes("OAuth callback") ||
            p.includes("cross-site") ||
            p.includes("identity provider") ||
            p.includes("▾ thought"),
        "thinking-expanded",
    );

    record("thinking-expanded", thinkingExpanded);

    // Fold it back so scrolling up for Markdown is clean
    sendKeys(tmuxSession, "C-e");
    await sleep(120);

    // 5. Rich Markdown answer (scroll up in Checkout v2 architecture to show headings/table/code)
    sendKeys(tmuxSession, "PPage");

    if (size.rows <= 30) {
        await sleep(100);
        sendKeys(tmuxSession, "PPage");
    }

    const markdownShot = await settlePane(
        tmuxSession,
        (p) =>
            p.includes("Service Budget") ||
            p.includes("POST /api/cart") ||
            p.includes("safeRedirect") ||
            p.includes("Key Changes") ||
            p.includes("check_slo"),
        "markdown",
    );

    record("markdown", markdownShot);

    // 6. Help overlay
    sendKeys(tmuxSession, "F1");
    const helpShot = await settlePane(
        tmuxSession,
        (p) => p.includes("Keyboard") || p.includes("Help") || p.includes("Ctrl+O"),
        "help",
    );

    record("help", helpShot);
    sendKeys(tmuxSession, "Escape");
    await sleep(120);

    // 7. Model picker
    sendKeys(tmuxSession, "C-l");
    const modelPickerShot = await settlePane(
        tmuxSession,
        (p) => p.includes("faux-1") || p.includes("Model"),
        "model-picker",
    );

    record("model-picker", modelPickerShot);
    sendKeys(tmuxSession, "Escape");
    await sleep(120);

    // 8. Tool calls (folded group + open group)
    const toolsFolded = await switchToSession(
        tmuxSession,
        "Debug checkout",
        (p) =>
            p.includes("▸") &&
            p.includes("1 failed") &&
            (p.includes("502 Bad Gateway") || p.includes("Read 1 file")),
        "tools-folded",
    );

    record("tools-folded", toolsFolded);

    // Open the activity group (Ctrl+E opens the latest folded activity group)
    sendKeys(tmuxSession, "C-e");
    const toolsExpanded = await settlePane(
        tmuxSession,
        (p) => p.includes("▾") && p.includes("bash") && p.includes("edit") && p.includes("✗"),
        "tools-expanded",
    );

    record("tools-expanded", toolsExpanded);

    // 8b. Heavy 45-tool turn (folded + one group open)
    const heavyFolded = await switchToSession(
        tmuxSession,
        "Polish theme",
        (p) =>
            p.includes("▸") &&
            p.includes("2 failed") &&
            p.includes("1 failed") &&
            (p.includes("preview harness") || p.includes("theme palette")),
        "heavy",
    );

    record("heavy", heavyFolded);

    // Open Group 2 (latest activity group) to show short steps and thought line (no repeated web links)
    sendKeys(tmuxSession, "C-e");
    const heavyOpen = await settlePane(
        tmuxSession,
        (p) =>
            (p.includes("browser") || p.includes("bash")) &&
            (p.includes("thought") || p.includes("▾")),
        "heavy-open",
    );

    record("heavy-open", heavyOpen);

    // 8c. Five short turns scrolled so the sticky turn line shows directly under the header
    await switchToSession(
        tmuxSession,
        "Five short turns",
        (p) => p.includes("Turn 5") && p.includes("Turn 5 findings"),
        "open turns session",
    );
    // Jump to top (Turn 1), then scroll down 10 lines (`d`) so Turn 1 pins as the sticky line above Turn 2's band
    sendKeys(tmuxSession, "Tab");
    await sleep(100);
    sendLiteral(tmuxSession, "g");
    await sleep(100);
    sendLiteral(tmuxSession, "d");
    await sleep(120);
    sendKeys(tmuxSession, "Escape");
    const turnsShot = await settlePane(
        tmuxSession,
        (p) => {
            const lines = p.split("\n");

            return (lines[1] ?? "").includes("┃ Turn ") && p.includes("Turn 2:");
        },
        "turns",
    );

    record("turns", turnsShot);

    // 9. Approval waiting
    const approvalShot = await switchToSession(
        tmuxSession,
        "Deploy v2.4",
        (p) => p.includes("rm -rf dist") || p.includes("Allow") || p.includes("approval"),
        "approval",
    );

    record("approval", approvalShot);

    // 10. Ask card waiting
    const askShot = await switchToSession(
        tmuxSession,
        "Rollout strategy",
        (p) => p.includes("Canary 10%") || p.includes("Rollout"),
        "ask",
    );

    record("ask", askShot);

    // 11. Long session scrolled up (earlier entries loading / banner)
    await switchToSession(
        tmuxSession,
        "Long session",
        (p) => p.includes("Checkpoint #110") || p.includes("earlier"),
        "open long session",
    );

    // Scroll quickly toward the top to show earlier-entries banner & loaded older entries
    for (let i = 0; i < 12; i++) {
        sendKeys(tmuxSession, "PPage");
        await sleep(50);
    }

    const longPagingShot = await settlePane(
        tmuxSession,
        (p) => p.includes("earlier") || p.includes("Checkpoint #"),
        "long-paging",
    );

    record("long-paging", longPagingShot);

    // 12. Subagents overlay
    await switchToSession(
        tmuxSession,
        "Auth & perf",
        (p) => p.includes("audit-auth") || p.includes("subagent"),
        "open subagents session",
    );
    sendKeys(tmuxSession, "M-s");
    const subagentsShot = await settlePane(
        tmuxSession,
        (p) => p.includes("audit-auth") && p.includes("perf-check"),
        "subagents",
    );

    record("subagents", subagentsShot);
    sendKeys(tmuxSession, "Escape");
    await sleep(120);

    // 13. Background tasks overlay
    await switchToSession(
        tmuxSession,
        "Canary watcher",
        (p) => p.includes("bg") || p.includes("watcher"),
        "open background session",
    );
    sendKeys(tmuxSession, "M-g");
    const bgShot = await settlePane(
        tmuxSession,
        (p) => p.includes("Background") && (p.includes("running") || p.includes("watch")),
        "background",
    );

    record("background", bgShot);
    sendKeys(tmuxSession, "Escape");
    await sleep(120);

    // 14. Model error session
    const errorShot = await switchToSession(
        tmuxSession,
        "Model error",
        (p) => p.includes("Invalid request") || p.includes("400") || p.includes("failed"),
        "error",
    );

    record("error", errorShot);

    // 15-18. Per-size scratch session (isolated for composer multiline, /, @, and busy queue!)
    await switchToSession(
        tmuxSession,
        scratchTitle,
        (p) => p.includes(scratchTitle.slice(0, 10)) || p.includes(`#${scratchSessionId}`),
        "open scratch session",
    );

    // 15. Slash-command autocomplete
    sendLiteral(tmuxSession, "/m");
    const slashShot = await settlePane(
        tmuxSession,
        (p) => p.includes("/model"),
        "slash-autocomplete",
    );

    record("slash-autocomplete", slashShot);
    sendKeys(tmuxSession, "C-c");
    await sleep(120);

    // 16. @ file completion
    sendLiteral(tmuxSession, "Check @s");
    const atShot = await settlePane(
        tmuxSession,
        (p) => p.includes("src/session.ts") || p.includes("session.ts"),
        "at-files",
    );

    record("at-files", atShot);
    sendKeys(tmuxSession, "C-c");
    await sleep(120);

    // 17. Multi-line composer
    sendLiteral(tmuxSession, "Review the checkout flow:");
    sendKeys(tmuxSession, "C-j");
    sendLiteral(tmuxSession, "1. Check sameSite=lax cookie");
    sendKeys(tmuxSession, "C-j");
    sendLiteral(tmuxSession, "2. Verify 10% canary SLOs");
    const composerShot = await settlePane(
        tmuxSession,
        (p) => p.includes("Review the checkout") && p.includes("canary SLOs"),
        "composer-multiline",
    );

    record("composer-multiline", composerShot);
    sendKeys(tmuxSession, "C-c");
    await sleep(120);

    // 18. Heavy turn paused halfway while Pi still works (live count + single current step)
    sendLiteral(tmuxSession, "heavy-working");
    sendKeys(tmuxSession, "Enter");
    const heavyWorkingShot = await waitForPane(
        tmuxSession,
        (p) => p.includes("2 failed") && p.includes("1 failed") && p.includes("grep -n 'palette'"),
        "heavy-working",
        20_000,
    );

    record("heavy-working", heavyWorkingShot);
    sendKeys(tmuxSession, "Escape");
    await waitForPane(
        tmuxSession,
        (p) => p.includes("● ready"),
        "heavy-working stopped cleanly",
        10_000,
    );

    // 19. Queue while Pi works (submit `slow 10`, queue a follow-up, open queue overlay while still working)
    sendLiteral(tmuxSession, "slow 10");
    sendKeys(tmuxSession, "Enter");
    await waitForPane(
        tmuxSession,
        (p) =>
            p.includes("slow 10") &&
            (p.includes("working") || p.includes("steer") || p.includes("stop")),
        "slow run started",
    );
    sendLiteral(tmuxSession, "Also update the rollout checklist after");
    sendKeys(tmuxSession, "Enter");
    await waitForPane(
        tmuxSession,
        (p) =>
            p.includes("1 queued") ||
            p.includes("queued") ||
            p.includes("↳ steer") ||
            p.includes("↳ queue"),
        "message queued while working",
    );
    sendKeys(tmuxSession, "C-q");
    // Use waitForPane (not settlePane): the working spinner animates every 100ms while Pi is busy.
    const queueShot = await waitForPane(
        tmuxSession,
        (p) => p.includes("Queue (1)") && p.includes("rollout"),
        "queue-working",
    );

    record("queue-working", queueShot);
    sendKeys(tmuxSession, "Escape");
    await sleep(100);
    // Abort the slow run so teardown is crisp
    sendKeys(tmuxSession, "Escape");
    await sleep(100);

    return handle;
}

// ─── HTML gallery generator ──────────────────────────────────────────────────

export function renderGalleryHtml(
    shotsByScenario: ReadonlyMap<string, Map<string, CapturedShot>>,
    generatedAt: string,
): string {
    const navLinks = SCENARIOS.map(
        (s, idx) =>
            `<a href="#s-${s.id}">${String(idx + 1).padStart(2, "0")}. ${escapeHtml(s.title)}</a>`,
    ).join("\n");

    const rowsHtml = SCENARIOS.map((s, idx) => {
        const bySize = shotsByScenario.get(s.id);
        const colsHtml = sizesForScenario(s.id)
            .map((sz) => {
                const shot = bySize?.get(sz.id);
                const body =
                    shot === undefined
                        ? `<div class="missing">Missing capture</div>`
                        : ansiToHtml(shot.ansi, shot.rows);

                const lightCard = s.id === "turns-light" ? ' data-term-scheme="light"' : "";

                return `<div class="shot-card"${lightCard}>
    <div class="shot-head">
        <span class="shot-name">${escapeHtml(s.id)}</span>
        <span class="shot-size">${escapeHtml(sz.label)}</span>
    </div>
    <div class="term-frame">
        <pre class="term" data-cols="${sz.cols}" data-rows="${sz.rows}" style="min-width:${sz.cols}ch;min-height:calc(${sz.rows} * var(--term-lh))">${body}</pre>
    </div>
</div>`;
            })
            .join("\n");

        return `<section class="scenario" id="s-${s.id}">
    <div class="scenario-head">
        <h2><span class="idx">${String(idx + 1).padStart(2, "0")}</span> ${escapeHtml(s.title)}</h2>
        <p>${escapeHtml(s.note)}</p>
    </div>
    <div class="shot-row">
        ${colsHtml}
    </div>
</section>`;
    }).join("\n");

    const totalCaptures = SCENARIOS.reduce((sum, s) => sum + sizesForScenario(s.id).length, 0);

    return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>pocket-tui screenshot gallery</title>
<style>
:root {
    --page-bg: #13141c;
    --page-fg: #c0caf5;
    --muted: #787c99;
    --card-bg: #1a1b26;
    --card-border: #2a2e42;
    --chip-bg: #24283b;
    --accent: #7aa2f7;

    /* Terminal default palette: Tokyo Night Dark */
    --term-bg: #1a1b26;
    --term-fg: #c0caf5;
    --c0: #15161e; --c1: #f7768e; --c2: #9ece6a; --c3: #e0af68;
    --c4: #7aa2f7; --c5: #bb9af7; --c6: #7dcfff; --c7: #a9b1d6;
    --c8: #414868; --c9: #f7768e; --c10: #9ece6a; --c11: #e0af68;
    --c12: #7aa2f7; --c13: #bb9af7; --c14: #7dcfff; --c15: #c0caf5;
}

html[data-theme="light"],
.shot-card[data-term-scheme="light"] {
    --page-bg: #e6e7ed;
    --page-fg: #24283b;
    --muted: #5a607a;
    --card-bg: #f5f5f7;
    --card-border: #cfd3e0;
    --chip-bg: #dfe2ec;
    --accent: #2e7de9;

    /* Terminal default palette: Tokyo Night Day (light terminal check) */
    --term-bg: #f5f5f7;
    --term-fg: #24283b;
    --c0: #e9e9ec; --c1: #f52a65; --c2: #587539; --c3: #8c6c3e;
    --c4: #2e7de9; --c5: #9854f1; --c6: #007197; --c7: #6172b0;
    --c8: #a1a6c5; --c9: #f52a65; --c10: #587539; --c11: #8c6c3e;
    --c12: #2e7de9; --c13: #9854f1; --c14: #007197; --c15: #3760bf;
}

* { box-sizing: border-box; }
body {
    margin: 0;
    padding: 0 20px 60px;
    background: var(--page-bg);
    color: var(--page-fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.45;
}

header.topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 20px;
    margin: 0 -20px 18px;
    background: var(--card-bg);
    border-bottom: 1px solid var(--card-border);
}

header.topbar h1 {
    margin: 0;
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.01em;
}

header.topbar .meta {
    font-size: 12px;
    color: var(--muted);
}

.controls {
    display: flex;
    align-items: center;
    gap: 10px;
}

button.toggle {
    cursor: pointer;
    border: 1px solid var(--card-border);
    background: var(--chip-bg);
    color: var(--page-fg);
    padding: 6px 12px;
    border-radius: 6px;
    font-size: 13px;
    font-weight: 600;
}

button.toggle:hover {
    border-color: var(--accent);
}

nav.toc {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 24px;
}

nav.toc a {
    font-size: 12px;
    text-decoration: none;
    color: var(--page-fg);
    background: var(--chip-bg);
    border: 1px solid var(--card-border);
    padding: 3px 8px;
    border-radius: 5px;
}

nav.toc a:hover {
    border-color: var(--accent);
    color: var(--accent);
}

section.scenario {
    margin-bottom: 34px;
    padding-top: 8px;
    border-top: 1px solid var(--card-border);
}

.scenario-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 10px;
    margin-bottom: 12px;
}

.scenario-head h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
}

.scenario-head .idx {
    color: var(--accent);
    font-variant-numeric: tabular-nums;
    margin-right: 4px;
}

.scenario-head p {
    margin: 0;
    font-size: 13px;
    color: var(--muted);
}

.shot-row {
    display: flex;
    flex-wrap: nowrap;
    gap: 16px;
    overflow-x: auto;
    align-items: flex-start;
    padding-bottom: 6px;
}

.shot-card {
    flex: 0 0 auto;
    background: var(--card-bg);
    border: 1px solid var(--card-border);
    border-radius: 8px;
    overflow: hidden;
}

.shot-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 6px 10px;
    background: var(--chip-bg);
    border-bottom: 1px solid var(--card-border);
    font-size: 12px;
}

.shot-name {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-weight: 600;
}

.shot-size {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
}

.term-frame {
    padding: 10px;
    background: var(--term-bg);
}

pre.term {
    --term-lh: 15px;
    margin: 0;
    padding: 0;
    box-sizing: content-box;
    background: var(--term-bg);
    color: var(--term-fg);
    font-family: "JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    line-height: var(--term-lh);
    white-space: pre;
    overflow: visible;
    font-variant-ligatures: none;
}

.ansi-b { font-weight: 700; }
.ansi-d { opacity: 0.65; }
.ansi-i { font-style: italic; }
.ansi-u { text-decoration: underline; }
.ansi-s { text-decoration: line-through; }
.missing { color: var(--c1); padding: 12px; }
</style>
</head>
<body>
<header class="topbar">
    <div>
        <h1>pocket-tui Screenshot Gallery</h1>
        <div class="meta">${SCENARIOS.length} scenarios (${totalCaptures} captures across 44×30, 80×24, 120×40 + 200×60 home) · Generated ${escapeHtml(generatedAt)}</div>
    </div>
    <div class="controls">
        <button class="toggle" id="theme-toggle" type="button">Switch to Light Terminal</button>
    </div>
</header>
<nav class="toc">
${navLinks}
</nav>
<main>
${rowsHtml}
</main>
<script>
const btn = document.getElementById("theme-toggle");
const root = document.documentElement;
function syncLabel() {
    const light = root.dataset.theme === "light";
    btn.textContent = light ? "Switch to Dark Terminal (Tokyo Night)" : "Switch to Light Terminal";
}
btn.addEventListener("click", () => {
    root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
    syncLabel();
});
syncLabel();
</script>
</body>
</html>
`;
}

// ─── Main orchestrator ───────────────────────────────────────────────────────

async function stopChild(child: ChildProcess | undefined): Promise<void> {
    if (child === undefined || child.exitCode !== null) {
        return;
    }

    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
        const timer = setTimeout(resolveExit, 4000);

        child.once("exit", () => {
            clearTimeout(timer);
            resolveExit();
        });
    });
}

async function captureLightTurns(
    manifest: DemoManifest,
    xdgDir: string,
    activeTmux: string[],
): Promise<Map<string, CapturedShot>> {
    const bin = join(REPO_ROOT, "bin", "pocket-tui.js");
    const shots = new Map<string, CapturedShot>();
    const panes = SIZES.map((sz) => {
        const name = `pt-shots-${RUN_ID}-light-${sz.id}`;

        activeTmux.push(name);
        tmux(
            "new-session",
            "-d",
            "-s",
            name,
            "-x",
            String(sz.cols),
            "-y",
            String(sz.rows),
            "-e",
            "TERM=xterm-256color",
            "-e",
            "COLORTERM=truecolor",
            "-e",
            `XDG_CONFIG_HOME=${xdgDir}`,
            "-e",
            `PI_POCKET_URL=${manifest.base}`,
            "-e",
            `PI_POCKET_TOKEN=${manifest.token}`,
            "-e",
            "POCKET_TUI_HERDR=0",
            "-e",
            "POCKET_TUI_THEME=light",
            "node",
            bin,
            "--session",
            String(manifest.sessions.turns),
        );

        return { sz, name };
    });

    try {
        await Promise.all(
            panes.map(async ({ sz, name }) => {
                await settlePane(
                    name,
                    (p) => p.includes("Turn 5") && p.includes("Turn 5 findings"),
                    `turns-light-open-${sz.id}`,
                );
                sendKeys(name, "Tab");
                await sleep(100);
                sendLiteral(name, "g");
                await sleep(100);
                sendLiteral(name, "d");
                await sleep(120);
                sendKeys(name, "Escape");
                const cap = await settlePane(
                    name,
                    (p) => {
                        const lines = p.split("\n");

                        return (lines[1] ?? "").includes("┃ Turn ") && p.includes("Turn 2:");
                    },
                    `turns-light-${sz.id}`,
                );

                shots.set(sz.id, {
                    scenario: "turns-light",
                    size: sz.id,
                    cols: sz.cols,
                    rows: sz.rows,
                    ansi: cap.ansi,
                    plain: cap.plain,
                });
            }),
        );

        return shots;
    } finally {
        for (const { name } of panes) {
            tmuxQuiet("kill-session", "-t", name);
        }
    }
}

async function captureWidePicker(
    manifest: DemoManifest,
    xdgDir: string,
    activeTmux: string[],
): Promise<CapturedShot> {
    const tmuxSession = `pt-shots-${RUN_ID}-${WIDE_SIZE.id}`;
    const bin = join(REPO_ROOT, "bin", "pocket-tui.js");

    activeTmux.push(tmuxSession);
    tmux(
        "new-session",
        "-d",
        "-s",
        tmuxSession,
        "-x",
        String(WIDE_SIZE.cols),
        "-y",
        String(WIDE_SIZE.rows),
        "-e",
        "TERM=xterm-256color",
        "-e",
        "COLORTERM=truecolor",
        "-e",
        `XDG_CONFIG_HOME=${xdgDir}`,
        "-e",
        `PI_POCKET_URL=${manifest.base}`,
        "-e",
        `PI_POCKET_TOKEN=${manifest.token}`,
        "-e",
        "POCKET_TUI_HERDR=0",
        "-e",
        "POCKET_TUI_THEME=dark",
        "node",
        bin,
    );

    try {
        await waitForPane(
            tmuxSession,
            (p) => p.includes("Needs you") && p.includes("Deploy v2.4"),
            "start-200x60",
        );
        sendLiteral(tmuxSession, "s");
        const cap = await settlePane(
            tmuxSession,
            (p) => (p.includes("/ filter") || p.includes("Filter:")) && p.includes("Checkout v2"),
            "picker-recent-200x60",
        );

        return {
            scenario: "picker-recent",
            size: WIDE_SIZE.id,
            cols: WIDE_SIZE.cols,
            rows: WIDE_SIZE.rows,
            ansi: cap.ansi,
            plain: cap.plain,
        };
    } finally {
        tmuxQuiet("kill-session", "-t", tmuxSession);
    }
}

async function captureEmptyAndQuietHome(
    tmpRoot: string,
    xdgDir: string,
    activeTmux: string[],
    onSpawn: (child: ChildProcess) => void,
): Promise<{
    empty: Map<string, CapturedShot>;
    quiet: Map<string, CapturedShot>;
    startQuiet: Map<string, CapturedShot>;
}> {
    const port = await findFreePort(LOOPBACK);
    const manifestPath = join(tmpRoot, "empty-manifest.json");
    const child = spawn(
        "node",
        [
            join(REPO_ROOT, "test", "tui-demo.ts"),
            String(port),
            LOOPBACK,
            "--empty",
            "--manifest",
            manifestPath,
        ],
        { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );

    onSpawn(child);
    let err = "";

    child.stderr?.on("data", (chunk: Buffer) => {
        err += chunk.toString();
    });

    const bootStart = Date.now();

    while (!existsSync(manifestPath)) {
        if (child.exitCode !== null) {
            throw new Error(`Empty demo server exited (${child.exitCode}):\n${err}`);
        }

        if (Date.now() - bootStart > 20_000) {
            throw new Error(`Timed out waiting for empty demo server:\n${err}`);
        }

        await sleep(80);
    }

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as DemoManifest;
    const bin = join(REPO_ROOT, "bin", "pocket-tui.js");
    const emptyShots = new Map<string, CapturedShot>();
    const quietShots = new Map<string, CapturedShot>();
    const startQuietShots = new Map<string, CapturedShot>();
    const panes = SIZES.map((sz) => {
        const name = `pt-shots-${RUN_ID}-home-${sz.id}`;

        activeTmux.push(name);
        tmux(
            "new-session",
            "-d",
            "-s",
            name,
            "-x",
            String(sz.cols),
            "-y",
            String(sz.rows),
            "-e",
            "TERM=xterm-256color",
            "-e",
            "COLORTERM=truecolor",
            "-e",
            `XDG_CONFIG_HOME=${xdgDir}`,
            "-e",
            `PI_POCKET_URL=${manifest.base}`,
            "-e",
            `PI_POCKET_TOKEN=${manifest.token}`,
            "-e",
            "POCKET_TUI_HERDR=0",
            "node",
            bin,
        );

        return { sz, name };
    });

    try {
        await Promise.all(
            panes.map(async ({ sz, name }) => {
                await waitForPane(
                    name,
                    (p) => p.includes("No sessions yet") && p.includes("new session"),
                    `empty-start-${sz.id}`,
                );
                sendLiteral(name, "s");
                const cap = await settlePane(
                    name,
                    (p) =>
                        p.includes("No sessions yet") &&
                        p.includes("new session") &&
                        p.includes("Recent / Folders"),
                    `home-empty-${sz.id}`,
                );

                emptyShots.set(sz.id, {
                    scenario: "home-empty",
                    size: sz.id,
                    cols: sz.cols,
                    rows: sz.rows,
                    ansi: cap.ansi,
                    plain: cap.plain,
                });
            }),
        );

        const client = new PocketClient(manifest.base, manifest.token);

        await client.createSession({
            cwd: manifest.folders.pocketOps,
            title: "Canary rollout checklist",
        });
        await client.createSession({
            cwd: manifest.folders.apiCore,
            title: "Rate limiter tuning",
        });
        await client.createSession({
            cwd: manifest.folders.shopWeb,
            title: "Checkout v2 architecture",
        });

        await Promise.all(
            panes.map(async ({ sz, name }) => {
                const cap = await settlePane(
                    name,
                    (p) => p.includes("All quiet") && p.includes("Checkout v2"),
                    `home-quiet-${sz.id}`,
                );

                quietShots.set(sz.id, {
                    scenario: "home-quiet",
                    size: sz.id,
                    cols: sz.cols,
                    rows: sz.rows,
                    ansi: cap.ansi,
                    plain: cap.plain,
                });

                // Press Esc on full list to return to the calm start screen (start-quiet).
                sendKeys(name, "Escape");
                const startCap = await settlePane(
                    name,
                    (p) =>
                        p.includes("Recent") &&
                        p.includes("Checkout v2") &&
                        !p.includes("Recent / Folders"),
                    `start-quiet-${sz.id}`,
                );

                startQuietShots.set(sz.id, {
                    scenario: "start-quiet",
                    size: sz.id,
                    cols: sz.cols,
                    rows: sz.rows,
                    ansi: startCap.ansi,
                    plain: startCap.plain,
                });
            }),
        );

        return { empty: emptyShots, quiet: quietShots, startQuiet: startQuietShots };
    } finally {
        for (const { name } of panes) {
            tmuxQuiet("kill-session", "-t", name);
        }

        await stopChild(child);
    }
}

async function main(): Promise<void> {
    const outDir = resolve(process.argv[2] ?? "/tmp/tui-shots");
    const t0 = Date.now();
    const tmpRoot = mkdtempSync(join(tmpdir(), "pt-shots-"));
    const xdgDir = join(tmpRoot, "xdg");
    const manifestPath = join(tmpRoot, "demo-manifest.json");

    mkdirSync(xdgDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    const port = await findFreePort(LOOPBACK);
    let demoChild: ChildProcess | undefined;
    let emptyChild: ChildProcess | undefined;
    const activeTmux: string[] = [];

    try {
        console.log(`[tui-shots] Starting demo server on http://${LOOPBACK}:${port} ...`);
        demoChild = spawn(
            "node",
            [
                join(REPO_ROOT, "test", "tui-demo.ts"),
                String(port),
                LOOPBACK,
                "--manifest",
                manifestPath,
            ],
            { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
        );

        let demoErr = "";

        demoChild.stderr?.on("data", (chunk: Buffer) => {
            demoErr += chunk.toString();
        });

        const bootStart = Date.now();

        while (!existsSync(manifestPath)) {
            if (demoChild.exitCode !== null) {
                throw new Error(`Demo server exited (${demoChild.exitCode}):\n${demoErr}`);
            }

            if (Date.now() - bootStart > 45_000) {
                throw new Error(`Timed out waiting for demo server:\n${demoErr}`);
            }

            await sleep(100);
        }

        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as DemoManifest;
        const client = new PocketClient(manifest.base, manifest.token);

        console.log(
            `[tui-shots] Demo server ready in ${((Date.now() - t0) / 1000).toFixed(1)}s. Capturing picker & new-session across 3 sizes (+ 200x60 home)...`,
        );

        const [pickerHandles, wideHomeShot] = await Promise.all([
            Promise.all(
                SIZES.map((sz) => {
                    activeTmux.push(`pt-shots-${RUN_ID}-${sz.id}`);

                    return startSizeAndCapturePicker(sz, manifest, xdgDir);
                }),
            ),
            captureWidePicker(manifest, xdgDir, activeTmux),
        ]);

        // Create per-size scratch sessions AFTER picker shots so the picker gallery stays uncluttered.
        const scratches = await Promise.all(
            pickerHandles.map(async (handle) => {
                const title = `Scratch ${handle.size.id}`;
                const created = await client.createSession({
                    cwd: manifest.folders.shopWeb,
                    title,
                });

                return { handle, id: created.id, title };
            }),
        );

        console.log(
            `[tui-shots] Running remaining session & overlay scenarios across 3 sizes in parallel...`,
        );

        const handles = await Promise.all(
            scratches.map((item) => runSizeSessionScenarios(item.handle, item.id, item.title)),
        );

        console.log(`[tui-shots] Capturing turns-light across 3 sizes...`);
        const lightTurnsShots = await captureLightTurns(manifest, xdgDir, activeTmux);

        // Now stop the demo server so all 3 sizes show the real "lost connection" state!
        console.log(
            `[tui-shots] Stopping demo server to capture lost-connection across all 3 sizes...`,
        );
        await stopChild(demoChild);

        await Promise.all(
            handles.map(async (handle) => {
                const lost = await settlePane(
                    handle.tmuxSession,
                    (p) =>
                        p.includes("reconnecting") ||
                        p.includes("Reconnecting") ||
                        p.includes("connecting…") ||
                        p.includes("disconnected") ||
                        p.includes("offline"),
                    "lost-connection",
                    12_000,
                    1,
                    100,
                );

                handle.shots.set("lost-connection", {
                    scenario: "lost-connection",
                    size: handle.size.id,
                    cols: handle.size.cols,
                    rows: handle.size.rows,
                    ansi: lost.ansi,
                    plain: lost.plain,
                });
            }),
        );

        console.log(`[tui-shots] Capturing home-empty and home-quiet across 3 sizes...`);
        const extraHome = await captureEmptyAndQuietHome(tmpRoot, xdgDir, activeTmux, (child) => {
            emptyChild = child;
        });

        const byScenario = new Map<string, Map<string, CapturedShot>>();

        for (const handle of handles) {
            for (const [scenarioId, shot] of handle.shots) {
                let row = byScenario.get(scenarioId);

                if (row === undefined) {
                    row = new Map();
                    byScenario.set(scenarioId, row);
                }

                row.set(handle.size.id, shot);
            }
        }

        byScenario.get("picker-recent")?.set(wideHomeShot.size, wideHomeShot);
        byScenario.set("turns-light", lightTurnsShots);
        byScenario.set("home-empty", extraHome.empty);
        byScenario.set("home-quiet", extraHome.quiet);
        byScenario.set("start-quiet", extraHome.startQuiet);

        const generatedAt = new Date().toISOString();
        const html = renderGalleryHtml(byScenario, generatedAt);
        const galleryPath = join(outDir, "index.html");

        writeFileSync(galleryPath, html, "utf8");

        const summaryDump = SCENARIOS.map((s) => ({
            ...s,
            captures: sizesForScenario(s.id).map((sz) => {
                const shot = byScenario.get(s.id)?.get(sz.id);

                return {
                    size: sz.id,
                    cols: sz.cols,
                    rows: sz.rows,
                    plain: shot?.plain ?? "",
                };
            }),
        }));

        writeFileSync(join(outDir, "shots.json"), JSON.stringify(summaryDump, null, 2), "utf8");

        const totalCaptures = SCENARIOS.reduce((sum, s) => sum + sizesForScenario(s.id).length, 0);
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

        console.log(`[tui-shots] Wrote ${totalCaptures} captures to ${galleryPath} in ${elapsed}s`);
    } finally {
        for (const name of activeTmux) {
            tmuxQuiet("kill-session", "-t", name);
        }

        // Stop only our private tmux server on `TMUX_SOCKET` and unlink its socket file so no stray socket remains.
        tmuxQuiet("kill-server");

        try {
            const tmuxDir = join(
                process.env.TMUX_TMPDIR || "/tmp",
                `tmux-${process.getuid?.() ?? 1000}`,
            );

            rmSync(join(tmuxDir, TMUX_SOCKET), { force: true });
        } catch {
            // Best-effort socket cleanup.
        }

        await stopChild(demoChild);
        await stopChild(emptyChild);

        try {
            rmSync(tmpRoot, { recursive: true, force: true });
        } catch {
            // Best-effort temp cleanup.
        }
    }
}

if (
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
    await main();
}
