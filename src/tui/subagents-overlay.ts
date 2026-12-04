/**
 * Subagents list overlay (`Alt+S` or `/subagents`) and read-only subagent transcript reader overlay.
 * Reads the exact same `view.subagents` data and `/api/events` stream that the web app uses.
 */
import { type Component, type Focusable, type Markdown, matchesKey } from "@earendil-works/pi-tui";
import type { PocketTransport } from "./client.ts";
import { renderRow } from "./entries.ts";
import { ago, spread, truncate } from "./format.ts";
import { Live } from "./live.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine } from "./sanitize.ts";
import { type SubagentSummary, transcript } from "./state.ts";
import { theme, type TuiTheme } from "./theme.ts";

export type SubagentStateKind = "waiting" | "working" | "limited" | "failed" | "stopped" | "done";

/** Determine a subagent's display state badge (pure, unit-testable). */
export function subagentState(agent: SubagentSummary): {
    kind: SubagentStateKind;
    icon: string;
    label: string;
} {
    if (agent.waiting === true) {
        return { kind: "waiting", icon: "!", label: "waits" };
    }

    if (agent.limited !== undefined) {
        return { kind: "limited", icon: "◐", label: "limited" };
    }

    if (agent.busy || agent.reporting === true) {
        return { kind: "working", icon: "●", label: agent.reporting ? "reporting" : "working" };
    }

    if (agent.stopped === true) {
        return { kind: "stopped", icon: "■", label: "stopped" };
    }

    if (agent.failed === true) {
        return { kind: "failed", icon: "✗", label: "failed" };
    }

    return { kind: "done", icon: "✓", label: "done" };
}

function styledSubagentState(kind: SubagentStateKind, text: string, t: TuiTheme): string {
    switch (kind) {
        case "waiting":
            return t.magenta(t.bold(text));

        case "working":
            return t.accent(text);

        case "limited":
            return t.warning(text);

        case "failed":
            return t.danger(text);

        case "stopped":
            return t.muted(text);

        case "done":
            return t.success(text);
    }
}

