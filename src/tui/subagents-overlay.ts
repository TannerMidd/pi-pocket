/**
 * Subagents list overlay (`Alt+S` or `/subagents`) and scrollable subagent transcript reader overlay.
 * Uses the shared `ScrollableList` viewport (finding 22) and offers an explicit `o` open-session action so the person
 * can jump directly into a child subagent's session to answer its waiting approvals (finding 23).
 */
import {
    type Component,
    type Focusable,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import type { PocketTransport } from "./client.ts";
import { ago, spread, truncate } from "./format.ts";
import { ScrollableList } from "./list-view.ts";
import { Live } from "./live.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { Scope } from "./scope.ts";
import { type SessionView, type SubagentSummary, transcriptParts } from "./state.ts";
import { theme, type TuiTheme } from "./theme.ts";
import { TranscriptView } from "./transcript.ts";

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

/** Lists this session's subagents inside `ScrollableList`; Enter reads live transcript, `o` opens its session. */
export class SubagentsOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #getSubagents: () => readonly SubagentSummary[];
    readonly #onOpen: (agent: SubagentSummary) => void;
    readonly #onOpenSession: ((agent: SubagentSummary) => void) | undefined;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #onSelectionVanished: (() => void) | undefined;
    readonly #maxHeight: () => number;
    readonly #list = new ScrollableList<SubagentSummary>();

    constructor(options: {
        getSubagents: () => readonly SubagentSummary[];
        onOpen: (agent: SubagentSummary) => void;
        onOpenSession?: (agent: SubagentSummary) => void;
        onClose: () => void;
        onRender: () => void;
        onSelectionVanished?: () => void;
        maxHeight?: () => number;
    }) {
        this.#getSubagents = options.getSubagents;
        this.#onOpen = options.onOpen;
        this.#onOpenSession = options.onOpenSession;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#onSelectionVanished = options.onSelectionVanished;
        this.#maxHeight = options.maxHeight ?? (() => 16);
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);
        const list = this.#getSubagents();
        const getId = (agent: SubagentSummary) => String(agent.conversationId);

        if (matchesKey(data, "escape") || data === "q") {
            if (!repeat) {
                this.#onClose();
            }

            return;
        }

        if (this.#list.handleNavigation(data, list, getId)) {
            this.#onRender();

            return;
        }

        if (repeat) {
            return;
        }

        if ((data === "o" && this.#onOpenSession !== undefined) || matchesKey(data, "enter")) {
            const resolved = this.#list.resolvePresented(list, getId);

            if (resolved.status === "vanished") {
                this.#onSelectionVanished?.();
                this.#onRender();

                return;
            }

            if (resolved.status === "empty") {
                return;
            }

            if (data === "o" && this.#onOpenSession !== undefined) {
                this.#onOpenSession(resolved.item);
            } else {
                this.#onOpen(resolved.item);
            }
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const list = this.#getSubagents();

        if (list.length === 0) {
            return frameBox(
                "Subagents",
                [theme.muted("No subagents in this session.")],
                width,
                "Esc close",
            );
        }

        const now = Date.now();
        const view = this.#list.render(list, {
            getId: (agent) => String(agent.conversationId),
            maxLines: Math.max(3, this.#maxHeight()),
            renderItem: (agent, here) => {
                const lines: string[] = [];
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

                lines.push(
                    spread(
                        `${here ? theme.accent("›") : " "} ${mark} ${name}${model}`,
                        `${stateLabel}${when}`,
                        inner,
                    ),
                );

                if (agent.waiting === true && agent.approval !== undefined) {
                    const detail = sanitizeLine(
                        `${agent.approval.tool}: ${agent.approval.subject}`,
                    );

                    lines.push(
                        truncate(`    ${theme.warning(`! needs approval: ${detail}`)}`, inner),
                    );
                } else if (agent.asked !== undefined && agent.asked.trim() !== "") {
                    const summary = sanitizeLine(agent.asked.replace(/\s+/g, " ").trim());

                    lines.push(truncate(`    ${theme.muted(summary)}`, inner));
                } else if (agent.error !== undefined && agent.error !== "") {
                    lines.push(truncate(`    ${theme.danger(sanitizeLine(agent.error))}`, inner));
                }

                return lines;
            },
        });

        const selectedWaiting = view.selected?.waiting === true;
        const footer = [
            ...(this.#onOpenSession !== undefined
                ? [selectedWaiting ? "o open & answer" : "o open session"]
                : []),
            "Enter read",
            "Esc close",
            ...(view.scrollInfo === "" ? [] : [view.scrollInfo]),
        ];

        return frameBox(`Subagents (${list.length})`, view.lines, width, footer);
    }
}

