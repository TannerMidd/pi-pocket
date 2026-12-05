/**
 * The top header line of pocket-tui: one calm bar with session title, folder (`~`), git branch, and model chip,
 * gracefully degrading down to 40 columns.
 */
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { Line, padToWidth, shortFolder, shortModelName, spread, truncate } from "./format.ts";
import type { LiveState } from "./live-types.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { SessionView } from "./state.ts";
import { theme, type TuiTheme } from "./theme.ts";

/** Format the one-line header string for a given width (pure, unit-testable). */
export function formatHeader(
    mode: "picker" | "session",
    state: Pick<
        LiveState,
        "connection" | "signIn" | "error" | "me" | "session" | "missing" | "view"
    > & { server?: LiveState["server"] },
    width: number,
    activeTheme: TuiTheme = theme,
): string {
    const connection = state.signIn
        ? activeTheme.danger("sign in again")
        : state.connection === "connecting"
          ? activeTheme.warning("connecting…")
          : state.connection === "closed"
            ? activeTheme.danger("offline")
            : undefined;

    if (mode === "picker") {
        const right =
            connection ??
            (state.me === undefined ? "" : activeTheme.muted(sanitizeLine(state.me.name)));
        const left = `  ${activeTheme.accent(activeTheme.bold("π"))} ${activeTheme.bold("Pi Pocket")}`;

        return activeTheme.bar(
            padToWidth(spread(left, right === "" ? "" : `${right} `, width), width),
        );
    }

    const view: SessionView | undefined = state.view;
    const title = sanitizeLine(
        view?.title ??
            (state.missing === undefined ? `Session #${state.session ?? "?"}` : "Not found"),
    );
    const modelRaw = view?.agent?.modelName ?? view?.agent?.model?.modelId;
    const modelChip =
        modelRaw === undefined ? "" : activeTheme.accent(shortModelName(sanitizeLine(modelRaw)));
    const rightText = connection ?? modelChip;
    const right = rightText === "" ? "" : `${rightText} `;
    const rightWidth = visibleWidth(right);

    // Reserve at least 16 cols for the title so the header never collapses on 40-col phones.
    const includeRight = rightWidth > 0 && width - rightWidth >= 16;
    const leftBudget = includeRight ? width - rightWidth - 1 : width;
    const prefix = ` ${activeTheme.accent(activeTheme.bold("π"))} `;
    const prefixWidth = visibleWidth(prefix);
    const titleRoom = Math.max(8, leftBudget - prefixWidth);

    let left = `${prefix}${activeTheme.bold(truncate(title, titleRoom))}`;
    let leftWidth = visibleWidth(left);

    // Add git branch when it fits comfortably beside the title.
    const branchLabel = sanitizeLine(
        view?.branch === null || view?.branch === undefined
            ? ""
            : "branch" in view.branch
              ? view.branch.branch
              : view.branch.detached.slice(0, 7),
    );

    if (branchLabel !== "") {
        const branchPiece = ` ${activeTheme.faint("·")} ${activeTheme.cyan(`⎇ ${truncate(branchLabel, 18)}`)}`;

        if (leftWidth + visibleWidth(branchPiece) <= leftBudget) {
            left += branchPiece;
            leftWidth = visibleWidth(left);
        }
    }

    // Add ~ folder when space remains.
    const folder = view?.agent?.cwd ?? view?.cwd;

    if (folder !== undefined && leftBudget - leftWidth >= 10) {
        const folderMax = Math.min(28, leftBudget - leftWidth - 3);
        const shown = shortFolder(sanitizeLine(folder), folderMax, state.server?.home);
        const folderPiece = ` ${activeTheme.faint("·")} ${activeTheme.muted(shown)}`;

        if (leftWidth + visibleWidth(folderPiece) <= leftBudget) {
            left += folderPiece;
        }
    }

    const line = includeRight ? spread(left, right, width) : truncate(left, width);

    return activeTheme.bar(padToWidth(line, width));
}

export class Header implements Component {
    readonly #line = new Line();

    update(mode: "picker" | "session", state: LiveState): void {
        this.#line.draw = (width) => formatHeader(mode, state, width);
    }

    render(width: number): readonly string[] {
        return this.#line.render(width);
    }

    invalidate(): void {
        this.#line.invalidate();
    }
}
