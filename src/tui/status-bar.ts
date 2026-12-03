/**
 * The bottom status bar / footer line of pocket-tui: reads context-appropriate key hints from `keys.ts` and shows
 * session state and the link to the web app when it fits.
 */
import { type Component, hyperlink, visibleWidth } from "@earendil-works/pi-tui";
import { Line, spread } from "./format.ts";
import { footerHints } from "./keys.ts";
import type { LiveState } from "./live.ts";
import { sessionLink } from "./state.ts";
import { dim, yellow } from "./theme.ts";

export class StatusBar implements Component {
    readonly #line = new Line();

    update(mode: "picker" | "session", state: LiveState, base: string): void {
        if (mode === "picker") {
            const keys = footerHints("picker");

            this.#line.draw = () => dim(` ${keys}`);

            return;
        }

        const busy = state.view?.live.busy === true;
        const address = state.session === undefined ? "" : sessionLink(base, state.session);
        const keys = footerHints("session", busy);

        this.#line.draw = (width) => {
            const mark = busy ? `${yellow("● working")} · ` : "";
            // The address only where it fits beside the keys.
            const link =
                address === "" || width < visibleWidth(keys) + address.length + 16
                    ? ""
                    : `web: ${hyperlink(address, address)}`;

            return spread(` ${mark}${dim(keys)}`, dim(link), width);
        };
    }

    render(width: number): readonly string[] {
        return this.#line.render(width);
    }

    invalidate(): void {
        this.#line.invalidate();
    }
}
