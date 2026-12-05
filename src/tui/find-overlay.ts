/**
 * Loaded-transcript search overlay (`/find`): searches user/assistant messages, thoughts, tool calls,
 * and shell/command entries case-insensitively inside our shared `ScrollableList`, and jumps directly to the
 * selected entry in the transcript.
 */
import {
    type Component,
    type Focusable,
    Input,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import { spread, truncate } from "./format.ts";
import { ScrollableList } from "./list-view.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine } from "./sanitize.ts";
import { type Row, rowCopyText } from "./row-helpers.ts";
import { theme } from "./theme.ts";

export interface FindMatch {
    row: Row;
    rowIndex: number;
    label: string;
    snippet: string;
}

/** Search loaded transcript `rows` for `query` (case-insensitive substring match), newest or natural order. */
export function findTranscriptMatches(rows: readonly Row[], query: string): FindMatch[] {
    const needle = query.trim().toLowerCase();

    if (needle === "") {
        return [];
    }

    const matches: FindMatch[] = [];

    const seenKeys = new Set<string>();

    const addMatch = (row: Row, rowIndex: number) => {
        if (seenKeys.has(row.key)) {
            return;
        }

        const text = rowCopyText(row);
        const lower = text.toLowerCase();
        const at = lower.indexOf(needle);

        if (at === -1) {
            return;
        }

        seenKeys.add(row.key);
        const flat = sanitizeLine(text.replace(/\s+/g, " "));
        const snippetStart = Math.max(0, at - 24);
        const rawSnippet = flat.slice(snippetStart, snippetStart + 120);
        const snippet = snippetStart > 0 ? `…${rawSnippet}` : rawSnippet;
        const label =
            row.kind === "call"
                ? row.name
                : row.kind === "activity"
                  ? row.loneThought
                      ? "thinking"
                      : "activity"
                  : row.kind === "user"
                    ? "you"
                    : row.kind === "assistant"
                      ? "pi"
                      : row.kind;

        matches.push({ row, rowIndex, label, snippet });
    };

    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;

        if (row.kind === "activity") {
            if (row.loneThought) {
                addMatch(row, i);
                continue;
            }

            // Search each step inside the group (even when folded) so jumping opens the group straight to the step.
            const before = matches.length;

            for (let j = 0; j < row.steps.length; j++) {
                addMatch(row.steps[j]!, i);
            }

            if (matches.length === before) {
                addMatch(row, i);
            }

            continue;
        }

        addMatch(row, i);
    }

    return matches;
}

export class FindOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #getRows: () => readonly Row[];
    readonly #onJump: (row: Row) => void;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #onSelectionVanished: (() => void) | undefined;
    readonly #maxHeight: () => number;
    readonly #input: Input;
    readonly #list = new ScrollableList<FindMatch>();
    #cachedMatches: { rows: readonly Row[]; query: string; matches: FindMatch[] } | undefined;

    constructor(options: {
        getRows: () => readonly Row[];
        initialQuery?: string;
        onJump: (row: Row) => void;
        onClose: () => void;
        onRender: () => void;
        onSelectionVanished?: () => void;
        maxHeight?: () => number;
    }) {
        this.#getRows = options.getRows;
        this.#onJump = options.onJump;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#onSelectionVanished = options.onSelectionVanished;
        this.#maxHeight = options.maxHeight ?? (() => 12);
        this.#input = new Input({
            prompt: "Find: ",
            placeholder: "search loaded transcript…",
        });

        if (options.initialQuery !== undefined && options.initialQuery !== "") {
            this.#input.setValue(sanitizeLine(options.initialQuery));
        }

        this.#input.focused = true;
        this.#input.onEscape = () => this.#onClose();
        this.#input.onSubmit = () => this.#jumpSelected();
    }

    #matches(): FindMatch[] {
        const rows = this.#getRows();
        const query = this.#input.getValue();
        const cached = this.#cachedMatches;

        if (cached !== undefined && cached.rows === rows && cached.query === query) {
            return cached.matches;
        }

        const matches = findTranscriptMatches(rows, query);

        this.#cachedMatches = { rows, query, matches };

        return matches;
    }

    #jumpSelected(): void {
        const matches = this.#matches();
        const resolved = this.#list.resolvePresented(matches, (m) => m.row.key);

        if (resolved.status === "vanished") {
            this.#onSelectionVanished?.();
            this.#onRender();

            return;
        }

        if (resolved.status === "ok") {
            this.#onJump(resolved.item.row);
        }
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);
        const matches = this.#matches();

        if (matchesKey(data, "escape")) {
            if (!repeat) {
                this.#onClose();
            }

            return;
        }

        if (matchesKey(data, "up")) {
            this.#list.move(-1, matches, (m) => m.row.key);
            this.#onRender();

            return;
        }

        if (matchesKey(data, "down")) {
            this.#list.move(1, matches, (m) => m.row.key);
            this.#onRender();

            return;
        }

        if (matchesKey(data, "pageUp")) {
            this.#list.move(-8, matches, (m) => m.row.key);
            this.#onRender();

            return;
        }

        if (matchesKey(data, "pageDown")) {
            this.#list.move(8, matches, (m) => m.row.key);
            this.#onRender();

            return;
        }

        if (matchesKey(data, "enter")) {
            if (!repeat) {
                this.#jumpSelected();
            }

            return;
        }

        const before = this.#input.getValue();

        this.#input.handleInput(data);

        if (this.#input.getValue() !== before) {
            this.#list.reset();
        }

        this.#onRender();
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const query = this.#input.getValue().trim();
        const matches = this.#matches();
        const body: string[] = [...this.#input.render(inner), theme.faint("─".repeat(inner))];

        let scrollInfo = "";

        if (query === "") {
            body.push(theme.muted("Type text to search loaded transcript entries."));
        } else if (matches.length === 0) {
            body.push(theme.muted("No matches in loaded entries."));
        } else {
            const view = this.#list.render(matches, {
                getId: (m) => m.row.key,
                maxLines: Math.max(3, this.#maxHeight() - 2),
                renderItem: (match, here) => {
                    const cursor = here ? theme.accent("›") : " ";
                    const tag = theme.cyan(`[${sanitizeLine(match.label)}]`);
                    const left = `${cursor} ${tag} ${here ? theme.bold(match.snippet) : match.snippet}`;
                    const right = inner >= 44 ? theme.faint(`#${match.rowIndex + 1}`) : "";

                    return [right === "" ? truncate(left, inner) : spread(left, right, inner)];
                },
            });

            scrollInfo = view.scrollInfo;

            for (let i = 0; i < view.lines.length; i++) {
                body.push(view.lines[i]!);
            }
        }

        const title =
            query === ""
                ? "Find in transcript"
                : `Find (${matches.length} match${matches.length === 1 ? "" : "es"})`;

        return frameBox(title, body, width, [
            "Enter jump",
            "↑↓ select",
            "Esc close",
            ...(scrollInfo === "" ? [] : [scrollInfo]),
        ]);
    }
}
