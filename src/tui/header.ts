/**
 * The top header line of pocket-tui: shows the app name or session title, folder, presence, and connection status.
 */
import type { Component } from "@earendil-works/pi-tui";
import { Line, spread, tilde } from "./format.ts";
import type { LiveState } from "./live.ts";
import { inverse, red, yellow } from "./theme.ts";

export class Header implements Component {
    readonly #line = new Line();

    update(mode: "picker" | "session", state: LiveState): void {
        const who = state.me === undefined ? "" : `${state.me.name}`;
        const connection = state.signIn
            ? red("sign in again: pocket-tui login")
            : state.connection === "open"
              ? who
              : state.connection === "connecting"
                ? yellow("connecting…")
                : red(`offline: ${state.error ?? ""}`);

        if (mode === "picker") {
            this.#line.draw = (width) =>
                inverse(spread(" π Pocket · pick a session", `${connection} `, width));

            return;
        }

        const view = state.view;
        const title =
            view?.title ?? (state.missing === undefined ? `Session ${state.session}` : "Not found");
        const where = view === undefined ? "" : ` · ${tilde(view.cwd)}`;
        const others = (view?.viewers ?? []).filter((name) => name !== state.me?.name);

        this.#line.draw = (width) =>
            inverse(
                spread(
                    ` π ${title}${where}`,
                    `${others.length > 0 ? `with ${others.join(", ")} · ` : ""}${connection} `,
                    width,
                ),
            );
    }

    render(width: number): readonly string[] {
        return this.#line.render(width);
    }

    invalidate(): void {
        this.#line.invalidate();
    }
}
