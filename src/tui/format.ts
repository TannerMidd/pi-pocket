/**
 * Pure text formatting and tiny layout components shared across pocket-tui views.
 */
import {
    type Component,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { homedir } from "node:os";

/** A folder with the home folder as `~`. */
export function tilde(path: string, home = homedir()): string {
    return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** How long ago `at` was, in one short word. */
export function ago(at: number, now = Date.now()): string {
    const seconds = Math.max(0, Math.round((now - at) / 1000));

    if (seconds < 60) {
        return "now";
    }

    const minutes = Math.round(seconds / 60);

    if (minutes < 60) {
        return `${minutes}m`;
    }

    const hours = Math.round(minutes / 60);

    return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** A line with `left` and `right` at the two ends of `width`. */
export function spread(left: string, right: string, width: number): string {
    const room = width - visibleWidth(right) - 1;

    if (room < 8) {
        return truncateToWidth(left, width);
    }

    const shown = truncateToWidth(left, room);
    const gap = Math.max(1, width - visibleWidth(shown) - visibleWidth(right));

    return `${shown}${" ".repeat(gap)}${right}`;
}

/** One line, drawn for the width it gets, as a component. */
export class Line implements Component {
    draw: (width: number) => string = () => "";

    render(width: number): readonly string[] {
        return [truncateToWidth(this.draw(width), width)];
    }

    invalidate(): void {}
}

/** Lines of text, as a component: none when empty. */
export class Lines implements Component {
    lines: string[] = [];

    render(width: number): readonly string[] {
        return this.lines.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, width)));
    }

    invalidate(): void {}
}
