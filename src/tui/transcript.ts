/**
 * The transcript view: caches each row's rendered lines by key and width, and delegates drawing to `entries.ts`.
 */
import type { Component, Markdown } from "@earendil-works/pi-tui";
import { renderRow } from "./entries.ts";
import type { Row } from "./state.ts";
import { dim } from "./theme.ts";

/** The rows of a session, drawn: each row's lines kept until it changes or the width does. */
export class TranscriptView implements Component {
    #rows: Row[] = [];
    #drawn = new Map<string, { look: string; width: number; lines: string[] }>();
    #markdown = new Map<string, Markdown>();
    empty = "";
    /** The person's own name: their messages need no name on them. */
    me = "";

    setRows(rows: Row[]): void {
        this.#rows = rows;
    }

    invalidate(): void {
        this.#drawn.clear();
        this.#markdown.clear();
    }

    render(width: number): readonly string[] {
        const lines: string[] = [];
        const keys = new Set<string>();

        if (this.#rows.length === 0 && this.empty !== "") {
            return ["", dim(`  ${this.empty}`)];
        }

        for (const row of this.#rows) {
            keys.add(row.key);
            const look = JSON.stringify(row);
            let drawn = this.#drawn.get(row.key);

            if (drawn === undefined || drawn.look !== look || drawn.width !== width) {
                drawn = {
                    look,
                    width,
                    lines: renderRow(row, width, { me: this.me, markdownCache: this.#markdown }),
                };
                this.#drawn.set(row.key, drawn);
            }

            lines.push(...drawn.lines);
        }

        for (const key of this.#drawn.keys()) {
            if (!keys.has(key)) {
                this.#drawn.delete(key);
                this.#markdown.delete(key);
            }
        }

        return lines;
    }
}