/** Scrollable viewer for one subagent's live transcript, reusing `TranscriptView`'s virtualized line source. */
export class SubagentTranscriptOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #agent: SubagentSummary;
    readonly #live: Live;
    readonly #transcript = new TranscriptView();
    readonly #onOpenSession: (() => void) | undefined;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #maxHeight: () => number;
    #lastView: SessionView | undefined;
    #scroll = 0;
    #followEnd = true;
    #lastHeight = 0;

    constructor(options: {
        client: PocketTransport;
        agent: SubagentSummary;
        scope?: Scope;
        onOpenSession?: () => void;
        onClose: () => void;
        onRender: () => void;
        maxHeight?: () => number;
    }) {
        this.#agent = options.agent;
        this.#onOpenSession = options.onOpenSession;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#maxHeight = options.maxHeight ?? (() => 18);
        this.#transcript.getViewport = () => ({
            scrollTop: this.#scroll,
            viewportHeight: Math.max(4, this.#maxHeight()),
            followingEnd: this.#followEnd,
        });
        this.#live = new Live(options.client);
        this.#live.onChange = () => this.#onRender();
        this.#live.open(options.agent.conversationId);
        options.scope?.onClose(() => this.dispose());
    }

    dispose(): void {
        this.#live.stop();
    }

    handleInput(data: string): void {
        const page = Math.max(5, Math.floor(this.#maxHeight() * 0.75));

        if (matchesKey(data, "escape") || data === "q") {
            this.dispose();
            this.#onClose();
        } else if (data === "o" && this.#onOpenSession !== undefined) {
            this.dispose();
            this.#onOpenSession();
        } else if (matchesKey(data, "up") || data === "k") {
            this.#followEnd = false;
            this.#scroll = Math.max(0, this.#scroll - 1);
            this.#onRender();
        } else if (matchesKey(data, "down") || data === "j") {
            this.#scroll++;
            this.#onRender();
        } else if (matchesKey(data, "pageUp") || data === "u") {
            this.#followEnd = false;
            this.#scroll = Math.max(0, this.#scroll - page);
            this.#onRender();
        } else if (matchesKey(data, "pageDown") || data === "d") {
            this.#scroll += page;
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
        this.#transcript.invalidate();
    }

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const view = this.#live.state.view;
        const maxVisible = Math.max(4, this.#maxHeight());

        if (view === undefined) {
            const msg = sanitizeLine(this.#live.state.missing ?? "Loading subagent transcript…");

            return frameBox(
                `Subagent: ${sanitizeLine(this.#agent.name)}`,
                [theme.muted(msg)],
                width,
                [...(this.#onOpenSession !== undefined ? ["o open session"] : []), "Esc back"],
            );
        }

        if (view !== this.#lastView) {
            this.#lastView = view;
            this.#transcript.me = this.#live.state.me?.name ?? "";
            const parts = transcriptParts(view, this.#live.client.base);

            this.#transcript.setParts(
                parts.committed,
                parts.live,
                parts.committedOverrides,
                parts.overrideVersion,
            );
        }

        const banner =
            view.approvals.length > 0
                ? [
                      theme.warning(
                          `! ${view.approvals.length} pending approval${view.approvals.length === 1 ? "" : "s"} — press o to open session and answer`,
                      ),
                  ]
                : [];
        const lines = this.#transcript.render(inner);
        const total = banner.length + lines.length;

        this.#lastHeight = total;
        const maxScroll = Math.max(0, total - maxVisible);

        if (this.#followEnd || this.#scroll >= maxScroll) {
            this.#scroll = maxScroll;
            this.#followEnd = true;
        }

        const visible: string[] = [];

        if (total === 0) {
            visible.push(theme.muted("No messages yet."));
        } else {
            const end = Math.min(total, this.#scroll + maxVisible);

            for (let idx = this.#scroll; idx < end; idx++) {
                visible.push(
                    idx < banner.length ? banner[idx]! : (lines[idx - banner.length] ?? ""),
                );
            }
        }

        const stateTag = view.approvals.length > 0 ? "waits" : view.live.busy ? "working" : "idle";
        const pos = maxScroll > 0 ? `${this.#scroll + 1}/${maxScroll + 1}` : "";
        const footer = [
            ...(this.#onOpenSession !== undefined
                ? [view.approvals.length > 0 ? "o open & answer" : "o open session"]
                : []),
            "↑↓ scroll",
            "Esc back",
            ...(pos === "" ? [] : [pos]),
        ];

        return frameBox(
            `Subagent: ${sanitizeLine(this.#agent.name)} · ${stateTag}`,
            visible,
            width,
            footer,
        );
    }
}
