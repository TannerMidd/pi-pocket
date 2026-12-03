/**
 * The session picker: lists the sessions this person can see, newest first, with live filtering by number, title, or
 * folder.
 */
import { type Component, type Focusable, matchesKey } from "@earendil-works/pi-tui";
import { ago, spread, tilde } from "./format.ts";
import { newestFirst, type SessionSummary } from "./live.ts";
import { bold, cyan, dim, inverse, magenta, red, yellow } from "./theme.ts";

/** The sessions whose number, title, or folder has every word of `filter`, newest first. */
export function filterSessions(
    sessions: readonly SessionSummary[],
    filter: string,
): SessionSummary[] {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);

    return newestFirst(sessions).filter((session) => {
        if (words.length === 0 && session.archived === true) {
            return false;
        }

        const text = `#${session.id} ${session.title ?? ""} ${session.cwd}`.toLowerCase();

        return words.every((word) => text.includes(word));
    });
}

export class Picker implements Component, Focusable {
    focused = false;
    filter = "";
    cursor = 0;
    sessions: SessionSummary[] = [];
    loaded = false;
    /** The rows the list has on screen. */
    height: () => number = () => 20;
    #top = 0;
    onPick: (session: SessionSummary) => void = () => {};
    onBack: () => void = () => {};

    shown(): SessionSummary[] {
        return filterSessions(this.sessions, this.filter);
    }

    handleInput(data: string): void {
        const shown = this.shown();

        if (matchesKey(data, "up")) {
            this.cursor = Math.max(0, this.cursor - 1);
        } else if (matchesKey(data, "down")) {
            this.cursor = Math.min(Math.max(0, shown.length - 1), this.cursor + 1);
        } else if (matchesKey(data, "pageUp")) {
            this.cursor = Math.max(0, this.cursor - 10);
        } else if (matchesKey(data, "pageDown")) {
            this.cursor = Math.min(Math.max(0, shown.length - 1), this.cursor + 10);
        } else if (matchesKey(data, "enter")) {
            const session = shown[this.cursor];

            if (session !== undefined) {
                this.onPick(session);
            }
        } else if (matchesKey(data, "escape")) {
            if (this.filter !== "") {
                this.filter = "";
                this.cursor = 0;
            } else {
                this.onBack();
            }
        } else if (matchesKey(data, "backspace")) {
            this.filter = this.filter.slice(0, -1);
            this.cursor = 0;
        } else if (data.length === 1 && data >= " " && data !== "\x7f") {
            this.filter += data;
            this.cursor = 0;
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const shown = this.shown();
        const lines = [
            "",
            `  ${dim("Filter:")} ${this.filter}${this.focused ? inverse(" ") : ""}`,
            "",
        ];

        if (!this.loaded) {
            return [...lines, dim("  Loading the sessions…")];
        }

        if (shown.length === 0) {
            return [
                ...lines,
                dim(
                    this.filter === ""
                        ? "  No sessions yet. Start one in the web app."
                        : "  No session matches.",
                ),
            ];
        }

        const now = Date.now();
        const rows = Math.max(3, this.height() - lines.length);

        // The cursor stays in the window of rows shown.
        this.cursor = Math.min(this.cursor, shown.length - 1);
        this.#top = Math.min(
            Math.max(this.#top, this.cursor - rows + 1),
            this.cursor,
            Math.max(0, shown.length - rows),
        );
        this.#top = Math.max(0, this.#top);

        shown.slice(this.#top, this.#top + rows).forEach((session, index) => {
            const at = this.#top + index;
            const here = at === this.cursor;
            const mark =
                session.waiting === true
                    ? magenta("!")
                    : session.busy === true
                      ? yellow("●")
                      : session.failed === true
                        ? red("✗")
                        : " ";
            const title = session.title ?? "New session";
            const right = dim(`${tilde(session.cwd)}  ${ago(session.updatedAt, now).padStart(3)}`);
            const left = `${here ? cyan("›") : " "} ${mark} ${dim(`#${session.id}`.padEnd(5))} ${here ? bold(title) : title}`;

            lines.push(spread(left, right, width));
        });

        return lines;
    }
}