/** Lists this session's subagents with their live state; press Enter to inspect a subagent's transcript read-only. */
export class SubagentsOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #getSubagents: () => readonly SubagentSummary[];
    readonly #onOpen: (agent: SubagentSummary) => void;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    #cursor = 0;

    constructor(options: {
        getSubagents: () => readonly SubagentSummary[];
        onOpen: (agent: SubagentSummary) => void;
        onClose: () => void;
        onRender: () => void;
    }) {
        this.#getSubagents = options.getSubagents;
        this.#onOpen = options.onOpen;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
    }

    handleInput(data: string): void {
        const list = this.#getSubagents();

        if (matchesKey(data, "escape") || data === "q") {
            this.#onClose();
        } else if (matchesKey(data, "up") || data === "k") {
            this.#cursor = Math.max(0, this.#cursor - 1);
            this.#onRender();
        } else if (matchesKey(data, "down") || data === "j") {
            this.#cursor = Math.min(Math.max(0, list.length - 1), this.#cursor + 1);
            this.#onRender();
        } else if (matchesKey(data, "enter")) {
            const agent = list[Math.min(this.#cursor, Math.max(0, list.length - 1))];

            if (agent !== undefined) {
                this.#onOpen(agent);
            }
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const list = this.#getSubagents();

        this.#cursor = Math.min(this.#cursor, Math.max(0, list.length - 1));

        if (list.length === 0) {
            return frameBox(
                "Subagents",
                [theme.muted("No subagents in this session.")],
                width,
                "Esc close",
            );
        }

        const now = Date.now();
        const body: string[] = [];

        list.forEach((agent, idx) => {
            const here = idx === this.#cursor;
            const st = subagentState(agent);
            const mark = styledSubagentState(st.kind, st.icon, theme);
            const safeName = sanitizeLine(agent.name);
            const name = here ? theme.accent(theme.bold(safeName)) : theme.bold(safeName);
            const model =
                agent.runsOn !== undefined && inner >= 46
                    ? ` ${theme.faint(sanitizeLine(agent.runsOn.name))}`
                    : "";
            const stateLabel = styledSubagentState(st.kind, st.label, theme);
            const when =
                agent.answeredAt !== undefined || agent.askedAt !== undefined
                    ? ` ${theme.faint(ago(agent.answeredAt ?? agent.askedAt!, now))}`
                    : "";

            body.push(
                spread(
                    `${here ? theme.accent("›") : " "} ${mark} ${name}${model}`,
                    `${stateLabel}${when}`,
                    inner,
                ),
            );

            if (agent.asked !== undefined && agent.asked.trim() !== "") {
                const summary = sanitizeLine(agent.asked.replace(/\s+/g, " ").trim());

                body.push(truncate(`    ${theme.muted(summary)}`, inner));
            } else if (agent.error !== undefined && agent.error !== "") {
                body.push(truncate(`    ${theme.danger(sanitizeLine(agent.error))}`, inner));
            }
        });

        return frameBox(`Subagents (${list.length})`, body.slice(0, 18), width, [
            "Enter read",
            "Esc close",
            "↑↓ move",
        ]);
    }
}

/** Read-only scrollable viewer for one subagent's live transcript. */
export class SubagentTranscriptOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #agent: SubagentSummary;
    readonly #live: Live;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #markdown = new Map<string, Markdown>();
    #scroll = 0;
    #followEnd = true;
    #lastHeight = 0;

    constructor(options: {
        client: PocketTransport;
        agent: SubagentSummary;
        onClose: () => void;
        onRender: () => void;
    }) {
        this.#agent = options.agent;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#live = new Live(options.client);
        this.#live.onChange = () => this.#onRender();
        this.#live.open(options.agent.conversationId);
    }

    dispose(): void {
        this.#live.stop();
    }

    handleInput(data: string): void {
        if (matchesKey(data, "escape") || data === "q") {
            this.dispose();
            this.#onClose();
        } else if (matchesKey(data, "up") || data === "k") {
            this.#followEnd = false;
            this.#scroll = Math.max(0, this.#scroll - 1);
            this.#onRender();
        } else if (matchesKey(data, "down") || data === "j") {
            this.#scroll++;
            this.#onRender();
        } else if (matchesKey(data, "pageUp")) {
            this.#followEnd = false;
            this.#scroll = Math.max(0, this.#scroll - 14);
            this.#onRender();
        } else if (matchesKey(data, "pageDown")) {
            this.#scroll += 14;
            this.#onRender();
        } else if (matchesKey(data, "home") || data === "g") {
            this.#followEnd = false;
            this.#scroll = 0;
            this.#onRender();
        } else if (matchesKey(data, "end") || data === "G") {
            this.#followEnd = true;
            this.#scroll = Math.max(0, this.#lastHeight);
            this.#onRender();
        }
    }

    invalidate(): void {
        this.#markdown.clear();
    }

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const view = this.#live.state.view;
        const maxVisible = 20;

        if (view === undefined) {
            const msg = sanitizeLine(this.#live.state.missing ?? "Loading subagent transcript…");

            return frameBox(
                `Subagent: ${sanitizeLine(this.#agent.name)} (read-only)`,
                [theme.muted(msg)],
                width,
                "Esc back",
            );
        }

        const rows = transcript(view, this.#live.client.base);
        const allLines: string[] = [];

        for (const row of rows) {
            allLines.push(
                ...renderRow(row, inner, {
                    me: this.#live.state.me?.name ?? "",
                    multiplayer: false,
                    markdownCache: this.#markdown,
                    selected: false,
                    expanded: false,
                    tick: 0,
                }),
            );
        }

        this.#lastHeight = allLines.length;
        const maxScroll = Math.max(0, allLines.length - maxVisible);

        if (this.#followEnd || this.#scroll >= maxScroll) {
            this.#scroll = maxScroll;
            this.#followEnd = true;
        }

        const visible =
            allLines.length === 0
                ? [theme.muted("No messages yet.")]
                : allLines.slice(this.#scroll, this.#scroll + maxVisible);
        const stateTag = view.live.busy ? "working" : "idle";
        const pos = maxScroll > 0 ? ` (${this.#scroll + 1}/${maxScroll + 1})` : "";

        return frameBox(
            `Subagent: ${this.#agent.name} · ${stateTag} (read-only)`,
            visible,
            width,
            `↑↓/PgUp/PgDn scroll · Esc back${pos}`,
        );
    }
}
